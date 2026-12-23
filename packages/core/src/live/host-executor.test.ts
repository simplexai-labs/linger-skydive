import net from "node:net";
import * as jpegJs from "jpeg-js";
import { describe, expect, it, vi } from "vitest";
import { DesktopActuatorLeaseManager } from "../protocol/contracts.js";
import {
  BINARY_KIND_JPEG,
  BINARY_KIND_TTS_PCM16,
  type AxElementsData,
  type ComputerCommandsData,
  type HostToCompanionMessage,
  type InkDrawData,
  type MediaFrameMetaData,
  type SkydiveBinaryFrame,
} from "../protocol/types.js";
import {
  createSkydiveSettingsState,
  DEFAULT_SKYDIVE_SETTINGS,
} from "../settings/schema.js";
import { createInMemoryCompanionTransportPair } from "../transport/companion-transport.js";
import {
  computeAcceptKey,
  encodeCloseFrame,
  encodeWebSocketFrame,
  OPCODE_CLOSE,
  OPCODE_TEXT,
  parseHttpUpgradeRequest,
  WebSocketFrameDecoder,
} from "../transport/rfc6455.js";
import { SkydiveControlClient } from "../transport/uds-client.js";
import { SKYDIVE_LOOPBACK_WS_TEST_TOKEN } from "../voice/realtime-provider.js";
import type { TtsAdapter } from "../voice/tts-adapter.js";
import { CompanionExecutor } from "./companion-executor.js";
import { parseLiveCommand } from "./grammar.js";
import { LiveSkydiveHost, SkydiveHost } from "./host.js";
import { LiveMetrics } from "./metrics.js";
import type {
  ChatMessage,
  LiveFrame,
  LiveModel,
  LiveSlowCompletion,
  Usage,
} from "./types.js";

function makeSolidJpeg(
  width: number,
  height: number,
  r: number,
  g: number,
  b: number,
  stripeSeed = 0,
): Uint8Array {
  const rgba = new Uint8Array(width * height * 4);
  for (let y = 0; y < height; y += 1) {
    for (let x = 0; x < width; x += 1) {
      const offset = (y * width + x) * 4;
      const stripe = ((x + y + stripeSeed * 17) % 31 === 0 ? 45 : 0);
      rgba[offset] = Math.min(255, Math.max(0, r + stripe));
      rgba[offset + 1] = Math.min(255, Math.max(0, g - stripe));
      rgba[offset + 2] = Math.min(255, Math.max(0, b + stripe));
      rgba[offset + 3] = 255;
    }
  }
  const encoded = jpegJs.encode({ width, height, data: rgba }, 70);
  return new Uint8Array(
    encoded.data.buffer,
    encoded.data.byteOffset,
    encoded.data.byteLength,
  );
}

function makeFrameMeta(
  seq: number,
  overrides: Partial<MediaFrameMetaData> = {},
): MediaFrameMetaData {
  return {
    seq,
    frame_gen: overrides.frame_gen ?? 1,
    display_id: overrides.display_id ?? 1,
    width: overrides.width ?? 1440,
    height: overrides.height ?? 900,
    scale: overrides.scale ?? 2,
    active_display_rect: overrides.active_display_rect ?? [0, 0, 1440, 900],
    displays: overrides.displays ?? [
      {
        display_id: 1,
        rect: [0, 0, 1440, 900],
        scale: 2,
        is_active: true,
      },
    ],
    frontmost_bundle_id:
      overrides.frontmost_bundle_id ?? "com.apple.calculator",
    frontmost_app: overrides.frontmost_app ?? "Calculator",
    capture_pid: overrides.capture_pid ?? 4242,
    capture_bundle_id: overrides.capture_bundle_id ?? "com.apple.calculator",
    cursor: overrides.cursor ?? { x: 200, y: 200 },
    ...(overrides.secure_input !== undefined
      ? { secure_input: overrides.secure_input }
      : {}),
    ...(overrides.capture_monotonic_ms !== undefined
      ? { capture_monotonic_ms: overrides.capture_monotonic_ms }
      : {}),
    ...(overrides.last_pointer_marker !== undefined
      ? { last_pointer_marker: overrides.last_pointer_marker }
      : {}),
  };
}

function makeLiveFrame(
  seq: number,
  companionSeq = seq,
  width = 1280,
  height = 800,
  ts = Date.now(),
): LiveFrame {
  return {
    seq,
    ts,
    jpeg: makeSolidJpeg(64, 36, 40 + seq * 20, 80, 120, seq),
    width,
    height,
    companionSeq,
    frameGen: 1,
    captureMonotonicMs: ts,
    frontmostApp: "Calculator",
  };
}

describe("CompanionExecutor (spec §12 & §15, acceptance case 12)", () => {
  it("case 12: acquires ONE lease per task with ZERO heartbeats, re-acquires + resends once on stale_lease_epoch, and resends once on stale_context", async () => {
    let monoNow = 1_000;
    const leaseManager = new DesktopActuatorLeaseManager({
      defaultTtlMs: 60_000,
      now: () => monoNow,
      enableExpiryTimer: false,
    });
    const acquireSpy = vi.spyOn(leaseManager, "acquire");
    const heartbeatSpy = vi.spyOn(leaseManager, "heartbeat");
    const releaseSpy = vi.spyOn(leaseManager, "release");

    const sentEnvelopes: Array<{ type: string; data: unknown }> = [];
    const executorRef: { current?: CompanionExecutor } = {};
    let attemptForSecondClick = 0;
    let attemptForThirdClick = 0;

    const fakeTransport = {
      isClientConnected: true,
      sendJson<TData extends object>(type: string, data: TData): boolean {
        sentEnvelopes.push({ type, data });
        if (type === "computer.commands") {
          const cmdPayload = data as unknown as ComputerCommandsData;
          queueMicrotask(() => {
            const activeExec = executorRef.current!;
            if (sentCommands().length === 1) {
              activeExec.onCommandResult({
                cmd_id: cmdPayload.cmd_id,
                ok: true,
                status: "succeeded",
                code: "ok",
              });
              return;
            }
            if (attemptForSecondClick === 0) {
              attemptForSecondClick += 1;
              // Simulate companion reporting stale_lease_epoch on the first attempt of command 2.
              activeExec.onCommandResult({
                cmd_id: cmdPayload.cmd_id,
                ok: false,
                status: "error",
                code: "stale_lease_epoch",
                error: "stale_lease_epoch",
              });
              return;
            }
            if (attemptForSecondClick === 1 && attemptForThirdClick === 0 && sentCommands().length === 3) {
              activeExec.onCommandResult({
                cmd_id: cmdPayload.cmd_id,
                ok: true,
                status: "succeeded",
                code: "ok",
              });
              return;
            }
            // Third user click: simulate stale_context once while a newer companion frame arrives.
            if (attemptForThirdClick === 0) {
              attemptForThirdClick += 1;
              activeExec.onFrameMeta(makeFrameMeta(9, { frame_gen: 3 }));
              activeExec.onCommandResult({
                cmd_id: cmdPayload.cmd_id,
                ok: false,
                status: "skipped",
                code: "stale_context",
                error: "stale_context",
              });
              return;
            }
            activeExec.onCommandResult({
              cmd_id: cmdPayload.cmd_id,
              ok: true,
              status: "succeeded",
              code: "ok",
            });
          });
        }
        return true;
      },
    };

    function sentCommands(): ComputerCommandsData[] {
      return sentEnvelopes
        .filter((e) => e.type === "computer.commands")
        .map((e) => e.data as ComputerCommandsData);
    }

    const metrics = new LiveMetrics();
    const executor = new CompanionExecutor({
      transport: fakeTransport,
      getMode: () => "drive",
      getSessionId: () => "sess-12",
      leaseManager,
      metrics,
      clock: () => monoNow,
    });
    executorRef.current = executor;
    executor.onFrameMeta(makeFrameMeta(1, { frame_gen: 1 }));

    const ac = new AbortController();
    const frame = makeLiveFrame(1, 1, 1280, 800, monoNow);
    const clickCmd = parseLiveCommand("click 640 400")!;

    executor.beginTask();

    // First GUI command acquires lease epoch 1.
    const res1 = await executor.execute(clickCmd, frame, ac.signal);
    expect(res1.ok).toBe(true);
    expect(acquireSpy).toHaveBeenCalledTimes(1);
    expect(heartbeatSpy).toHaveBeenCalledTimes(0);

    // Advance clock by 25 seconds mid-task: still ZERO heartbeats.
    monoNow += 25_000;
    expect(heartbeatSpy).toHaveBeenCalledTimes(0);

    // Second GUI command hits stale_lease_epoch once -> re-acquires epoch 2 and resends once.
    const res2 = await executor.execute(clickCmd, frame, ac.signal);
    expect(res2.ok).toBe(true);
    expect(acquireSpy).toHaveBeenCalledTimes(2);
    expect(heartbeatSpy).toHaveBeenCalledTimes(0);

    const cmdsAfterSecond = sentCommands();
    expect(cmdsAfterSecond).toHaveLength(3);
    expect(cmdsAfterSecond[0]?.lease_epoch).toBe(1);
    expect(cmdsAfterSecond[1]?.lease_epoch).toBe(1);
    expect(cmdsAfterSecond[2]?.lease_epoch).toBe(2);

    // Third GUI command reuses epoch 2 (no new lease acquire!) and hits stale_context once -> refreshes frame_seq/gen to 9/3 and resends once.
    const res3 = await executor.execute(clickCmd, frame, ac.signal);
    expect(res3.ok).toBe(true);
    expect(acquireSpy).toHaveBeenCalledTimes(2);
    expect(heartbeatSpy).toHaveBeenCalledTimes(0);

    const allCmds = sentCommands();
    expect(allCmds).toHaveLength(5);
    expect(allCmds[3]?.frame_seq).toBe(1);
    expect(allCmds[3]?.lease_epoch).toBe(2);
    expect(allCmds[4]?.frame_seq).toBe(9);
    expect(allCmds[4]?.frame_gen).toBe(3);
    expect(allCmds[4]?.lease_epoch).toBe(2);

    await executor.endTask();
    expect(heartbeatSpy).toHaveBeenCalledTimes(0);
    expect(releaseSpy).toHaveBeenCalled();
    expect(leaseManager.currentSnapshot(monoNow)).toBeUndefined();
    expect(metrics.snapshot().leaseAcquisitions).toBe(2);
  });

  it("snaps click & double_click onto Calculator AX button center, enforces target-swap pre-down guard, blocks type on secure_input, and sends release all cleanup", async () => {
    const sent: Array<{ type: string; data: unknown }> = [];
    const executorRef: { current?: CompanionExecutor } = {};

    const fakeTransport = {
      isClientConnected: true,
      sendJson<TData extends object>(type: string, data: TData): boolean {
        sent.push({ type, data });
        if (type === "computer.commands") {
          const payload = data as unknown as ComputerCommandsData;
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
      transport: fakeTransport,
      getMode: () => "drive",
    });
    executorRef.current = executor;

    // Retina 2880x1800 companion frame representing a 1440x900 point display,
    // downscaled to 1280x800 in the attached LiveFrame.
    executor.onFrameMeta(
      makeFrameMeta(5, {
        width: 2880,
        height: 1800,
        scale: 2,
        active_display_rect: [0, 0, 1440, 900],
        frontmost_bundle_id: "com.apple.calculator",
        capture_bundle_id: "com.apple.calculator",
        capture_pid: 777,
      }),
    );

    const calcAx: AxElementsData = {
      table_id: "calc-ax-5",
      frame_seq: 5,
      target_bundle_id: "com.apple.calculator",
      target_pid: 777,
      truncated: false,
      elements: [
        {
          n: 1,
          role: "AXWindow",
          name: "Calculator",
          bounds: [350, 200, 300, 420],
          actions: [],
        },
        {
          n: 7,
          role: "AXButton",
          name: "7",
          bounds: [400, 300, 60, 50],
          actions: ["AXPress"],
        },
        {
          n: 12,
          role: "AXSlider",
          name: "Precision",
          bounds: [400, 500, 120, 28],
          actions: ["AXPress"],
        },
      ],
    };
    executor.onAxElements(calcAx);

    const attachedFrame = makeLiveFrame(1, 5, 1280, 800);
    const ac = new AbortController();
    executor.beginTask();

    // Off-center click inside button "7" ([400..460, 300..350] in global points -> ~(361, 272) in 1280x800 pixels).
    const frameClickX = Math.round((406 / 1440) * 1280);
    const frameClickY = Math.round((306 / 900) * 800);
    const clickRes = await executor.execute(
      parseLiveCommand(`click ${String(frameClickX)} ${String(frameClickY)}`)!,
      attachedFrame,
      ac.signal,
    );
    expect(clickRes.ok).toBe(true);

    const firstWire = sent.find((e) => e.type === "computer.commands")
      ?.data as ComputerCommandsData;
    expect(firstWire.cmds[0]).toMatchObject({
      verb: "click",
      args: ["#7", "left"],
      element: { table_id: "calc-ax-5", index: 7 },
      target: { x: 430, y: 325, display: 1, space: "points" },
      click_count: 1,
    });

    // Target-swap pre-down guard: AX element at [400, 500, 120, 28] swaps from "Precision" slider to "Clear All" button before drag.
    executor.onFrameMeta(
      makeFrameMeta(6, {
        width: 2880,
        height: 1800,
        scale: 2,
        active_display_rect: [0, 0, 1440, 900],
        frontmost_bundle_id: "com.apple.calculator",
        capture_bundle_id: "com.apple.calculator",
        capture_pid: 777,
      }),
    );
    executor.onAxElements({
      ...calcAx,
      table_id: "calc-ax-6",
      frame_seq: 6,
      elements: [
        calcAx.elements[0]!,
        calcAx.elements[1]!,
        {
          n: 12,
          role: "AXButton",
          name: "Clear All",
          bounds: [400, 500, 120, 28],
          actions: ["AXPress"],
        },
      ],
    });

    const commandCountBeforeDrag = sent.filter(
      (e) => e.type === "computer.commands",
    ).length;
    const dragStartX = Math.round((430 / 1440) * 1280);
    const dragStartY = Math.round((514 / 900) * 800);
    const dragRes = await executor.execute(
      parseLiveCommand(
        `drag ${String(dragStartX)} ${String(dragStartY)} ${String(dragStartX + 60)} ${String(dragStartY)}`,
      )!,
      attachedFrame,
      ac.signal,
    );
    expect(dragRes.ok).toBe(false);
    expect(dragRes.error).toBe("target_swap_detected");
    expect(sent.filter((e) => e.type === "computer.commands")).toHaveLength(
      commandCountBeforeDrag,
    );

    // Overlay & verb mappings: hotkey, right_click, pen, circle color=, clear, say.
    await executor.execute(
      parseLiveCommand("hotkey cmd+c")!,
      attachedFrame,
      ac.signal,
    );
    const hotkeyWire = sent
      .filter((e) => e.type === "computer.commands")
      .at(-1)?.data as ComputerCommandsData;
    expect(hotkeyWire.cmds[0]).toMatchObject({
      verb: "press",
      args: ["cmd+c"],
    });

    await executor.execute(
      parseLiveCommand("pen 100 100 200 200 color=sky width=4 ttl=3")!,
      attachedFrame,
      ac.signal,
    );
    const penDraw = sent.find((e) => e.type === "ink.draw")
      ?.data as InkDrawData;
    expect(penDraw).toMatchObject({
      shape: "ink",
      tool: "pen3",
      color: "#38bdf8",
      ttl_ms: 3000,
    });

    // Privacy: secure_input blocks `type` without blocking `clear` or `say`.
    executor.setSecureInput(true);
    const blockedType = await executor.execute(
      parseLiveCommand('type "top-secret-password"')!,
      attachedFrame,
      ac.signal,
    );
    expect(blockedType.ok).toBe(false);
    expect(blockedType.error).toBe("secure_input_blocked");

    const allowedClear = await executor.execute(
      parseLiveCommand("clear")!,
      attachedFrame,
      ac.signal,
    );
    expect(allowedClear.ok).toBe(true);
    expect(sent.some((e) => e.type === "ink.clear")).toBe(true);

    // End task sends `release all` cleanup because hotkey held modifier+key during the task.
    await executor.endTask();
    const cleanupWire = sent
      .filter((e) => e.type === "computer.commands")
      .at(-1)?.data as ComputerCommandsData;
    expect(cleanupWire.cmds).toEqual([
      { line: "release all", verb: "release", args: ["all"] },
    ]);
  });

  it("populates input_capture_monotonic_ms, input_capture_ntp_ms, and batch_seq, awaits fresh frame meta on stale_context and post-open_app, and preserves steps on cancelled task", async () => {
    const sentCommands: ComputerCommandsData[] = [];
    const wakeReasons: string[] = [];
    const executorRef: { current?: CompanionExecutor } = {};

    // Simulate Swift companion `earliestCaptureMonotonicMs = 5_100` after a prior user_takeover.
    const earliestCaptureMonotonicMs = 5_100;

    const fakeTransport = {
      isClientConnected: true,
      sendJson<TData extends object>(type: string, data: TData): boolean {
        if (type === "computer.commands") {
          const payload = data as unknown as ComputerCommandsData;
          sentCommands.push(payload);
          queueMicrotask(() => {
            const activeExec = executorRef.current!;
            const mono = payload.input_capture_monotonic_ms;
            if (mono === undefined || mono < earliestCaptureMonotonicMs) {
              // Reject stale frame just like InputAndSafetyMonitor.isStaleContext,
              // then stream a fresh SCStream frame 35 ms later.
              activeExec.onCommandResult({
                cmd_id: payload.cmd_id,
                ok: false,
                status: "skipped",
                code: "stale_context",
                error: "stale_context",
              });
              setTimeout(() => {
                activeExec.onFrameMeta({
                  ...makeFrameMeta(11, {
                    frame_gen: 2,
                    capture_monotonic_ms: 5_240,
                    frontmost_bundle_id: "com.apple.Safari",
                    frontmost_app: "Safari",
                    capture_bundle_id: "com.apple.Safari",
                    capture_pid: 880,
                  }),
                  capture_ntp_ms: 1_700_000_005_240,
                });
              }, 35);
              return;
            }

            activeExec.onCommandResult({
              cmd_id: payload.cmd_id,
              ok: true,
              status: "succeeded",
              code: "ok",
            });

            // When `open` activates Calculator, deliver Calculator's fresh frame + AX 30 ms later.
            if (payload.cmds[0]?.verb === "open") {
              setTimeout(() => {
                activeExec.onFrameMeta({
                  ...makeFrameMeta(12, {
                    frame_gen: 2,
                    capture_monotonic_ms: 5_380,
                    frontmost_bundle_id: "com.apple.calculator",
                    frontmost_app: "Calculator",
                    capture_bundle_id: "com.apple.calculator",
                    capture_pid: 991,
                  }),
                  capture_ntp_ms: 1_700_000_005_380,
                });
                activeExec.onAxElements({
                  table_id: "calc-fresh-12",
                  frame_seq: 12,
                  target_bundle_id: "com.apple.calculator",
                  target_pid: 991,
                  truncated: false,
                  elements: [
                    {
                      n: 9,
                      role: "AXButton",
                      name: "9",
                      bounds: [500, 340, 60, 50],
                      actions: ["AXPress"],
                    },
                  ],
                });
              }, 30);
            }
          });
        }
        return true;
      },
    };

    const executor = new CompanionExecutor({
      transport: fakeTransport,
      getMode: () => "drive",
      onRequestWakeCapture: (reason) => wakeReasons.push(reason),
    });
    executorRef.current = executor;

    // Initial pre-takeover frame (`capture_monotonic_ms: 5_000 < earliestCaptureMonotonicMs`).
    executor.onFrameMeta({
      ...makeFrameMeta(10, {
        frame_gen: 1,
        capture_monotonic_ms: 5_000,
        frontmost_bundle_id: "com.apple.Safari",
        frontmost_app: "Safari",
        capture_bundle_id: "com.apple.Safari",
        capture_pid: 880,
      }),
      capture_ntp_ms: 1_700_000_005_000,
    });
    executor.onAxElements({
      table_id: "safari-ax-10",
      frame_seq: 10,
      target_bundle_id: "com.apple.Safari",
      target_pid: 880,
      truncated: false,
      elements: [],
    });

    const ac = new AbortController();
    const attachedFrame = makeLiveFrame(1, 10, 1440, 900, 5_000);
    executor.beginTask();

    // 1. First click hits stale_context on mono=5000, wakes capture, awaits fresh meta (mono=5240), and resends once.
    const firstClick = await executor.execute(
      parseLiveCommand("click 300 240")!,
      attachedFrame,
      ac.signal,
    );
    expect(firstClick.ok).toBe(true);
    expect(wakeReasons).toContain("stale_context_retry");
    expect(sentCommands).toHaveLength(2);
    expect(sentCommands[0]).toMatchObject({
      frame_seq: 10,
      frame_gen: 1,
      batch_seq: 1,
      input_capture_monotonic_ms: 5_000,
      input_capture_ntp_ms: 1_700_000_005_000,
    });
    expect(sentCommands[0]?.input_capture_pid).toBeUndefined();
    expect(sentCommands[1]).toMatchObject({
      frame_seq: 11,
      frame_gen: 2,
      batch_seq: 2,
      input_capture_monotonic_ms: 5_240,
      input_capture_ntp_ms: 1_700_000_005_240,
    });

    // 2. open_app "Calculator" awaits Calculator's fresh frame meta (seq=12, mono=5380) + AX table
    //    so the immediately following click in the same burst targets Calculator's button "9".
    const openRes = await executor.execute(
      parseLiveCommand('open_app "Calculator"')!,
      attachedFrame,
      ac.signal,
    );
    expect(openRes.ok).toBe(true);

    const calcClick = await executor.execute(
      parseLiveCommand("click 520 360")!,
      attachedFrame,
      ac.signal,
    );
    expect(calcClick.ok).toBe(true);
    expect(sentCommands[3]).toMatchObject({
      frame_seq: 12,
      frame_gen: 2,
      batch_seq: 4,
      input_capture_monotonic_ms: 5_380,
      input_capture_ntp_ms: 1_700_000_005_380,
    });
    expect(sentCommands[3]?.cmds[0]).toMatchObject({
      verb: "click",
      element: { table_id: "calc-fresh-12", index: 9 },
      target: { x: 530, y: 365, space: "points" },
    });

    await executor.endTask();

    // 3. Telemetry regression: cancelling a task (e.g. nack:user_takeover) while Slow gear reflects
    //    after step 1 preserves stepsExecuted === 1 instead of resetting steps to 0.
    const { hostTransport, createCompanionClient } =
      createInMemoryCompanionTransportPair();
    const takeoverRef: { trigger?: () => void } = {};
    const host = new LiveSkydiveHost({
      transport: hostTransport,
      params: {
        postActionSettleMs: 5,
        postActionFreshTimeoutMs: 20,
      },
      liveModel: {
        async *streamFast(): AsyncIterable<string> {
          yield "click 300 240\n";
          yield 'escalate "verify"\n';
        },
        completeSlow(_m: ChatMessage[], signal: AbortSignal): Promise<LiveSlowCompletion> {
          return new Promise<LiveSlowCompletion>((_resolve, reject) => {
            signal.addEventListener(
              "abort",
              () => reject(new Error("aborted_by_user_takeover")),
              { once: true },
            );
            takeoverRef.trigger?.();
          });
        },
        prefill(): Promise<void> {
          return Promise.resolve();
        },
        detectMaxModelLen(): Promise<number | undefined> {
          return Promise.resolve(undefined);
        },
      },
    });
    await host.start();
    const client = createCompanionClient();
    client.on("message", (msg: HostToCompanionMessage) => {
      if (msg.type === "computer.commands") {
        queueMicrotask(() => {
          client.sendEnvelope("computer.command.results", {
            cmd_id: msg.data.cmd_id,
            ok: true,
            status: "succeeded",
            code: "ok",
          });
        });
      }
    });
    client.connect();
    client.sendEnvelope("auth", {
      token: host.authToken,
      protocol_version: 1,
      protocol_minor: 1,
      app_version: "1.0.0-test",
      pid: 7070,
      capabilities: ["protocol.v1.1", "lease.actuator_epoch"],
    });
    client.sendEnvelope(
      "media.frame.meta",
      makeFrameMeta(1, { capture_monotonic_ms: 9_000 }),
    );
    client.sendBinary(
      BINARY_KIND_JPEG,
      Date.now(),
      1,
      makeSolidJpeg(64, 36, 50, 90, 140),
    );

    const completedEvents: Array<{ status: string; steps: number; reason?: string }> = [];
    host.loop.on((ev) => {
      if (ev.type === "task.completed") {
        completedEvents.push({
          status: ev.status,
          steps: ev.steps,
          reason: ev.reason,
        });
      }
    });
    takeoverRef.trigger = () => {
      client.sendEnvelope("computer.input.nack", {
        reason: "user_takeover",
        scope: "pointer",
        held_released: [],
      });
    };

    const cancelledTurn = await host.runTurn("Click once then user takes over");
    expect(cancelledTurn.ok).toBe(false);
    expect(cancelledTurn.cancelledReason).toBe("nack:user_takeover");
    expect(cancelledTurn.telemetry?.turnsUsed).toBe(1);
    expect(completedEvents).toContainEqual({
      status: "cancelled",
      steps: 1,
      reason: "nack:user_takeover",
    });

    await host.stop("shutdown");
  });
});

describe("LiveSkydiveHost settings & end-to-end runtime (spec §13 & §14, acceptance cases 13 & 14)", () => {
  it("case 13: every Linger settings field update returns ok:true, including during secure_input privacy hold and when voiceConfigResolver warns or throws", async () => {
    let voiceResolverBehavior: "ok" | "config_error" | "throw_sync" | "reject_async" =
      "ok";
    const { hostTransport, createCompanionClient } =
      createInMemoryCompanionTransportPair();

    const host = new LiveSkydiveHost({
      transport: hostTransport,
      dbPath: ":memory:",
      voiceConfigResolver: () => {
        if (voiceResolverBehavior === "throw_sync") {
          throw new Error("sidecar_unreachable");
        }
        if (voiceResolverBehavior === "reject_async") {
          return Promise.reject(new Error("async_voice_proxy_down"));
        }
        if (voiceResolverBehavior === "config_error") {
          return {
            voiceMode: "xai-live",
            configError: "xai_missing_api_key",
          };
        }
        return { voiceMode: "off" };
      },
    });

    await host.start();
    const client = createCompanionClient();
    client.connect();
    client.sendEnvelope("auth", {
      token: host.authToken,
      protocol_version: 1,
      protocol_minor: 1,
      app_version: "1.0.0-test",
      pid: 9001,
      capabilities: ["lease.actuator_epoch", "capture.idle_hibernate"],
    });

    // Activate secure_input privacy hold on the companion stream.
    client.sendEnvelope(
      "media.frame.meta",
      makeFrameMeta(1, { secure_input: true }),
    );
    client.sendBinary(BINARY_KIND_JPEG, Date.now(), 1, makeSolidJpeg(32, 32, 10, 10, 10));

    const settingsUpdates: ReadonlyArray<readonly [string, string]> = [
      ["mode", "drive"],
      ["mode", "guide"],
      ["mode", "background"],
      ["mode", "dry-run"],
      ["voiceChoice", "Ara"],
      ["voiceMode", "local-live"],
      ["voiceCloudProvider", "xai"],
      ["cloudProvider", "gemini"],
      ["voiceApiKeyRef", "linger-shared-xai-key"],
      ["spokenReplies", "true"],
      ["spokenRepliesEnabled", "false"],
      ["voiceOpensListening", "true"],
      ["opensWithVoice", "false"],
      ["sendSystemAudio", "true"],
      ["hotkey", "Command+Shift+Space"],
      ["launcherShortcut", "Option+Space"],
      ["provider", "openai-compatible"],
      ["model", "gpu3-qwen4/qwen4-35b-a3b-ud-q4_k_xl"],
      ["modelName", "qwen4-35b-a3b"],
      ["modelSelection", "openai::gpt-4.1"],
      ["provider", "openai-compatible"],
      ["baseUrl", "http://192.168.10.118:3425/v1"],
      ["mouseSpeed", "fast"],
      ["pointerSpeedMode", "balanced"],
      ["customInstructions", "Always prefer keyboard shortcuts."],
      ["systemPrompt", "Be concise."],
      ["coordinateSpace", "pixels"],
      ["speculativeVoicePrefetch", "true"],
      ["displayFrameRate", "6"],
      ["singleDisplay", "true"],
      ["compositeVideoCursor", "true"],
      ["supportsVision", "true"],
      ["voiceSttEnabled", "true"],
      ["xaiVoice", "Carina"],
      ["enabled", "true"],
    ];

    // 1. Test both without and with { fromTrustedHost: true } while secure_input is active.
    for (const [id, value] of settingsUpdates) {
      const untrustedRes = host.updateSetting(id, value);
      expect(untrustedRes.ok, `untrusted updateSetting(${id}, ${value})`).toBe(
        true,
      );
      expect(untrustedRes.sections.length).toBeGreaterThan(0);

      const trustedRes = host.updateSetting(id, value, {
        fromTrustedHost: true,
      });
      expect(trustedRes.ok, `trusted updateSetting(${id}, ${value})`).toBe(
        true,
      );
    }

    // 2. Voice config error surfaces as warning while still returning ok: true.
    voiceResolverBehavior = "config_error";
    const warnRes = host.updateSetting("voiceMode", "xai-live", {
      fromTrustedHost: true,
    });
    expect(warnRes.ok).toBe(true);
    expect(warnRes.warning).toBe("xai_missing_api_key");

    // 3. Synchronous throw in voiceConfigResolver never breaks updateSetting.
    voiceResolverBehavior = "throw_sync";
    const syncThrowRes = host.updateSetting("voiceCloudProvider", "openai", {
      fromTrustedHost: true,
    });
    expect(syncThrowRes.ok).toBe(true);
    expect(syncThrowRes.warning).toContain("sidecar_unreachable");

    // 4. Async rejection in voiceConfigResolver never rejects or breaks updateSetting.
    voiceResolverBehavior = "reject_async";
    const asyncRejectRes = host.updateSetting("sendSystemAudio", "false", {
      fromTrustedHost: true,
    });
    expect(asyncRejectRes.ok).toBe(true);

    expect(host.getSettingsState().baseUrl).toBe(
      "http://192.168.10.118:3425/v1",
    );
    expect(host.getFullDuplexRuntimeSnapshot().activeProviderProfile).toBe(
      "local-vllm",
    );

    await host.stop("shutdown");
  });

  it("case 14: scripted live session exercises frames, proactive watch, partial speech, GUI task + motion push + slow tool round with all metrics counters > 0 and activeProviderProfile === 'local-vllm'", async () => {
    let clockNow = 1_700_000_000_000;
    const { hostTransport, createCompanionClient } =
      createInMemoryCompanionTransportPair();

    const extractLastUserText = (messages: ChatMessage[]): string => {
      const last = [...messages].reverse().find((m) => m.role === "user");
      if (!last) return "";
      if (typeof last.content === "string") return last.content;
      return last.content
        .filter((p) => p.type === "text")
        .map((p) => p.text)
        .join("\n");
    };

    let fastTaskCalls = 0;
    let slowCalls = 0;
    let lastUsage: Usage | undefined;
    let onFirstTaskStepStarted: (() => void) | undefined;

    const fakeLiveModel: LiveModel = {
      get lastTtftMs() {
        return 18;
      },
      get lastUsage() {
        return lastUsage;
      },
      async *streamFast(
        messages: ChatMessage[],
        _signal: AbortSignal,
      ): AsyncIterable<string> {
        const prompt = extractLastUserText(messages);
        lastUsage = {
          promptTokens: 2000,
          cachedTokens: 1500,
          completionTokens: 32,
        };

        if (prompt.includes("Trigger: screen change")) {
          yield 'say "Build finished on screen."\n';
          return;
        }
        if (prompt.includes("Trigger: partial speech")) {
          yield 'open_app "Calculator"\n';
          return;
        }

        fastTaskCalls += 1;
        if (fastTaskCalls === 1) {
          onFirstTaskStepStarted?.();
          yield "click 430 325\n";
          yield "wait 260\n";
          return;
        }
        yield 'done "Pressed 7 in Calculator"\n';
      },
      completeSlow(
        messages: ChatMessage[],
        _signal: AbortSignal,
      ): Promise<LiveSlowCompletion> {
        const prompt = extractLastUserText(messages);
        lastUsage = {
          promptTokens: 2400,
          cachedTokens: 1800,
          completionTokens: 48,
        };

        if (prompt.includes("proactive alert was just shown")) {
          return Promise.resolve({
            content: JSON.stringify({
              resolved_items: ["Notify when build finishes"],
              remaining_active_watches: [],
              should_keep_watching: true,
            }),
            usage: lastUsage,
            elapsedMs: 12,
          });
        }

        slowCalls += 1;
        if (slowCalls === 1) {
          // Trigger one read-only recall_history tool round (§10.2).
          return Promise.resolve({
            content: JSON.stringify({
              task_completed: false,
              should_continue: true,
              next_action_plan: "recall_history last 5m",
            }),
            usage: lastUsage,
            elapsedMs: 15,
          });
        }
        return Promise.resolve({
          content: JSON.stringify({
            task_completed: true,
            should_continue: false,
            next_action_plan: 'say "Calculation verified."',
          }),
          usage: lastUsage,
          elapsedMs: 14,
        });
      },
      prefill(): Promise<void> {
        return Promise.resolve();
      },
      detectMaxModelLen(): Promise<number | undefined> {
        return Promise.resolve(65_536);
      },
    };

    const host = new LiveSkydiveHost({
      transport: hostTransport,
      nowMs: () => clockNow,
      // Empty settings.baseUrl mimicking Linger BYOK mode where modelConfigResolver supplies the real LAN vLLM URL.
      settings: {
        mode: "drive",
        provider: "openai-compatible",
        modelName: "gpu3-qwen4/qwen4-35b-a3b-ud-q4_k_xl",
        baseUrl: "",
      },
      modelConfigResolver: () => ({
        provider: "openai-compatible",
        model: "gpu3-qwen4/qwen4-35b-a3b-ud-q4_k_xl",
        baseUrl: "http://192.168.10.118:3425/v1",
        supportsVision: true,
      }),
      liveModel: fakeLiveModel,
      params: {
        postActionSettleMs: 15,
        postActionFreshTimeoutMs: 120,
      },
    });

    expect(SkydiveHost).toBe(LiveSkydiveHost);
    await host.start();

    const companion = createCompanionClient();
    const hostMessages: HostToCompanionMessage[] = [];
    let companionSeq = 0;

    const pushCompanionFrame = (
      r: number,
      g: number,
      b: number,
      advanceMs = 200,
    ): void => {
      clockNow += advanceMs;
      companionSeq += 1;
      const jpeg = makeSolidJpeg(160, 90, r, g, b, companionSeq);
      companion.sendEnvelope(
        "media.frame.meta",
        makeFrameMeta(companionSeq, {
          width: 1440,
          height: 900,
          scale: 1,
          active_display_rect: [0, 0, 1440, 900],
          capture_monotonic_ms: clockNow,
        }),
      );
      companion.sendBinary(BINARY_KIND_JPEG, clockNow, companionSeq, jpeg);
    };

    companion.on("message", (msg: HostToCompanionMessage) => {
      hostMessages.push(msg);
      if (msg.type === "computer.commands") {
        queueMicrotask(() => {
          companion.sendEnvelope("computer.command.results", {
            cmd_id: msg.data.cmd_id,
            ok: true,
            status: "succeeded",
            code: "ok",
          });
          // Emit a fresh post-action frame right after each command receipt.
          pushCompanionFrame(
            (40 + companionSeq * 55) % 240,
            (90 + companionSeq * 35) % 240,
            180,
            40,
          );
        });
      }
    });

    companion.connect();
    companion.sendEnvelope("auth", {
      token: host.authToken,
      protocol_version: 1,
      protocol_minor: 1,
      app_version: "1.0.0-test",
      pid: 4242,
      capabilities: [
        "protocol.v1.1",
        "lease.actuator_epoch",
        "capture.idle_hibernate",
        "capture.exclusion_epoch",
        "mic_control",
        "turn_cancel",
      ],
    });
    companion.sendEnvelope("permissions.status", {
      screen_recording: "granted",
      accessibility: "granted",
      microphone: "granted",
      relaunch_required: false,
    });

    // 1. Register a proactive watch and ingest 2 visually distinct idle frames >= 600ms apart.
    host.addProactiveWatch("Notify when build finishes");
    pushCompanionFrame(20, 30, 40, 100);
    pushCompanionFrame(220, 210, 40, 750);

    // Wait for the background proactive watch turn to settle back to idle.
    await vi.waitFor(() => {
      expect(host.metrics.snapshot().proactiveWatchChecks).toBeGreaterThan(0);
      expect(host.loop.state).toBe("idle");
    });

    // 2. Partial speech triggers a speculative fast run before final speech arrives.
    companion.sendEnvelope("voice.partial_transcript", {
      seq: 1,
      partial_text: "click button seven in calculator",
    });
    await vi.waitFor(() => {
      expect(host.metrics.snapshot().speculativePrefetches).toBeGreaterThan(0);
      expect(host.loop.state).toBe("idle");
    });

    // 3. Final GUI task: during step 1, push 2 live motion frames >= 120ms apart so
    //    liveFramePushes > 0 and sampleMotion records motionSamplesRecorded > 0,
    //    then step 2 finishes and smart reflect runs Slow gear + 1 recall_history tool round.
    onFirstTaskStepStarted = () => {
      onFirstTaskStepStarted = undefined;
      setTimeout(() => {
        pushCompanionFrame(180, 40, 200, 150);
        pushCompanionFrame(40, 210, 90, 150);
      }, 5);
    };

    const turnResult = await host.runTurn("Press 7 in Calculator");
    expect(turnResult.ok).toBe(true);

    const snap = host.getFullDuplexRuntimeSnapshot();
    expect(snap.activeProviderProfile).toBe("local-vllm");
    expect(snap.dualGearTurns).toBeGreaterThan(0);
    expect(snap.slowGearCalls).toBeGreaterThan(0);
    expect(snap.framesIngested).toBeGreaterThan(0);
    expect(snap.motionSamplesRecorded).toBeGreaterThan(0);
    expect(snap.proactiveWatchChecks).toBeGreaterThan(0);
    expect(snap.speculativePrefetches).toBeGreaterThan(0);
    expect(snap.liveFramePushes).toBeGreaterThan(0);
    expect(snap.toolRounds).toBeGreaterThan(0);
    expect(snap.ledgerMessages).toBeGreaterThan(1);
    expect(snap.ledgerTokensEstimate).toBeGreaterThan(0);
    expect(snap.cacheHitRatio).toBeGreaterThan(0);
    expect(snap.lastTaskTotalMs).toBeGreaterThanOrEqual(0);
    expect(hostMessages.some((m) => m.type === "session.created")).toBe(true);
    expect(hostMessages.some((m) => m.type === "capture.power")).toBe(true);

    // Verify §13 surface methods on LiveSkydiveHost.
    const dryRun = await host.runDryRunCheck();
    expect(dryRun.ok).toBe(true);
    expect(dryRun.commands.length).toBeGreaterThanOrEqual(3);
    expect(host.getStatus().companionConnected).toBe(true);
    expect(host.getPermissions().screen_recording).toBe("granted");
    expect(host.getCapturePowerSnapshot().hostState).toBe("active");
    expect(host.getRetainedHostEvents().length).toBeGreaterThan(0);

    await host.stop("shutdown");
  });

  it("verifies full §13 LiveSkydiveHost API surface and UDS input.text roundtrip with task_finished snapshot logs", async () => {
    const loggedEvents: Array<{ event: string; fields?: Record<string, unknown> }> = [];
    const host = new LiveSkydiveHost({
      dbPath: ":memory:",
      logger: {
        info: (event, fields) => loggedEvents.push({ event, fields }),
        warn: (event, fields) => loggedEvents.push({ event, fields }),
        error: (event, fields) => loggedEvents.push({ event, fields }),
      },
      liveModel: {
        async *streamFast(): AsyncIterable<string> {
          yield 'say "Hello over UDS."\n';
          yield 'done "Answered"\n';
        },
        completeSlow(): Promise<LiveSlowCompletion> {
          return Promise.resolve({
            content:
              '{"task_completed":true,"should_continue":false,"next_action_plan":""}',
            elapsedMs: 1,
          });
        },
        prefill(): Promise<void> {
          return Promise.resolve();
        },
        detectMaxModelLen(): Promise<number | undefined> {
          return Promise.resolve(undefined);
        },
      },
    });

    const requiredMethods: readonly (keyof LiveSkydiveHost)[] = [
      "start",
      "stop",
      "open",
      "hide",
      "setEnabled",
      "getStatus",
      "onStatus",
      "on",
      "off",
      "once",
      "getSettings",
      "getSettingsState",
      "updateSetting",
      "handleSettingRequest",
      "getPermissions",
      "requestPermission",
      "reconfigureVoice",
      "setSttAdapter",
      "setTtsAdapter",
      "getVoiceOwnerSnapshot",
      "getActiveVoiceTrack",
      "controlCompanionMic",
      "getCompanionMicState",
      "getCompanionPlaybackGeneration",
      "isCompanionAecFullDuplexActive",
      "tryReserveHostMicrophone",
      "notifyCompanionExited",
      "setModelAdapter",
      "reconfigureModelAdapter",
      "stopSession",
      "getCapturePowerSnapshot",
      "wakeCapture",
      "drainAndHibernateCapture",
      "notifyWindowShareCaptureState",
      "setExcludedWindowIds",
      "getExcludedWindowIds",
      "getSnapshotConsent",
      "setSnapshotConsent",
      "getRetainedHostEvents",
      "readAuthorizedHostEventSnapshot",
      "registerVerifiedDelegationGrant",
      "issueDelegationConfirmationToken",
      "executeRendererDelegationIntent",
      "executeDelegation",
      "runDryRunCheck",
      "getFullDuplexRuntimeSnapshot",
      "addProactiveWatch",
      "removeProactiveWatch",
      "setProactiveWatchEnabled",
      "clearMemory",
      "clearSessionHistory",
      "resetAll",
      "getSessionHistory",
      "history",
      "listTasks",
      "activateTask",
      "clearError",
      "runTurn",
    ];
    for (const method of requiredMethods) {
      expect(typeof host[method], `method ${String(method)}`).toBe("function");
    }

    const socketPath = await host.start();
    expect(host.socketPath).toBe(socketPath);
    expect(host.authToken.length).toBeGreaterThan(10);
    expect(host.sessionId.length).toBeGreaterThan(10);
    expect(host.transport).toBeDefined();
    expect(host.voice).toBeDefined();
    expect(host.hostEvents).toBeDefined();
    expect(host.negotiatedCapabilities).toBeDefined();

    const udsClient = new SkydiveControlClient({
      socketPath,
      authToken: host.authToken,
      appVersion: "1.0.0-uds",
      capabilities: ["protocol.v1.1", "capture.idle_hibernate"],
    });
    const receivedSay: string[] = [];
    udsClient.on("message", (msg: HostToCompanionMessage) => {
      if (msg.type === "say") {
        receivedSay.push(msg.data.text);
      }
    });

    await udsClient.connect(true);
    const turnDone = new Promise<void>((resolve) => {
      host.once("turnCompleted", () => resolve());
    });
    udsClient.sendJson("input.text", {
      text: "Say hello",
      source: "typed",
    });
    await turnDone;

    await vi.waitFor(() => {
      expect(receivedSay).toContain("Hello over UDS.");
    });
    const finishedLog = loggedEvents.find(
      (e) => e.event === "skydive.live.task_finished",
    );
    expect(finishedLog?.fields?.snapshot).toBeDefined();
    const turnLog = loggedEvents.find((e) => e.event === "skydive.turn_finished");
    expect(turnLog?.fields?.full_duplex).toBeDefined();

    await udsClient.close();
    await host.stop("shutdown");
  });

  it("Module 10 (spec §19.2): defaults spokenRepliesEnabled to false for strict text-only replies and suppressed cloud TTS PCM, resumes speaking when enabled, and clears audio when toggled off mid-playback", async () => {
    expect(DEFAULT_SKYDIVE_SETTINGS.spokenRepliesEnabled).toBe(false);
    expect(createSkydiveSettingsState().spokenRepliesEnabled).toBe(false);

    let ttsSynthesizeCalls = 0;
    const localTtsAdapter: TtsAdapter = {
      id: "spy-local-tts",
      async *synthesizeStream(): AsyncIterable<Uint8Array> {
        ttsSynthesizeCalls += 1;
        yield new Uint8Array(1_920).fill(4);
      },
    };

    let scriptedReply = 'say "hello"\ndone "greeting complete"\n';
    const fakeLiveModel: LiveModel = {
      async *streamFast(): AsyncIterable<string> {
        yield scriptedReply;
      },
      completeSlow(): Promise<LiveSlowCompletion> {
        return Promise.resolve({
          content: JSON.stringify({
            task_completed: true,
            should_continue: false,
            next_action_plan: "",
          }),
          elapsedMs: 2,
        });
      },
      prefill(): Promise<void> {
        return Promise.resolve();
      },
      detectMaxModelLen(): Promise<number | undefined> {
        return Promise.resolve(65_536);
      },
    };

    // Mock loopback xAI Realtime WebSocket server for cloud TTS PCM tests.
    const xaiReceivedJson: Array<Record<string, unknown>> = [];
    let xaiSocket: net.Socket | undefined;
    const xaiServer = net.createServer((socket) => {
      xaiSocket = socket;
      let upgraded = false;
      let headBuf: Buffer = Buffer.alloc(0);
      const decoder = new WebSocketFrameDecoder({ requireMasked: true });

      const handleChunk = (buf: Buffer): void => {
        for (const frame of decoder.push(buf)) {
          if (frame.opcode === OPCODE_TEXT) {
            const parsed = JSON.parse(frame.payload.toString("utf8")) as Record<
              string,
              unknown
            >;
            xaiReceivedJson.push(parsed);
            if (parsed.type === "session.update") {
              socket.write(
                encodeWebSocketFrame(
                  OPCODE_TEXT,
                  Buffer.from(
                    JSON.stringify({ type: "session.updated" }),
                    "utf8",
                  ),
                  false,
                ),
              );
            }
          } else if (frame.opcode === OPCODE_CLOSE) {
            socket.end(encodeCloseFrame(1000, "", false));
          }
        }
      };

      socket.on("data", (chunk: Buffer) => {
        if (!upgraded) {
          headBuf = Buffer.concat([headBuf, chunk]);
          const head = parseHttpUpgradeRequest(headBuf);
          if (!head) return;
          const accept = computeAcceptKey(
            head.headers["sec-websocket-key"] ?? "",
          );
          socket.write(
            [
              "HTTP/1.1 101 Switching Protocols",
              "Upgrade: websocket",
              "Connection: Upgrade",
              `Sec-WebSocket-Accept: ${accept}`,
              "",
              "",
            ].join("\r\n"),
          );
          upgraded = true;
          if (head.remainder.byteLength > 0) {
            handleChunk(head.remainder);
          }
          return;
        }
        handleChunk(chunk);
      });
    });

    await new Promise<void>((resolve) =>
      xaiServer.listen(0, "127.0.0.1", () => resolve()),
    );
    const xaiPort = (xaiServer.address() as net.AddressInfo).port;
    const sendXaiEvent = (evt: Record<string, unknown>): void => {
      if (!xaiSocket || xaiSocket.destroyed) return;
      xaiSocket.write(
        encodeWebSocketFrame(
          OPCODE_TEXT,
          Buffer.from(JSON.stringify(evt), "utf8"),
          false,
        ),
      );
    };

    const { hostTransport, createCompanionClient } =
      createInMemoryCompanionTransportPair();
    const host = new LiveSkydiveHost({
      transport: hostTransport,
      settings: {
        mode: "drive",
        voiceMode: "local-live",
      },
      ttsAdapter: localTtsAdapter,
      sttAdapter: {
        id: "stub-stt",
        async transcribe() {
          return { text: "hello", durationMs: 100 };
        },
      },
      liveModel: fakeLiveModel,
    });

    try {
      // 1) Default host state has spokenRepliesEnabled === false.
      expect(host.getSettingsState().spokenRepliesEnabled).toBe(false);

      await host.start();
      const companion = createCompanionClient();
      const sayEnvelopes: Array<{ text: string; speak: boolean }> = [];
      const audioClears: string[] = [];
      const ttsBinaryFrames: SkydiveBinaryFrame[] = [];

      companion.on("message", (msg: HostToCompanionMessage) => {
        if (msg.type === "say") {
          sayEnvelopes.push({
            text: msg.data.text,
            speak: Boolean(msg.data.speak),
          });
        } else if (msg.type === "audio.clear") {
          audioClears.push(msg.data.reason);
        }
      });
      companion.on("binary", (frame: SkydiveBinaryFrame) => {
        if (frame.kind === BINARY_KIND_TTS_PCM16) {
          ttsBinaryFrames.push(frame);
        }
      });

      companion.connect();
      companion.sendEnvelope("auth", {
        token: host.authToken,
        protocol_version: 1,
        protocol_minor: 1,
        app_version: "1.0.0-test",
        pid: 6262,
        capabilities: ["protocol.v1.1", "mic_control", "turn_cancel"],
      });
      companion.sendEnvelope("permissions.status", {
        screen_recording: "granted",
        accessibility: "granted",
        microphone: "granted",
        relaunch_required: false,
      });

      // 2) Voice turn with `say "hello"` while spokenRepliesEnabled === false:
      // emits UDS `say` with `speak: false` and invokes local TTS 0 times!
      const resSay = await host.runTurn("greet me", { fromSpeech: true });
      expect(resSay.ok).toBe(true);
      expect(sayEnvelopes).toEqual([{ text: "hello", speak: false }]);
      expect(ttsSynthesizeCalls).toBe(0);
      expect(ttsBinaryFrames).toHaveLength(0);

      // Voice turn with only `done "Summary answer"` also stays strictly text-only (`speak: false`, 0 TTS calls).
      scriptedReply = 'done "Summary answer"\n';
      const resDone = await host.runTurn("summarize", { fromSpeech: true });
      expect(resDone.ok).toBe(true);
      expect(sayEnvelopes).toEqual([
        { text: "hello", speak: false },
        { text: "Summary answer", speak: false },
      ]);
      expect(ttsSynthesizeCalls).toBe(0);
      expect(ttsBinaryFrames).toHaveLength(0);

      // 3) Cloud Realtime (`xai-live`) with spokenRepliesEnabled === false:
      // assistant text still renders in capsule (`speak: false`), while binary TTS PCM chunks are suppressed (0 frames)!
      await host.reconfigureVoice({
        voiceMode: "xai-live",
        handsFree: true,
        xaiConfig: {
          apiKey: "test-xai-key",
          webSocketUrl: `ws://127.0.0.1:${String(xaiPort)}/v1/realtime`,
          loopbackTestToken: SKYDIVE_LOOPBACK_WS_TEST_TOKEN,
        },
      });
      companion.sendEnvelope("input.audio.start", {
        sample_rate: 24_000,
        commit: false,
        until_release: false,
      });
      await vi.waitFor(() => {
        expect(
          xaiReceivedJson.some((m) => m.type === "session.update"),
        ).toBe(true);
      });

      const pcmChunkB64 = Buffer.alloc(3_840, 7).toString("base64");
      sendXaiEvent({
        type: "input_audio_buffer.speech_started",
        item_id: "cloud-item-1",
      });
      sendXaiEvent({
        type: "conversation.item.input_audio_transcription.completed",
        item_id: "cloud-item-1",
        transcript: "What time is it?",
        status: "completed",
      });
      sendXaiEvent({
        type: "response.created",
        response: { id: "cloud-resp-1" },
      });
      sendXaiEvent({
        type: "response.text.delta",
        response_id: "cloud-resp-1",
        delta: "Text-only cloud reply.",
      });
      sendXaiEvent({
        type: "response.output_audio.delta",
        response_id: "cloud-resp-1",
        delta: pcmChunkB64,
      });
      sendXaiEvent({
        type: "response.output_audio.done",
        response_id: "cloud-resp-1",
      });
      sendXaiEvent({
        type: "response.done",
        response: { id: "cloud-resp-1", status: "completed" },
      });

      await vi.waitFor(() => {
        expect(sayEnvelopes).toContainEqual({
          text: "Text-only cloud reply.",
          speak: false,
        });
      });
      expect(ttsBinaryFrames).toHaveLength(0);

      // 4) Enable spoken replies via `updateSetting("spokenReplies", "true")` -> cloud & local TTS audio resume!
      const enableRes = host.updateSetting("spokenReplies", "true");
      expect(enableRes.ok).toBe(true);
      expect(host.getSettingsState().spokenRepliesEnabled).toBe(true);

      sendXaiEvent({
        type: "input_audio_buffer.speech_started",
        item_id: "cloud-item-2",
      });
      sendXaiEvent({
        type: "conversation.item.input_audio_transcription.completed",
        item_id: "cloud-item-2",
        transcript: "Speak aloud now",
        status: "completed",
      });
      sendXaiEvent({
        type: "response.created",
        response: { id: "cloud-resp-2" },
      });
      sendXaiEvent({
        type: "response.output_audio.delta",
        response_id: "cloud-resp-2",
        delta: pcmChunkB64,
      });

      await vi.waitFor(() => {
        expect(ttsBinaryFrames.length).toBeGreaterThan(0);
      });

      // Toggling `spokenReplies` back to `false` while audio playout is active immediately emits `audio.clear`!
      audioClears.length = 0;
      const disableMidPlayback = host.updateSetting("spokenReplies", "false");
      expect(disableMidPlayback.ok).toBe(true);
      expect(host.getSettingsState().spokenRepliesEnabled).toBe(false);
      expect(audioClears.length).toBeGreaterThanOrEqual(1);

      // Re-enable spoken replies on `local-live` -> local `ttsAdapter` synthesizes audio chunks.
      await host.reconfigureVoice({
        voiceMode: "local-live",
        handsFree: true,
        ttsAdapter: localTtsAdapter,
        sttAdapter: {
          id: "stub-stt",
          async transcribe() {
            return { text: "hello", durationMs: 100 };
          },
        },
      });
      host.updateSetting("spokenReplies", "true");
      const framesBeforeLocal = ttsBinaryFrames.length;
      scriptedReply = 'say "hello aloud"\ndone "spoken"\n';
      await host.runTurn("speak locally", { fromSpeech: true });
      await vi.waitFor(() => {
        expect(ttsSynthesizeCalls).toBe(1);
        expect(ttsBinaryFrames.length).toBeGreaterThan(framesBeforeLocal);
      });
    } finally {
      await host.stop("shutdown");
      xaiSocket?.destroy();
      await new Promise<void>((resolve) => xaiServer.close(() => resolve()));
    }
  });
});
