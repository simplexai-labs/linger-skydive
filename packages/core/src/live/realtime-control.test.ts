import { describe, expect, it, vi } from "vitest";
import type {
  ComputerCommandsData,
  MediaFrameMetaData,
} from "../protocol/types.js";
import {
  CompanionExecutor,
  type CompanionExecutorTransport,
} from "./companion-executor.js";
import { isRoiEligibleGoal } from "./frames.js";
import {
  liveHeldInputDelta,
  normalizeSafeControlKey,
  parseLiveCommand,
} from "./grammar.js";
import { LiveLoop } from "./loop.js";
import { activationKey } from "../safety/fast-decider.js";
import type {
  ChatMessage,
  LiveActionResult,
  LiveCommand,
  LiveExecutor,
  LiveFrame,
  LiveFrameSource,
  LiveModel,
  LiveSlowCompletion,
} from "./types.js";

function makeMeta(
  overrides: {
    readonly seq?: number;
    readonly capture_pid?: number;
    readonly frontmost_bundle_id?: string;
    readonly frontmost_app?: string;
  } = {},
): MediaFrameMetaData {
  return {
    seq: overrides.seq ?? 1,
    frame_gen: 1,
    width: 1280,
    height: 720,
    scale: 1,
    active_display_rect: [0, 0, 1280, 720],
    displays: [
      {
        display_id: 1,
        rect: [0, 0, 1280, 720],
        scale: 1,
        is_active: true,
        is_primary: true,
      },
    ],
    cursor: { x: 100, y: 100 },
    capture_pid: overrides.capture_pid ?? 4242,
    frontmost_bundle_id: overrides.frontmost_bundle_id ?? "com.google.Chrome",
    frontmost_app: overrides.frontmost_app ?? "Google Chrome",
    display_id: 1,
    capture_monotonic_ms: 1000,
  };
}

function makeFrame(seq: number, ts = seq * 100): LiveFrame {
  return {
    seq,
    ts,
    jpeg: new Uint8Array([0xff, 0xd8, seq & 0xff, 0xff, 0xd9]),
    width: 1280,
    height: 720,
    companionSeq: seq,
    frameGen: 1,
    activeDisplayId: 1,
    captureMonotonicMs: ts,
  };
}

describe("Step 1 grammar: set_keys", () => {
  it("parses sustained keys, ttl clamping, pulse, and clear forms", () => {
    const c1 = parseLiveCommand("set_keys right");
    expect(c1).toMatchObject({
      verb: "set_keys",
      kind: "gui",
      args: { keys: "right", ttlMs: 1200 },
    });
    expect(liveHeldInputDelta(c1!)).toBe(1);

    const c2 = parseLiveCommand("set_keys d+w ttl=600 pulse=space:220");
    expect(c2).toMatchObject({
      verb: "set_keys",
      kind: "gui",
      args: { keys: "d+w", ttlMs: 600, pulseKey: "space", pulseMs: 220 },
    });

    const c3 = parseLiveCommand(
      "setkeys ArrowRight [ttl=50] [pulse=space:999]",
    );
    expect(c3).toMatchObject({
      verb: "set_keys",
      kind: "gui",
      args: { keys: "right", ttlMs: 250, pulseKey: "space", pulseMs: 450 },
    });

    const c4 = parseLiveCommand("set_keys none");
    expect(c4).toMatchObject({
      verb: "set_keys",
      kind: "gui",
      args: { keys: "", ttlMs: 1200 },
    });
    expect(liveHeldInputDelta(c4!)).toBe(-1);

    const c5 = parseLiveCommand("set_keys none pulse=space");
    expect(c5).toMatchObject({
      verb: "set_keys",
      kind: "gui",
      args: { keys: "", ttlMs: 1200, pulseKey: "space", pulseMs: 200 },
    });
  });

  it("rejects modifiers, destructive keys, placeholders, and >2 sustained keys", () => {
    expect(normalizeSafeControlKey("cmd")).toBeUndefined();
    expect(normalizeSafeControlKey("ctrl")).toBeUndefined();
    expect(normalizeSafeControlKey("shift")).toBeUndefined();
    expect(normalizeSafeControlKey("enter")).toBeUndefined();
    expect(normalizeSafeControlKey("escape")).toBeUndefined();
    expect(normalizeSafeControlKey("backspace")).toBeUndefined();
    expect(normalizeSafeControlKey("right")).toBe("right");
    expect(normalizeSafeControlKey("ArrowLeft")).toBe("left");
    expect(normalizeSafeControlKey("w")).toBe("w");

    expect(parseLiveCommand("set_keys cmd+q")).toBeUndefined();
    expect(parseLiveCommand("set_keys ctrl+c")).toBeUndefined();
    expect(parseLiveCommand("set_keys shift+right")).toBeUndefined();
    expect(parseLiveCommand("set_keys enter")).toBeUndefined();
    expect(parseLiveCommand("set_keys w+a+d")).toBeUndefined();
    expect(parseLiveCommand("set_keys right pulse=cmd:200")).toBeUndefined();
    expect(parseLiveCommand("set_keys key")).toBeUndefined();
  });
});

describe("Step 1 CompanionExecutor: async key-state lease", () => {
  function setupExecutor() {
    const sentPackets: ComputerCommandsData[] = [];
    const transport: CompanionExecutorTransport = {
      isClientConnected: true,
      sendJson(type, data) {
        if (type !== "computer.commands") return true;
        const packet = data as ComputerCommandsData;
        sentPackets.push(packet);
        queueMicrotask(() => {
          executor.onCommandResult({
            cmd_id: packet.cmd_id,
            ok: true,
            status: "succeeded",
            observed: {},
          });
        });
        return true;
      },
    };
    const executor = new CompanionExecutor({
      transport,
      getMode: () => "drive",
      getSessionId: () => "sess-1",
    });
    executor.onFrameMeta(makeMeta());
    executor.beginTask();
    return { executor, sentPackets };
  }

  it("applies diff-only transitions and 0-UDS lease renewal", async () => {
    const { executor, sentPackets } = setupExecutor();
    const signal = new AbortController().signal;

    // 1. Acquire right
    const r1 = await executor.execute(
      parseLiveCommand("set_keys right ttl=600")!,
      makeFrame(1),
      signal,
    );
    expect(r1.ok).toBe(true);
    expect(executor.activeLeasedKeys).toEqual(["right"]);
    expect(sentPackets.map((p) => p.cmds[0]!.line)).toEqual(["hold right"]);

    // 2. Renew right -> 0 IPC sent
    const r2 = await executor.execute(
      parseLiveCommand("set_keys right ttl=600")!,
      makeFrame(2),
      signal,
    );
    expect(r2.ok).toBe(true);
    expect(sentPackets).toHaveLength(1);

    // 3. Add space -> ONLY `hold space` sent (right stays continuously held)
    const r3 = await executor.execute(
      parseLiveCommand("set_keys right+space ttl=600")!,
      makeFrame(3),
      signal,
    );
    expect(r3.ok).toBe(true);
    expect(executor.activeLeasedKeys).toEqual(["right", "space"]);
    expect(sentPackets.map((p) => p.cmds[0]!.line)).toEqual([
      "hold right",
      "hold space",
    ]);

    // 4. Drop space, keep right -> ONLY `release space` sent
    const r4 = await executor.execute(
      parseLiveCommand("set_keys right ttl=600")!,
      makeFrame(4),
      signal,
    );
    expect(r4.ok).toBe(true);
    expect(executor.activeLeasedKeys).toEqual(["right"]);
    expect(sentPackets.map((p) => p.cmds[0]!.line)).toEqual([
      "hold right",
      "hold space",
      "release space",
    ]);

    // 5. Switch direction right -> left: release right then hold left
    const r5 = await executor.execute(
      parseLiveCommand("set_keys left ttl=600")!,
      makeFrame(5),
      signal,
    );
    expect(r5.ok).toBe(true);
    expect(executor.activeLeasedKeys).toEqual(["left"]);
    expect(sentPackets.map((p) => p.cmds[0]!.line)).toEqual([
      "hold right",
      "hold space",
      "release space",
      "release right",
      "hold left",
    ]);

    await executor.endTask();
    expect(executor.activeLeasedKeys).toEqual([]);
    expect(sentPackets.at(-1)?.cmds[0]?.line).toBe("release all");
    executor.dispose();
  });

  it("fires non-blocking pulse and releases only the pulsed key", async () => {
    vi.useFakeTimers();
    try {
      const { executor, sentPackets } = setupExecutor();
      const signal = new AbortController().signal;

      const t0 = Date.now();
      const res = await executor.execute(
        parseLiveCommand("set_keys right ttl=800 pulse=space:120")!,
        makeFrame(1),
        signal,
      );
      expect(res.ok).toBe(true);
      expect(Date.now() - t0).toBeLessThan(50);
      expect(executor.activeLeasedKeys).toEqual(["right"]);
      expect(sentPackets.map((p) => p.cmds[0]!.line)).toEqual([
        "hold right",
        "hold space",
      ]);

      await vi.advanceTimersByTimeAsync(140);
      expect(sentPackets.map((p) => p.cmds[0]!.line)).toEqual([
        "hold right",
        "hold space",
        "release space",
      ]);
      // Sustained key `right` is still leased!
      expect(executor.activeLeasedKeys).toEqual(["right"]);

      // Watchdog expires after TTL -> release all
      await vi.advanceTimersByTimeAsync(750);
      expect(executor.activeLeasedKeys).toEqual([]);
      expect(sentPackets.at(-1)?.cmds[0]?.line).toBe("release all");

      await executor.endTask();
      executor.dispose();
    } finally {
      vi.useRealTimers();
    }
  });

  it("releases leased keys on focus change and before discrete commands", async () => {
    const { executor, sentPackets } = setupExecutor();
    const signal = new AbortController().signal;

    await executor.execute(
      parseLiveCommand("set_keys d ttl=800")!,
      makeFrame(1),
      signal,
    );
    expect(executor.activeLeasedKeys).toEqual(["d"]);

    // Focus switches to another app -> immediate cleanup release all
    executor.onFrameMeta(
      makeMeta({
        seq: 2,
        capture_pid: 9999,
        frontmost_bundle_id: "com.apple.Safari",
        frontmost_app: "Safari",
      }),
    );
    await Promise.resolve();
    expect(executor.activeLeasedKeys).toEqual([]);
    expect(sentPackets.at(-1)?.cmds[0]?.line).toBe("release all");

    // Re-acquire on new non-protected target then issue discrete press -> releases before press
    const r2 = await executor.execute(
      parseLiveCommand("set_keys w ttl=800")!,
      makeFrame(3),
      signal,
    );
    expect(r2.ok).toBe(true);
    expect(executor.activeLeasedKeys).toEqual(["w"]);
    await executor.execute(
      parseLiveCommand("press space")!,
      makeFrame(4),
      signal,
    );
    expect(executor.activeLeasedKeys).toEqual([]);
    const tail = sentPackets.slice(-2).map((p) => p.cmds[0]!.line);
    expect(tail).toEqual(["release all", "press space"]);

    await executor.endTask();
    executor.dispose();
  });

  it("preserves an in-flight pulse when a steady sustained-only set_keys tick arrives 85ms later", async () => {
    vi.useFakeTimers();
    try {
      const { executor, sentPackets } = setupExecutor();
      const signal = new AbortController().signal;

      // Tick 1: move right + 220ms jump pulse
      const r1 = await executor.execute(
        parseLiveCommand("set_keys right ttl=1200 pulse=space:220")!,
        makeFrame(1),
        signal,
      );
      expect(r1.ok).toBe(true);
      expect(sentPackets.map((p) => p.cmds[0]!.line)).toEqual([
        "hold right",
        "hold space",
      ]);

      // 85ms later (~12 FPS), Tick 2 chooses steady movement `set_keys right ttl=1200`
      await vi.advanceTimersByTimeAsync(85);
      const r2 = await executor.execute(
        parseLiveCommand("set_keys right ttl=1200")!,
        makeFrame(2),
        signal,
      );
      expect(r2.ok).toBe(true);
      // Must NOT cancel `space` early at 85ms!
      expect(sentPackets.map((p) => p.cmds[0]!.line)).toEqual([
        "hold right",
        "hold space",
      ]);

      // Still held at 185ms
      await vi.advanceTimersByTimeAsync(100);
      expect(sentPackets.map((p) => p.cmds[0]!.line)).toEqual([
        "hold right",
        "hold space",
      ]);

      // Released cleanly once the 220ms pulse finishes (at 235ms)
      await vi.advanceTimersByTimeAsync(50);
      expect(sentPackets.map((p) => p.cmds[0]!.line)).toEqual([
        "hold right",
        "hold space",
        "release space",
      ]);
      expect(executor.activeLeasedKeys).toEqual(["right"]);

      await executor.endTask();
      executor.dispose();
    } finally {
      vi.useRealTimers();
    }
  });

  it("forces cleanup and never strands a pulsed key when releaseAll invalidates an in-flight hold", async () => {
    vi.useFakeTimers();
    try {
      const sentPackets: ComputerCommandsData[] = [];
      let resolveInFlightHold: (() => void) | undefined;
      let holdPacketCmdId: string | undefined;

      const executor = new CompanionExecutor({
        transport: {
          isClientConnected: true,
          sendJson(type, data) {
            if (type !== "computer.commands") return true;
            const packet = data as ComputerCommandsData;
            sentPackets.push(packet);
            const line = packet.cmds[0]?.line ?? "";
            if (line === "hold space" && !holdPacketCmdId) {
              holdPacketCmdId = packet.cmd_id;
              resolveInFlightHold = () => {
                executor.onCommandResult({
                  cmd_id: packet.cmd_id,
                  ok: true,
                  status: "succeeded",
                  observed: {},
                });
              };
              return true;
            }
            queueMicrotask(() => {
              executor.onCommandResult({
                cmd_id: packet.cmd_id,
                ok: true,
                status: "succeeded",
                observed: {},
              });
            });
            return true;
          },
        },
        getMode: () => "drive",
        getSessionId: () => "sess-race",
      });
      executor.onFrameMeta(makeMeta());
      executor.beginTask();

      // Start pulse-only command; `hold space` is now in flight awaiting receipt.
      const execPromise = executor.execute(
        parseLiveCommand("set_keys none pulse=space:400")!,
        makeFrame(1),
        new AbortController().signal,
      );
      await vi.advanceTimersByTimeAsync(0);
      expect(sentPackets.map((p) => p.cmds[0]!.line)).toEqual(["hold space"]);

      // Concurrent invalidation via releaseAll() fires before `hold space` resolves.
      await executor.releaseAll();
      expect(sentPackets.map((p) => p.cmds[0]!.line)).toEqual([
        "hold space",
        "release all",
      ]);

      // In-flight `hold space` now resolves ok:true AFTER the earlier releaseAll().
      resolveInFlightHold!();
      const res = await execPromise;
      expect(res.ok).toBe(false);
      expect(res.error).toBe("stale_context");
      // Must force a post-invalidation `release all` so `space` cannot stay down!
      expect(sentPackets.map((p) => p.cmds[0]!.line)).toEqual([
        "hold space",
        "release all",
        "release all",
      ]);
      expect(executor.activeLeasedKeys).toEqual([]);
      expect(executor.hasActiveHeldInput).toBe(false);

      // No stale pulse timer was armed.
      await vi.advanceTimersByTimeAsync(1_000);
      expect(sentPackets).toHaveLength(3);

      await executor.endTask();
      executor.dispose();
    } finally {
      vi.useRealTimers();
    }
  });

  it("refuses set_keys upfront when SafetyGate requires human confirmation instead of dropping approvedGrant", async () => {
    const sentLines: string[] = [];
    const confirmCalls: unknown[] = [];
    const executor = new CompanionExecutor({
      transport: {
        isClientConnected: true,
        sendJson(type, data) {
          if (type !== "computer.commands") return true;
          const packet = data as ComputerCommandsData;
          sentLines.push(...packet.cmds.map((c) => c.line));
          return true;
        },
      },
      getMode: () => "drive",
      getSessionId: () => "sess-confirm",
      onConfirmRequested: (req) => confirmCalls.push(req),
    });
    executor.onFrameMeta(makeMeta({ frontmost_bundle_id: "com.apple.Safari" }));
    executor.onAxElements({
      table_id: "ax-pay",
      frame_seq: 1,
      target_bundle_id: "com.apple.Safari",
      target_pid: 4242,
      truncated: false,
      elements: [
        {
          n: 1,
          role: "AXButton",
          name: "Pay now",
          enabled: true,
          bounds: [200, 200, 120, 36],
          actions: ["AXPress"],
          is_focused_editable: true,
        },
      ],
    });
    executor.beginTask();

    const blocked = await executor.execute(
      parseLiveCommand("set_keys none pulse=space:220")!,
      makeFrame(1),
      new AbortController().signal,
    );
    expect(blocked.ok).toBe(false);
    expect(blocked.error).toBe("set_keys_requires_confirmation");
    expect(sentLines).toEqual([]);
    expect(confirmCalls).toEqual([]);

    await executor.endTask();
    executor.dispose();
  });
});

describe("Step 1 LiveLoop: rolling 512px continuous control & static stall escalation", () => {
  it("runs moving set_keys without action_cycle false-kill, boosts FPS, and escalates on static stall", async () => {
    let seq = 1;
    let advancing = true;
    const current = () => makeFrame(seq, seq * 100);
    const frames: LiveFrameSource = {
      latest: () => current(),
      async waitFresh(_afterTs, _timeoutMs) {
        if (advancing) {
          seq += 1;
          return { frame: current(), fresh: true };
        }
        return { frame: current(), fresh: false };
      },
      async capture() {
        return current();
      },
    };

    const fpsChanges: Array<number | undefined> = [];
    const leased: string[] = [];
    let releaseCalls = 0;
    const executor: LiveExecutor = {
      get activeLeasedKeys() {
        return [...leased];
      },
      get hasActiveHeldInput() {
        return leased.length > 0;
      },
      async execute(cmd: LiveCommand): Promise<LiveActionResult> {
        const now = Date.now();
        if (cmd.verb === "set_keys") {
          leased.length = 0;
          const k = String(cmd.args.keys ?? "").trim();
          if (k) leased.push(...k.split("+"));
        }
        return { command: cmd, ok: true, startedAt: now, finishedAt: now + 1 };
      },
      async releaseAll() {
        releaseCalls += 1;
        leased.length = 0;
      },
      beginTask() {},
      async endTask() {
        leased.length = 0;
      },
    };

    const fastRequests: ChatMessage[][] = [];
    const slowCalls: number[] = [];
    let tick = 0;
    const model: LiveModel = {
      async *streamFast(messages: ChatMessage[]) {
        fastRequests.push(messages);
        tick += 1;
        if (tick === 7) {
          // Freeze screen to verify static-stall escalation!
          advancing = false;
        }
        yield "set_keys right ttl=800\n";
      },
      async completeSlow(): Promise<LiveSlowCompletion> {
        slowCalls.push(tick);
        return {
          content: JSON.stringify({
            goal_met: true,
            keep_running: false,
            next_plan: "",
            user_reply: "Paused cleanly after static screen.",
          }),
          elapsedMs: 10,
        };
      },
      async prefill() {},
      async detectMaxModelLen() {
        return 131_072;
      },
    };

    const loop = new LiveLoop({
      model,
      executor,
      frames,
      setCaptureFrameRate: (fps) => fpsChanges.push(fps),
      params: {
        continuousControlStaticStallTicks: 4,
        continuousControlWaitFreshMs: 10,
      },
    });

    const outcome = await loop.submitTask("Move right continuously");
    expect(outcome.status).toBe("completed");
    // Ran 6 moving ticks + 4 static ticks (no premature action_cycle kill at tick 2/3!)
    expect(fastRequests.length).toBeGreaterThanOrEqual(9);
    expect(slowCalls.length).toBe(1);
    // Continuous ticks used compact 2-message [system, user] prompt (not growing ledger!)
    expect(fastRequests[2]!.length).toBe(2);
    expect(fastRequests[2]![0]!.role).toBe("system");
    expect(fastRequests[2]![0]!.content).toBe(fastRequests[3]![0]!.content);
    expect(Array.isArray(fastRequests[2]![1]!.content)).toBe(true);
    // Capture FPS boosted to 12 during continuous control and restored to undefined on exit
    expect(fpsChanges[0]).toBe(12);
    expect(fpsChanges.at(-1)).toBeUndefined();
    // Leased keys released before Slow and on exit
    expect(releaseCalls).toBeGreaterThan(0);
    expect(leased).toEqual([]);
  });

  it("refreshes stale executionFrame from frames.latest() after stale_context when waitFresh misses an earlier frame", async () => {
    let latestFrame = makeFrame(40, 1000);
    const frames: LiveFrameSource = {
      latest: () => latestFrame,
      async waitFresh() {
        // Newer frame arrived BEFORE finishedAt, so waitFresh(finishedAt) times out!
        return { frame: latestFrame, fresh: false };
      },
      async capture() {
        return latestFrame;
      },
    };

    const executedSeqs: number[] = [];
    const executor: LiveExecutor = {
      async execute(
        cmd: LiveCommand,
        frame?: LiveFrame,
      ): Promise<LiveActionResult> {
        const now = Date.now();
        const seq = frame?.companionSeq ?? -1;
        if (cmd.verb === "click") executedSeqs.push(seq);
        if (cmd.verb === "click" && seq < latestFrame.companionSeq) {
          return {
            command: cmd,
            ok: false,
            error: "stale_context",
            startedAt: now,
            finishedAt: now + 5,
          };
        }
        return { command: cmd, ok: true, startedAt: now, finishedAt: now + 5 };
      },
      async releaseAll() {},
      beginTask() {},
      async endTask() {},
    };

    const stepImageCounts: number[] = [];
    let step = 0;
    const model: LiveModel = {
      async *streamFast(messages: ChatMessage[]) {
        step += 1;
        const lastMsg = messages.at(-1);
        const imgs = Array.isArray(lastMsg?.content)
          ? lastMsg.content.filter((p) => p.type === "image_url").length
          : 0;
        stepImageCounts.push(imgs);
        if (step === 1) {
          // Simulate newer frame arriving while Fast inference is in flight
          latestFrame = makeFrame(42, 1200);
          yield "click 283 356\n";
          return;
        }
        if (step === 2) {
          yield "click 283 356\n";
          return;
        }
        yield "done\n";
      },
      async completeSlow(): Promise<LiveSlowCompletion> {
        return {
          content: JSON.stringify({
            goal_met: true,
            keep_running: false,
            next_plan: "",
            user_reply: "Opened the link.",
          }),
          elapsedMs: 10,
        };
      },
      async prefill() {},
      async detectMaxModelLen() {
        return 131_072;
      },
    };

    const loop = new LiveLoop({ model, executor, frames });
    const outcome = await loop.submitTask("Click the search result link");
    expect(outcome.status).toBe("completed");
    // Step 1 clicked on seq 40 (rejected), Step 2 refreshed to seq 42 and succeeded!
    expect(executedSeqs).toEqual([40, 42]);
    // Step 2 attached the refreshed frame image so the model saw the updated screen!
    expect(stepImageCounts[1]).toBe(1);
    await loop.close();
  });

  it("requests captureAfterAction after stale_context when frames.latest() has not yet advanced", async () => {
    let latestFrame = makeFrame(40, 1000);
    let probeCalls = 0;
    const frames: LiveFrameSource = {
      latest: () => latestFrame,
      async waitFresh() {
        return { frame: latestFrame, fresh: false };
      },
      async capture() {
        return latestFrame;
      },
      async captureAfterAction({ accept }) {
        probeCalls += 1;
        latestFrame = makeFrame(43, 1500);
        return accept(latestFrame) ? latestFrame : undefined;
      },
    };

    const executedSeqs: number[] = [];
    const executor: LiveExecutor = {
      async execute(
        cmd: LiveCommand,
        frame?: LiveFrame,
      ): Promise<LiveActionResult> {
        const now = Date.now();
        const seq = frame?.companionSeq ?? -1;
        if (cmd.verb === "click") executedSeqs.push(seq);
        if (cmd.verb === "click" && seq <= 40) {
          return {
            command: cmd,
            ok: false,
            error: "stale_context",
            startedAt: now,
            finishedAt: now + 5,
          };
        }
        return { command: cmd, ok: true, startedAt: now, finishedAt: now + 5 };
      },
      async releaseAll() {},
      beginTask() {},
      async endTask() {},
    };

    let step = 0;
    const model: LiveModel = {
      async *streamFast() {
        step += 1;
        if (step <= 2) {
          yield "click 283 356\n";
          return;
        }
        yield "done\n";
      },
      async completeSlow(): Promise<LiveSlowCompletion> {
        return {
          content: JSON.stringify({
            goal_met: true,
            keep_running: false,
            next_plan: "",
            user_reply: "Clicked after fresh probe.",
          }),
          elapsedMs: 10,
        };
      },
      async prefill() {},
      async detectMaxModelLen() {
        return 131_072;
      },
    };

    const loop = new LiveLoop({ model, executor, frames });
    const outcome = await loop.submitTask("Click the link after capture probe");
    expect(outcome.status).toBe("completed");
    expect(probeCalls).toBe(1);
    expect(executedSeqs).toEqual([40, 43]);
    await loop.close();
  });

  it("releases leased/pulsed keys on setSecureInput(true), pulse-only focus change, distinct pulse replacement, and rejects non-drive modes", async () => {
    vi.useFakeTimers();
    try {
      const sentPackets: ComputerCommandsData[] = [];
      let mode: "drive" | "guide" | "background" = "drive";
      const executor = new CompanionExecutor({
        transport: {
          isClientConnected: true,
          sendJson(type, data) {
            if (type !== "computer.commands") return true;
            const packet = data as ComputerCommandsData;
            sentPackets.push(packet);
            queueMicrotask(() => {
              executor.onCommandResult({
                cmd_id: packet.cmd_id,
                ok: true,
                status: "succeeded",
                observed: {},
              });
            });
            return true;
          },
        },
        getMode: () => mode,
        getSessionId: () => "sess-sec",
      });
      executor.onFrameMeta(makeMeta());
      executor.beginTask();
      const signal = new AbortController().signal;

      // 1. setSecureInput(true) immediately releases held keys via release all.
      await executor.execute(
        parseLiveCommand("set_keys right ttl=1200")!,
        makeFrame(1),
        signal,
      );
      expect(executor.activeLeasedKeys).toEqual(["right"]);
      executor.setSecureInput(true);
      await Promise.resolve();
      expect(executor.activeLeasedKeys).toEqual([]);
      expect(sentPackets.at(-1)?.cmds[0]?.line).toBe("release all");
      executor.setSecureInput(false);

      // 2. Pulse-only command preserves #keyLeaseContext and releases on focus switch.
      await executor.execute(
        parseLiveCommand("set_keys none pulse=space:400")!,
        makeFrame(2),
        signal,
      );
      executor.onFrameMeta(
        makeMeta({
          seq: 3,
          capture_pid: 8888,
          frontmost_bundle_id: "com.apple.Safari",
          frontmost_app: "Safari",
        }),
      );
      await Promise.resolve();
      expect(sentPackets.at(-1)?.cmds[0]?.line).toBe("release all");

      // 3. Consecutive distinct pulses release the prior pulsed key before holding the new one.
      sentPackets.length = 0;
      await executor.execute(
        parseLiveCommand("set_keys right ttl=1200 pulse=space:400")!,
        makeFrame(4),
        signal,
      );
      await executor.execute(
        parseLiveCommand("set_keys right ttl=1200 pulse=z:400")!,
        makeFrame(5),
        signal,
      );
      const lines = sentPackets.map((p) => p.cmds[0]?.line);
      expect(lines).toEqual([
        "hold right",
        "hold space",
        "release space",
        "hold z",
      ]);

      // 4. dispose() clears pending lease/pulse timers so no late release fires.
      sentPackets.length = 0;
      executor.dispose();
      await vi.advanceTimersByTimeAsync(2_000);
      expect(sentPackets).toHaveLength(0);

      // 5. Non-drive modes reject set_keys cleanly.
      mode = "guide";
      const guideRes = await executor.execute(
        parseLiveCommand("set_keys right ttl=800")!,
        makeFrame(6),
        signal,
      );
      expect(guideRes.ok).toBe(false);
      mode = "background";
      const bgRes = await executor.execute(
        parseLiveCommand("set_keys right ttl=800")!,
        makeFrame(7),
        signal,
      );
      expect(bgRes.ok).toBe(false);
      expect(bgRes.error).toBe("set_keys_requires_drive");
    } finally {
      vi.useRealTimers();
    }
  });

  it("recognizes space in multi-key hold for SafetyGate Rule 3 and keeps desktop media goals ROI-eligible", () => {
    expect(
      activationKey({
        line: "set_keys d+w pulse=space:220",
        verb: "hold",
        category: "acting",
        args: ["d", "w", "space"],
        keys: ["d", "w", "space"],
      }),
    ).toBe("space");
    expect(
      activationKey({
        line: "set_keys e+space",
        verb: "hold",
        category: "acting",
        args: ["e", "space"],
        keys: ["e", "space"],
      }),
    ).toBe("space");

    // Standard desktop media/player grounding goals MUST stay ROI-eligible (no bench regression).
    expect(isRoiEligibleGoal("Play the video")).toBe(true);
    expect(isRoiEligibleGoal("Click to play the audio")).toBe(true);
    expect(isRoiEligibleGoal("Play this clip")).toBe(true);
    expect(isRoiEligibleGoal("Start playing the track")).toBe(true);
    expect(isRoiEligibleGoal("Control the player")).toBe(true);

    // Continuous gameplay prompts remain excluded from single-target 4K ROI veto.
    expect(isRoiEligibleGoal("Play this game")).toBe(false);
    expect(isRoiEligibleGoal("帮我玩游戏")).toBe(false);
    expect(isRoiEligibleGoal("继续玩")).toBe(false);
  });

  it("grants one screen_edge pivot grace burst when Slow switches to a hotkey after a prior stall", async () => {
    let seq = 1;
    const frames: LiveFrameSource = {
      latest: () => makeFrame(seq, seq * 100),
      async waitFresh() {
        seq += 1;
        return { frame: makeFrame(seq, seq * 100), fresh: true };
      },
      async capture() {
        return makeFrame(seq, seq * 100);
      },
    };
    const executed: string[] = [];
    const executor: LiveExecutor = {
      async execute(cmd: LiveCommand): Promise<LiveActionResult> {
        executed.push(cmd.raw);
        const now = Date.now();
        if (cmd.raw === "click 243 14") {
          return {
            command: cmd,
            ok: false,
            error: "screen_edge",
            startedAt: now,
            finishedAt: now + 1,
          };
        }
        return { command: cmd, ok: true, startedAt: now, finishedAt: now + 1 };
      },
      async releaseAll() {},
      beginTask() {},
      async endTask() {},
    };

    let fastStep = 0;
    let slowCall = 0;
    const model: LiveModel = {
      async *streamFast() {
        fastStep += 1;
        if (fastStep <= 2) {
          // Burst 1: repeat click -> triggers period-1 action_cycle (stalledBursts = 1).
          yield "click 500 500\n";
          return;
        }
        if (fastStep === 3) {
          // Burst 2: follows Slow's menu-bar click -> rejected by screen_edge.
          yield "click 243 14\n";
          return;
        }
        if (fastStep === 4) {
          // Burst 3 (granted by screen_edge pivot grace): runs Slow's hotkey!
          yield "hotkey cmd+shift+b\n";
          return;
        }
        yield 'done "opened bookmarks"\n';
      },
      async completeSlow(): Promise<LiveSlowCompletion> {
        slowCall += 1;
        if (slowCall === 1) {
          return {
            content: JSON.stringify({
              goal_met: false,
              keep_running: true,
              next_plan: "click 243 14",
              progress_made: false,
              stuck: false,
            }),
            elapsedMs: 5,
          };
        }
        if (slowCall === 2) {
          return {
            content: JSON.stringify({
              goal_met: false,
              keep_running: true,
              next_plan:
                "Step 1: hotkey cmd+shift+B to reveal the Chrome bookmark bar, then click working",
              progress_made: false,
              stuck: false,
            }),
            elapsedMs: 5,
          };
        }
        return {
          content: JSON.stringify({
            goal_met: true,
            keep_running: false,
            next_plan: "",
            user_reply: "Opened bookmarks.",
          }),
          elapsedMs: 5,
        };
      },
      async prefill() {},
      async detectMaxModelLen() {
        return 131_072;
      },
    };

    const loop = new LiveLoop({
      model,
      executor,
      frames,
      params: {
        maxConsecutiveStalledBursts: 2,
        postActionSettleMs: 0,
        postActionFreshTimeoutMs: 5,
      },
      sleep: async () => {},
    });
    const outcome = await loop.submitTask("打开 Chrome 收藏夹里的 working");
    expect(outcome.status).toBe("completed");
    expect(executed).toContain("click 243 14");
    expect(executed).toContain("hotkey cmd+shift+b");
    await loop.close();
  });
});
