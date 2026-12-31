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
  it("retains menu-open evidence even when the native frame settle timed out", async () => {
    const executor = new CompanionExecutor({
      transport: {
        isClientConnected: true,
        sendJson(type, data) {
          if (type === "computer.commands") {
            const { cmd_id } = data as ComputerCommandsData;
            queueMicrotask(() =>
              executor.onCommandResult({
                cmd_id,
                ok: true,
                status: "succeeded",
                post_state: { menu_invoked: true, settle_reason: "timeout" },
              }),
            );
          }
          return true;
        },
      },
      getMode: () => "drive",
      getSessionId: () => "menu-test",
      clock: () => 1_000,
    });
    executor.onFrameMeta(makeFrameMeta());
    executor.beginTask();
    try {
      const result = await executor.execute(
        parseLiveCommand("click 420 310")!,
        makeFrame(),
        new AbortController().signal,
      );
      expect(result).toMatchObject({ ok: true, menuOpened: true });
    } finally {
      await executor.endTask();
    }
  });

  it.each([
    "click 420 310",
    "hold_key d+w 100",
    "hold_key space 100",
    "key_down space",
    "mouse_down 420 310",
  ])(
    "does not send %s when its lease expires during the input barrier",
    async (raw) => {
      let now = 1000;
      const leaseManager = new DesktopActuatorLeaseManager({
        now: () => now,
        wallClockNow: () => now,
        enableExpiryTimer: false,
      });
      const sent: string[] = [];
      const executor = new CompanionExecutor({
        transport: {
          isClientConnected: true,
          sendJson(type) {
            sent.push(type);
            return true;
          },
        },
        getMode: () => "drive",
        getSessionId: () => "lease-test",
        leaseManager,
        clock: () => now,
        onBeforePhysicalInput: async () => {
          const lease = leaseManager.currentSnapshot()!;
          now += lease.ttlMs + 1;
          return { allowed: true };
        },
      });
      executor.onFrameMeta(makeFrameMeta());
      executor.beginTask();
      try {
        const result = await executor.execute(
          parseLiveCommand(raw)!,
          makeFrame(),
          new AbortController().signal,
        );
        expect(result).toMatchObject({ ok: false, error: "lease_preempted" });
        expect(sent).not.toContain("computer.commands");
        expect(executor.hasUnsettledInput("lease-test")).toBe(false);
        expect(executor.hasActiveHeldInput).toBe(false);
      } finally {
        await executor.endTask();
      }
      expect(sent).not.toContain("computer.commands");
    },
  );

  it.each([
    "timeout",
    "effect_unknown",
    "abort",
    "user_takeover",
    "stale_lease_epoch",
    "background",
    "focus",
    "mode_change",
    "release_failure",
  ])(
    "unwinds paired keys without a new foreground barrier on %s",
    async (scenario) => {
      const ac = new AbortController();
      const lines: string[] = [];
      const barriers: string[] = [];
      const labels: string[] = [];
      let mode: "drive" | "background" | "guide" =
        scenario === "background" ? "background" : "drive";
      const executor: CompanionExecutor = new CompanionExecutor({
        getMode: () => mode,
        getSessionId: () => "paired",
        receiptTimeoutMs: 40,
        onBeforePhysicalInput: async ({ summary }) => {
          barriers.push(summary);
          return { allowed: true };
        },
        onStatusLabel: (label) => {
          labels.push(label);
        },
        transport: {
          isClientConnected: true,
          sendJson(type, data) {
            if (type !== "computer.commands") return true;
            const payload = data as unknown as ComputerCommandsData;
            const line = payload.cmds[0]!.line;
            lines.push(line);
            if (line === "hold d" && scenario === "timeout") return true;
            queueMicrotask(() => {
              if (line === "hold w" && scenario === "abort") ac.abort();
              if (line === "hold d" && scenario === "mode_change")
                mode = "guide";
              if (line === "hold d" && scenario === "focus")
                executor.onFrameMeta({ ...makeFrameMeta(2), capture_pid: 23 });
              const fail =
                (line === "hold d" &&
                  ["effect_unknown", "stale_lease_epoch"].includes(scenario)) ||
                (line === "hold w" && scenario === "user_takeover") ||
                (line === "release w" && scenario === "release_failure");
              executor.onCommandResult({
                cmd_id: payload.cmd_id,
                ok: !fail,
                status: fail ? "error" : "succeeded",
                ...(fail ? { error: scenario } : {}),
              });
            });
            return true;
          },
        },
      });
      executor.onFrameMeta(makeFrameMeta());
      executor.beginTask();
      try {
        const result = await executor.execute(
          parseLiveCommand("hold_key d+w 60")!,
          makeFrame(),
          ac.signal,
        );
        expect(result.ok).toBe(false);
        const downs =
          scenario === "background"
            ? []
            : ["abort", "user_takeover", "release_failure"].includes(scenario)
              ? ["hold d", "hold w"]
              : ["hold d"];
        expect(lines).toEqual(
          downs.length
            ? [
                ...downs,
                ...(scenario === "release_failure" ? ["release w"] : []),
                "release all",
              ]
            : [],
        );
        expect(barriers).toEqual(downs);
        expect(
          labels.filter((l) => l === "working").length,
        ).toBeLessThanOrEqual(1);
        expect(executor.hasActiveHeldInput).toBe(false);
      } finally {
        await executor.endTask();
      }
    },
  );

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
    // Acquire #1 (lock_display: true), EndTask #1 (lock_display: false), Acquire #2 (lock_display: true)
    expect(leaseNotices).toHaveLength(3);
    expect(leaseNotices[0]?.lease_id).toBe("live-skydive-sess-late-receipt");
    expect(leaseNotices[1]?.lock_display).toBe(false);
    expect(leaseNotices[2]?.lease_id).toBe("live-skydive-sess-late-receipt");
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

  it.each([true, false])(
    "settles unknown input only with a confirmed native cleanup after takeover (confirmed=%s)",
    async (allowCleanup) => {
      const sent: ComputerCommandsData[] = [];
      const executor = new CompanionExecutor({
        transport: {
          isClientConnected: true,
          sendJson(type, data) {
            if (type !== "computer.commands") return true;
            const packet = data as ComputerCommandsData;
            sent.push(packet);
            // macOS ComputerCommandsPayload.isHeldInputCleanup forbids
            // capture provenance on the standalone release packet.
            const release = packet.cmds[0]?.verb === "release";
            const clean =
              release &&
              packet.cmds.length === 1 &&
              packet.input_capture_monotonic_ms === undefined &&
              packet.input_capture_ntp_ms === undefined &&
              packet.input_capture_pid === undefined &&
              packet.check_id === undefined &&
              !packet.stream_updates?.length;
            const ok = release ? clean && allowCleanup : sent.length > 1;
            queueMicrotask(() =>
              executor.onCommandResult({
                cmd_id: packet.cmd_id,
                ok,
                status: ok ? "succeeded" : "error",
                code: ok
                  ? "ok"
                  : release
                    ? "stale_lease_epoch"
                    : "effect_unknown",
              }),
            );
            return true;
          },
        },
        getMode: () => "drive",
        getSessionId: () => "test-takeover",
        getCoordinateSpace: () => "norm1000",
      });
      try {
        const now = Date.now();
        executor.onFrameMeta({ ...makeFrameMeta(1, now), capture_ntp_ms: now });
        const execute = (raw: string) =>
          executor.execute(
            parseLiveCommand(raw)!,
            makeFrame(1, now),
            new AbortController().signal,
          );
        executor.beginTask();
        expect(await execute('type "draft"')).toMatchObject({
          ok: false,
          error: "effect_unknown",
        });
        expect(executor.hasUnsettledInput()).toBe(true);
        executor.onInputNack({
          reason: "user_takeover",
          scope: "pointer",
          held_released: [],
        });
        await executor.endTask();
        expect(executor.hasUnsettledInput()).toBe(!allowCleanup);
        executor.beginTask();
        const next = await execute("scroll 500 500 0 -5");
        expect(next.ok).toBe(allowCleanup);
        if (!allowCleanup) expect(next.error).toBe("lease_preempted");
        expect(sent.map((p) => p.cmds[0]?.verb)).toEqual(
          allowCleanup ? ["type", "release", "scroll"] : ["type", "release"],
        );
        expect(sent[0]?.input_capture_monotonic_ms).toBe(now);
        expect(sent[1]?.input_capture_monotonic_ms).toBeUndefined();
        expect(sent[1]?.input_capture_ntp_ms).toBeUndefined();
        await executor.endTask();
      } finally {
        executor.dispose();
      }
    },
  );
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

      // Refresh once on demand before the next timer tick.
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

      // A local heartbeat alone cannot extend the companion's deadline.
      // Check what was actually sent before dispatching another command.
      expect(leaseMessages.at(-1)?.expires_at_ms).toBeGreaterThan(clockMs);
      expect(leaseMessages.at(-1)?.expires_at_ms).toBe(
        leaseManager.currentSnapshot()?.expiresAtWallMs,
      );

      // Step 3 at t = 4_600 ms (3.6 s after initial 2.0 s lease was acquired!) still holds epoch 1 and succeeds!
      const step3 = await executor.execute(
        clickCmd,
        frame,
        new AbortController().signal,
      );
      expect(step3.ok).toBe(true);
      expect(commandEpochs).toEqual([1, 1, 1]);
      expect(leaseMessages.length).toBeGreaterThanOrEqual(2);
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

  it("omits capture timestamps on releaseAll() so macOS isHeldInputCleanup recovers after effect_unknown without stale_lease_epoch or lease_preempted (WHI-1993)", async () => {
    let clockMs = 20_000;
    const leaseManager = new DesktopActuatorLeaseManager({
      defaultTtlMs: 30_000,
      now: () => clockMs,
      wallClockNow: () => clockMs,
      enableExpiryTimer: false,
    });

    const dispatched: ComputerCommandsData[] = [];
    const executorRef: { current?: CompanionExecutor } = {};
    let activeCompanionLeaseEpoch: number | undefined;
    let activeCompanionLeaseExpiresMs = 0;

    // Mirror macOS `PrivacyAndFence.swift:isHeldInputCleanup` + `SkydiveCoordinator.swift:actuatorLease.failure`
    const isMacHeldInputCleanup = (p: ComputerCommandsData): boolean =>
      (p.mode === "drive" || p.mode === "background") &&
      p.cmd_id.length > 0 &&
      p.check_id === undefined &&
      p.input_capture_pid === undefined &&
      p.input_capture_monotonic_ms === undefined &&
      p.input_capture_ntp_ms === undefined &&
      p.sleep_mode === undefined &&
      (p.stream_updates === undefined || p.stream_updates.length === 0) &&
      p.cmds.length === 1 &&
      p.cmds[0]?.line === "release all" &&
      p.cmds[0]?.verb === "release" &&
      p.cmds[0]?.args.length === 1 &&
      p.cmds[0]?.args[0] === "all";

    const transport = {
      isClientConnected: true,
      sendJson<TData extends object>(type: string, data: TData): boolean {
        if (type === "session.lease") {
          const lease = data as unknown as {
            epoch: number;
            expires_at_ms: number;
          };
          activeCompanionLeaseEpoch = lease.epoch;
          activeCompanionLeaseExpiresMs = lease.expires_at_ms;
          return true;
        }
        if (type === "computer.commands") {
          const payload = data as unknown as ComputerCommandsData;
          dispatched.push(payload);
          const isFirstDrag = dispatched.length === 1;
          queueMicrotask(() => {
            if (isFirstDrag) {
              // Simulate Canary live-63: drag returns `effect_unknown` leaving input unsettled.
              executorRef.current!.onCommandResult({
                cmd_id: payload.cmd_id,
                ok: false,
                status: "error",
                code: "effect_unknown",
                error: "effect_unknown",
              });
              return;
            }
            if (isMacHeldInputCleanup(payload)) {
              // Matches macOS `isHeldInputCleanup`: succeeds without requiring an active lease!
              executorRef.current!.onCommandResult({
                cmd_id: payload.cmd_id,
                ok: true,
                status: "succeeded",
                code: "ok",
              });
              return;
            }
            const leaseValid =
              activeCompanionLeaseEpoch !== undefined &&
              activeCompanionLeaseExpiresMs > clockMs &&
              payload.lease_epoch === activeCompanionLeaseEpoch;
            if (!leaseValid) {
              executorRef.current!.onCommandResult({
                cmd_id: payload.cmd_id,
                ok: false,
                status: "skipped",
                code: "stale_lease_epoch",
                error: "stale_lease_epoch",
              });
              return;
            }
            executorRef.current!.onCommandResult({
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
      getMode: () => "drive",
      getSessionId: () => "sess-whi-1993",
      leaseManager,
      clock: () => clockMs,
    });
    executorRef.current = executor;
    executor.onFrameMeta(makeFrameMeta(1, clockMs));

    const dragCmd = parseLiveCommand("drag 500 50 0 50")!;
    const frame = makeFrame(1, clockMs);

    // Task 1: drag returns `effect_unknown`, then companion lease expires before `releaseAll()`.
    executor.beginTask();
    const r1 = await executor.execute(
      dragCmd,
      frame,
      new AbortController().signal,
    );
    expect(r1.ok).toBe(false);
    expect(r1.error).toBe("effect_unknown");
    expect(executor.hasUnsettledInput("sess-whi-1993")).toBe(true);

    // Simulate lease expiry / revocation (e.g. user_takeover or task boundary) before `releaseAll()`.
    activeCompanionLeaseEpoch = undefined;
    activeCompanionLeaseExpiresMs = 0;

    await executor.releaseAll();
    await executor.endTask();

    const releasePayloads = dispatched.filter(
      (p) => p.cmds.length === 1 && p.cmds[0]?.line === "release all",
    );
    expect(releasePayloads).toHaveLength(1);
    expect(releasePayloads[0]?.input_capture_monotonic_ms).toBeUndefined();
    expect(releasePayloads[0]?.input_capture_ntp_ms).toBeUndefined();
    expect(executor.hasUnsettledInput("sess-whi-1993")).toBe(false);

    // Task 2: MUST acquire a fresh lease cleanly without permanent `lease_preempted`!
    clockMs += 50;
    executor.beginTask();
    const r2 = await executor.execute(
      parseLiveCommand("click 400 300")!,
      frame,
      new AbortController().signal,
    );
    expect(r2.ok).toBe(true);
    expect(r2.error).toBeUndefined();

    await executor.endTask();
    executor.dispose();
  });
});

describe("overlay dispatch evidence", () => {
  const verbs = [
    "pen 20 40 60 80",
    "marker 20 40 60 80",
    "circle 40 50 10 color=sky",
    "ellipse 40 50 10 15 color=sky",
    "arrow 20 40 60 80",
    "box 20 40 60 80",
    'label 20 40 "Label"',
    'caption "Caption"',
    "clear",
  ];

  it.each(verbs)("checks transport acceptance once for %s", async (raw) => {
    const command = parseLiveCommand(raw)!;
    expect(command.kind).toBe("overlay");
    const channel =
      command.verb === "clear"
        ? "ink.clear"
        : command.verb === "caption"
          ? "computer.label.updated"
          : "ink.draw";
    for (const state of ["ok", "rejected", "offline", "threw"]) {
      const calls: string[] = [];
      const executor = new CompanionExecutor({
        transport: {
          isClientConnected: state !== "offline",
          sendJson(type) {
            calls.push(type);
            if (state === "threw") throw new Error("private transport detail");
            return state === "ok";
          },
        },
      });
      const res = await executor.execute(
        command,
        makeFrame(),
        new AbortController().signal,
      );
      expect(calls).toEqual(state === "offline" ? [] : [channel]);
      expect(res.ok).toBe(state === "ok");
      expect(res.error).toBe(
        state === "ok" ? undefined : "overlay_dispatch_unconfirmed",
      );
    }
  });

  it("uses the injected caption sink without a second dispatch", async () => {
    const sendJson = vi.fn(() => true);
    const onCaption = vi.fn(() => {});
    const executor = new CompanionExecutor({
      transport: { isClientConnected: false, sendJson },
      onCaption,
    });
    const run = () =>
      executor.execute(
        parseLiveCommand('caption "Hello"')!,
        makeFrame(),
        new AbortController().signal,
      );
    expect((await run()).ok).toBe(true);
    onCaption.mockImplementationOnce(() => {
      throw new Error("unknown delivery");
    });
    expect(await run()).toMatchObject({
      ok: false,
      error: "overlay_dispatch_unconfirmed",
    });
    expect(sendJson).not.toHaveBeenCalled();
    expect(onCaption).toHaveBeenCalledTimes(2);
  });
});
