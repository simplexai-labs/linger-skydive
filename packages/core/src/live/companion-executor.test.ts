import { describe, expect, it, vi } from "vitest";
import { DesktopActuatorLeaseManager } from "../protocol/contracts.js";
import type {
  ComputerCommandsData,
  MediaFrameMetaData,
  SessionLeaseData,
} from "../protocol/types.js";
import { CompanionExecutor } from "./companion-executor.js";
import { parseLiveCommand } from "./grammar.js";
import type { LiveFrame } from "./types.js";

function makeFrameMeta(seq = 1, monoMs = 1_000): MediaFrameMetaData {
  return {
    seq,
    frame_gen: 1,
    display_id: 1,
    width: 1280,
    height: 800,
    scale: 1,
    active_display_rect: [0, 0, 1280, 800],
    displays: [
      {
        display_id: 1,
        rect: [0, 0, 1280, 800],
        scale: 1,
        is_active: true,
        is_primary: true,
      },
    ],
    cursor: { x: 100, y: 100 },
    frontmost_app: "Calculator",
    frontmost_bundle_id: "com.apple.calculator",
    capture_monotonic_ms: monoMs,
  };
}

function makeFrame(seq = 1, ts = 1_000): LiveFrame {
  return {
    seq,
    ts,
    jpeg: new Uint8Array([0xff, 0xd8, 0x01, 0xff, 0xd9]),
    width: 1280,
    height: 800,
    companionSeq: seq,
    frameGen: 1,
    captureMonotonicMs: ts,
    frontmostApp: "Calculator",
  };
}

describe("CompanionExecutor lease heartbeat & late-receipt input settlement (spec §21.1)", () => {
  it("settles mid-flight aborted command via late onCommandResult so a 2nd task acquires the lease without lease_preempted", async () => {
    let clockMs = 5_000;
    const leaseManager = new DesktopActuatorLeaseManager({
      defaultTtlMs: 30_000,
      now: () => clockMs,
      wallClockNow: () => clockMs,
      enableExpiryTimer: false,
    });

    const dispatched: ComputerCommandsData[] = [];
    const leaseNotices: SessionLeaseData[] = [];
    const executorRef: { current?: CompanionExecutor } = {};

    const transport = {
      isClientConnected: true,
      sendJson<TData extends object>(type: string, data: TData): boolean {
        if (type === "session.lease") {
          leaseNotices.push(data as unknown as SessionLeaseData);
        } else if (type === "computer.commands") {
          const payload = data as unknown as ComputerCommandsData;
          dispatched.push(payload);
          const firstVerb = payload.cmds[0]?.verb;
          // Auto-ack Task 2's click (and any release all if sent), but hold Task 1's click until after abort!
          if (dispatched.length > 1 || firstVerb === "release") {
            queueMicrotask(() => {
              executorRef.current!.onCommandResult({
                cmd_id: payload.cmd_id,
                ok: true,
                status: "succeeded",
                code: "ok",
              });
            });
          }
        }
        return true;
      },
    };

    const executor = new CompanionExecutor({
      transport,
      getMode: () => "drive",
      getSessionId: () => "sess-late-receipt",
      leaseManager,
      clock: () => clockMs,
    });
    executorRef.current = executor;
    executor.onFrameMeta(makeFrameMeta(1, clockMs));

    const clickCmd = parseLiveCommand("click 420 310")!;
    const frame = makeFrame(1, clockMs);

    // Task 1: dispatch click and abort mid-flight BEFORE companion receipt arrives.
    executor.beginTask();
    const ac1 = new AbortController();
    const exec1Promise = executor.execute(clickCmd, frame, ac1.signal);
    await Promise.resolve();
    expect(dispatched).toHaveLength(1);
    const abortedCmdId = dispatched[0]!.cmd_id;
    expect(executor.hasUnsettledInput("sess-late-receipt")).toBe(true);

    ac1.abort();
    const res1 = await exec1Promise;
    expect(res1.ok).toBe(false);
    expect(res1.error).toBe("aborted");
    // Reservation stays tracked while awaiting companion settlement.
    expect(executor.hasUnsettledInput("sess-late-receipt")).toBe(true);

    // Companion delivers late settled receipt for the aborted cmd_id before endTask().
    expect(
      executor.onCommandResult({
        cmd_id: abortedCmdId,
        ok: false,
        status: "skipped",
        code: "cancelled",
        error: "cancelled",
      }),
    ).toBe(true);
    expect(executor.hasUnsettledInput("sess-late-receipt")).toBe(false);
    await executor.endTask();

    // Task 2: uses stable leaseId `live-skydive-sess-late-receipt` and must acquire & execute cleanly.
    clockMs += 100;
    executor.beginTask();
    const res2 = await executor.execute(
      clickCmd,
      frame,
      new AbortController().signal,
    );
    expect(res2.ok).toBe(true);
    expect(res2.error).toBeUndefined();
    expect(leaseNotices).toHaveLength(2);
    expect(leaseNotices[0]?.lease_id).toBe("live-skydive-sess-late-receipt");
    expect(leaseNotices[1]?.lease_id).toBe("live-skydive-sess-late-receipt");
    await executor.endTask();
    executor.dispose();
  });

  it("settles mid-flight aborted command via endTask() -> releaseAll() receipt when late receipt never arrives", async () => {
    let clockMs = 10_000;
    const leaseManager = new DesktopActuatorLeaseManager({
      defaultTtlMs: 30_000,
      now: () => clockMs,
      wallClockNow: () => clockMs,
      enableExpiryTimer: false,
    });

    const dispatched: ComputerCommandsData[] = [];
    const executorRef: { current?: CompanionExecutor } = {};

    const transport = {
      isClientConnected: true,
      sendJson<TData extends object>(type: string, data: TData): boolean {
        if (type === "computer.commands") {
          const payload = data as unknown as ComputerCommandsData;
          dispatched.push(payload);
          const isFirstAbortedClick = dispatched.length === 1;
          // Drop receipt for the 1st aborted click completely; reply ok to `release all` and Task 2's click!
          if (!isFirstAbortedClick) {
            queueMicrotask(() => {
              executorRef.current!.onCommandResult({
                cmd_id: payload.cmd_id,
                ok: true,
                status: "succeeded",
                code: "ok",
              });
            });
          }
        }
        return true;
      },
    };

    const executor = new CompanionExecutor({
      transport,
      getMode: () => "drive",
      getSessionId: () => "sess-release-all",
      leaseManager,
      clock: () => clockMs,
    });
    executorRef.current = executor;
    executor.onFrameMeta(makeFrameMeta(1, clockMs));

    const clickCmd = parseLiveCommand("click 500 320")!;
    const frame = makeFrame(1, clockMs);

    // Task 1: plain click (neither `#mouseHeld` nor `#anyHeldDuringTask` was set prior to abort).
    executor.beginTask();
    const ac1 = new AbortController();
    const p1 = executor.execute(clickCmd, frame, ac1.signal);
    await Promise.resolve();
    expect(executor.hasUnsettledInput("sess-release-all")).toBe(true);

    ac1.abort();
    const r1 = await p1;
    expect(r1.ok).toBe(false);
    expect(r1.error).toBe("aborted");
    expect(executor.hasUnsettledInput("sess-release-all")).toBe(true);

    // `endTask()` detects `hasUnsettledInput("sess-release-all")`, sends `release all`, awaits receipt, and settles reservations!
    await executor.endTask();
    expect(
      dispatched.some(
        (d) =>
          d.cmds.length === 1 &&
          d.cmds[0]?.verb === "release" &&
          d.cmds[0]?.line === "release all",
      ),
    ).toBe(true);
    expect(executor.hasUnsettledInput("sess-release-all")).toBe(false);

    // Task 2: acquires lease cleanly without `LEASE_HELD_BY_OTHER` / `lease_preempted`.
    clockMs += 50;
    executor.beginTask();
    const r2 = await executor.execute(
      clickCmd,
      frame,
      new AbortController().signal,
    );
    expect(r2.ok).toBe(true);
    expect(r2.error).toBeUndefined();
    await executor.endTask();
    executor.dispose();
  });

  it("keeps a PID-bound hold authorized past the native 60 second deadline and stops renewing on release", async () => {
    vi.useFakeTimers();
    const leaseManager = new DesktopActuatorLeaseManager({
      defaultTtlMs: 60000,
      now: Date.now,
      wallClockNow: Date.now,
      enableExpiryTimer: false,
    });
    let native: SessionLeaseData | undefined;
    const deadlines: number[] = [];
    const executor: CompanionExecutor = new CompanionExecutor({
      getMode: () => "drive",
      getSessionId: () => "test-session",
      supportsTimedHold: () => true,
      leaseManager,
      leaseTtlMs: 60000,
      transport: {
        isClientConnected: true,
        sendJson(type, data) {
          if (type === "session.lease") {
            const msg = data as unknown as SessionLeaseData;
            if (
              !native ||
              (native.epoch === msg.epoch &&
                native.lease_id === msg.lease_id &&
                native.expires_at_ms > Date.now() &&
                msg.expires_at_ms > native.expires_at_ms)
            ) {
              native = msg;
              deadlines.push(msg.expires_at_ms);
            }
          }
          if (type === "computer.commands") {
            const cmd = data as unknown as ComputerCommandsData;
            const ok =
              !!native &&
              cmd.lease_epoch === native.epoch &&
              Date.now() < native.expires_at_ms;
            queueMicrotask(() =>
              executor.onCommandResult({
                cmd_id: cmd.cmd_id,
                ok,
                ...(!ok ? { error: "stale_lease_epoch" } : {}),
              }),
            );
          }
          return true;
        },
      },
    });
    const hold = (seq: number) => {
      executor.onFrameMeta({
        ...makeFrameMeta(seq, Date.now()),
        capture_pid: 42,
      });
      return executor.execute(
        { ...parseLiveCommand("hold_key left 350")!, ownerPid: 42 },
        { ...makeFrame(seq, Date.now()), capturePid: 42, activeDisplayId: 1 },
        new AbortController().signal,
      );
    };
    try {
      executor.beginTask();
      expect((await hold(1)).ok).toBe(true);
      await vi.advanceTimersByTimeAsync(61000);
      expect((await hold(2)).ok).toBe(true);
      expect(deadlines.map((t) => t - deadlines[0]!)).toEqual([
        0, 20000, 40000, 60000,
      ]);
      await executor.endTask();
      await vi.advanceTimersByTimeAsync(40000);
      expect(deadlines).toHaveLength(4);
    } finally {
      executor.dispose();
      leaseManager.dispose();
      vi.useRealTimers();
    }
  });
  it("auto-heartbeats across a multi-step task running past leaseTtlMs without lease_preempted", async () => {
    vi.useFakeTimers();
    try {
      let clockMs = 1_000;
      const leaseTtlMs = 2_000;
      const leaseManager = new DesktopActuatorLeaseManager({
        defaultTtlMs: leaseTtlMs,
        now: () => clockMs,
        wallClockNow: () => clockMs,
        enableExpiryTimer: false,
      });
      const heartbeatSpy = vi.spyOn(leaseManager, "heartbeat");

      const leaseMessages: SessionLeaseData[] = [];
      const commandEpochs: Array<number | undefined> = [];
      const executorRef: { current?: CompanionExecutor } = {};

      const transport = {
        isClientConnected: true,
        sendJson<TData extends object>(type: string, data: TData): boolean {
          if (type === "session.lease") {
            leaseMessages.push(data as unknown as SessionLeaseData);
          } else if (type === "computer.commands") {
            const payload = data as unknown as ComputerCommandsData;
            commandEpochs.push(payload.lease_epoch);
            queueMicrotask(() => {
              executorRef.current!.onCommandResult({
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

      const executor = new CompanionExecutor({
        transport,
        getMode: () => "drive",
        getSessionId: () => "sess-heartbeat",
        leaseManager,
        leaseTtlMs,
        clock: () => clockMs,
      });
      executorRef.current = executor;
      executor.onFrameMeta(makeFrameMeta(1, clockMs));

      const clickCmd = parseLiveCommand("click 320 240")!;
      const frame = makeFrame(1, clockMs);

      executor.beginTask();

      // Step 1 at t = 1_000 ms (acquires epoch 1, expires at 3_000 ms).
      const step1 = await executor.execute(
        clickCmd,
        frame,
        new AbortController().signal,
      );
      expect(step1.ok).toBe(true);

      // Advance 1_400 ms (remaining TTL = 600 ms < 40% of 2_000 ms = 800 ms) -> Step 2 heartbeats & re-sends session.lease!
      clockMs += 1_400;
      const step2 = await executor.execute(
        clickCmd,
        frame,
        new AbortController().signal,
      );
      expect(step2.ok).toBe(true);
      expect(heartbeatSpy.mock.calls.length).toBeGreaterThanOrEqual(1);

      // Also advance real/fake interval timer across another 2_200 ms (total elapsed 3_600 ms > 2_000 ms TTL) with zero GUI calls during Slow-gear reflection.
      clockMs += 1_100;
      await vi.advanceTimersByTimeAsync(1_100);
      clockMs += 1_100;
      await vi.advanceTimersByTimeAsync(1_100);

      // Step 3 at t = 4_600 ms (3.6 s after initial 2.0 s lease was acquired!) still holds epoch 1 and succeeds!
      const step3 = await executor.execute(
        clickCmd,
        frame,
        new AbortController().signal,
      );
      expect(step3.ok).toBe(true);
      expect(commandEpochs).toEqual([1, 1, 1]);
      // Every timer tick must extend the native deadline, even when the
      // host still has more than 40% of its own current grant remaining.
      expect(leaseMessages.map((m) => m.expires_at_ms)).toEqual([
        3000, 4400, 5500, 6600,
      ]);
      expect(leaseMessages.every((m) => m.epoch === 1)).toBe(true);
      expect(
        leaseMessages[leaseMessages.length - 1]!.expires_at_ms,
      ).toBeGreaterThan(leaseMessages[0]!.expires_at_ms);

      await executor.endTask();
      executor.dispose();
    } finally {
      vi.useRealTimers();
    }
  });

  it("keeps unsettled input reservations pinned across crash disconnect + endTask() until createInputRecoveryConfirm() runs (R1-1)", async () => {
    const clockMs = 20_000;
    const leaseManager = new DesktopActuatorLeaseManager({
      defaultTtlMs: 30_000,
      now: () => clockMs,
      wallClockNow: () => clockMs,
      enableExpiryTimer: false,
    });

    let connected = true;
    const transport = {
      get isClientConnected(): boolean {
        return connected;
      },
      sendJson(): boolean {
        // Simulate companion accepting the wire write and then crashing before emitting any receipt.
        return connected;
      },
    };

    const executor = new CompanionExecutor({
      transport,
      getMode: () => "drive",
      getSessionId: () => "sess-crash-barrier",
      leaseManager,
      clock: () => clockMs,
    });
    executor.onFrameMeta(makeFrameMeta(1, clockMs));

    executor.beginTask();
    const execPromise = executor.execute(
      parseLiveCommand("drag 200 200 500 400")!,
      makeFrame(1, clockMs),
      new AbortController().signal,
    );
    await Promise.resolve();
    expect(executor.hasUnsettledInput("sess-crash-barrier")).toBe(true);

    // Companion crashes: socket disconnects before any command result arrives.
    connected = false;
    executor.onDisconnected();
    const res = await execPromise;
    expect(res.ok).toBe(false);
    expect(res.error).toBe("companion_disconnected");

    // `endTask()` -> `releaseAll()` while disconnected MUST NOT unpin unsettled inputs prematurely!
    await executor.endTask();
    expect(executor.hasUnsettledInput("sess-crash-barrier")).toBe(true);

    // Another actuator owner (or different session) is blocked by the unsettled input reservation barrier.
    const blockedOther = leaseManager.acquire({
      owner: "computer-daemon",
      leaseId: "other-actuator-owner",
      preempt: true,
    });
    expect(blockedOther).toMatchObject({
      ok: false,
      code: "LEASE_HELD_BY_OTHER",
    });

    // Only after the host's process-exit + `--verify-input-idle` check confirms recovery does the barrier lift.
    const confirmRecovery =
      executor.createInputRecoveryConfirm("sess-crash-barrier");
    expect(confirmRecovery).toBeDefined();
    expect(confirmRecovery!()).toBe(true);
    expect(executor.hasUnsettledInput("sess-crash-barrier")).toBe(false);

    const allowedAfterRecovery = leaseManager.acquire({
      owner: "computer-daemon",
      leaseId: "other-actuator-owner",
    });
    expect(allowedAfterRecovery.ok).toBe(true);
    executor.dispose();
  });

  it("absorbs a single redundant press Enter immediately after type ending in '=' on Calculator while allowing follow-up arithmetic", async () => {
    let clockMs = 1_000;
    const sentPayloads: ComputerCommandsData[] = [];
    const executorRef: { current?: CompanionExecutor } = {};
    const transport = {
      isClientConnected: true,
      sendJson<T extends object>(type: string, data: T): boolean {
        if (type === "computer.commands") {
          const payload = data as unknown as ComputerCommandsData;
          sentPayloads.push(payload);
          queueMicrotask(() => {
            executorRef.current?.onCommandResult({
              cmd_id: payload.cmd_id,
              ok: true,
              status: "succeeded",
              code: "ok",
              lease_epoch: payload.lease_epoch,
            });
          });
        }
        return true;
      },
    };
    const executor = new CompanionExecutor({
      transport,
      clock: () => clockMs,
    });
    executorRef.current = executor;
    executor.onFrameMeta({
      ...makeFrameMeta(1, clockMs),
      frontmost_bundle_id: "com.apple.calculator",
      frontmost_app: "Calculator",
    });

    executor.beginTask();
    const signal = new AbortController().signal;
    const frame = makeFrame(1, clockMs);

    // 1. `type "18*18="` dispatches to Calculator and marks trailing '=' evaluated.
    const r1 = await executor.execute(
      parseLiveCommand('type "18*18="')!,
      frame,
      signal,
    );
    expect(r1.ok).toBe(true);
    expect(sentPayloads).toHaveLength(1);

    // 2. Habitual `press Enter` on the immediately following turn is absorbed idempotently (324 stays 324, not 5832!).
    clockMs += 500;
    const r2 = await executor.execute(
      parseLiveCommand("press Enter")!,
      frame,
      signal,
    );
    expect(r2.ok).toBe(true);
    expect(sentPayloads).toHaveLength(1);

    // 3. Follow-up `type "+1"` (without '=') followed by `press Enter` dispatches BOTH commands cleanly (324 + 1 = 325).
    clockMs += 500;
    await executor.execute(parseLiveCommand('type "+1"')!, frame, signal);
    expect(sentPayloads).toHaveLength(2);
    await executor.execute(parseLiveCommand("press Enter")!, frame, signal);
    expect(sentPayloads).toHaveLength(3);

    await executor.endTask();
    executor.dispose();
  });
});

it("recovers after uncertain input and takeover using the Mac cleanup-only payload", async () => {
  const sent: ComputerCommandsData[] = [];
  const session = "recovery";
  const executor: CompanionExecutor = new CompanionExecutor({
    getSessionId: () => session,
    getMode: () => "drive",
    transport: {
      isClientConnected: true,
      sendJson(type, data) {
        if (type !== "computer.commands") return true;
        const p = data as unknown as ComputerCommandsData;
        sent.push(p);
        // PrivacyAndFence.swift, ComputerCommandsPayload.isHeldInputCleanup.
        const cleanup =
          p.cmds.length === 1 &&
          p.cmds[0]?.line === "release all" &&
          p.input_capture_monotonic_ms === undefined &&
          p.input_capture_ntp_ms === undefined &&
          p.input_capture_pid === undefined &&
          !p.stream_updates?.length;
        const code =
          sent.length === 1
            ? "effect_unknown"
            : p.cmds[0]?.verb === "release" && !cleanup
              ? "stale_lease_epoch"
              : "ok";
        queueMicrotask(() =>
          executor.onCommandResult({
            cmd_id: p.cmd_id,
            ok: code === "ok",
            code,
            status: code === "ok" ? "succeeded" : "error",
          }),
        );
        return true;
      },
    },
  });
  try {
    executor.onFrameMeta({ ...makeFrameMeta(), capture_ntp_ms: Date.now() });
    executor.beginTask();
    const signal = new AbortController().signal;
    const outcome = await executor.execute(
      parseLiveCommand('type "皮卡丘"')!,
      makeFrame(),
      signal,
    );
    expect(outcome.ok).toBe(false);
    expect(executor.hasUnsettledInput(session)).toBe(true);
    await executor.endTask();
    expect(executor.hasUnsettledInput(session)).toBe(false);
    executor.beginTask();
    const next = await executor.execute(
      parseLiveCommand("click 234 244")!,
      makeFrame(),
      signal,
    );
    expect(next.ok).toBe(true);
    expect(sent.map((p) => p.cmds[0]?.verb)).toEqual([
      "type",
      "release",
      "click",
    ]);
    expect(sent[2]?.lease_epoch).toBeGreaterThan(sent[0]!.lease_epoch!);
    expect(sent[2]?.input_capture_monotonic_ms).toBe(1000);
    await executor.endTask();
  } finally {
    executor.dispose();
  }
});
