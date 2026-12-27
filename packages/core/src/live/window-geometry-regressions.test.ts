import { describe, expect, it } from "vitest";
import { DesktopActuatorLeaseManager } from "../protocol/contracts.js";
import type {
  ComputerCommandsData,
  MediaFrameMetaData,
} from "../protocol/types.js";
import { CompanionExecutor } from "./companion-executor.js";
import { parseLiveCommand } from "./grammar.js";
import { buildLiveSystemPrompt, resolutionNote } from "./prompts.js";
import { LiveTriggerRouter, type LiveTriggerTarget } from "./triggers.js";
import type { LiveFrame, LiveTaskCompletedEvent } from "./types.js";

function makeFrame(
  seq: number,
  ts: number,
  overrides: Partial<LiveFrame> = {},
): LiveFrame {
  return {
    seq,
    ts,
    jpeg: new Uint8Array([0xff, 0xd8, 0xff, 0xd9]),
    width: 1084,
    height: 704,
    companionSeq: seq,
    frameGen: 1,
    activeDisplayId: 1,
    activeDisplayRect: [0, 0, 1470, 956],
    ...overrides,
  };
}

function makeFrameMeta(
  seq: number,
  ts: number,
  overrides: Partial<MediaFrameMetaData> = {},
): MediaFrameMetaData {
  return {
    seq,
    frame_gen: 1,
    display_id: 1,
    active_display_rect: [0, 0, 1470, 956],
    displays: [
      {
        display_id: 1,
        rect: [0, 0, 1470, 956],
        scale: 2,
        is_active: true,
      },
      {
        display_id: 2,
        rect: [1470, -484, 2560, 1440],
        scale: 1,
        is_active: false,
      },
    ],
    width: 1084,
    height: 704,
    scale: 2,
    cursor: { x: 100, y: 100 },
    capture_monotonic_ms: ts,
    capture_ntp_ms: ts,
    frontmost_bundle_id: "com.google.Chrome",
    frontmost_app: "Google Chrome",
    ...overrides,
  };
}

describe("WHI-1993: native window geometry, active display bounds, and display-switch watch suppression", () => {
  it("parses window snap, scale, shrink, nudge, and rect DSL commands cleanly", () => {
    const snapRight = parseLiveCommand('window snap right "Google Chrome"');
    expect(snapRight).toMatchObject({
      verb: "window",
      kind: "gui",
      args: { op: "snap", position: "right", app: "Google Chrome" },
    });

    const bareLeftHalf = parseLiveCommand('window left_half "Google Chrome"');
    expect(bareLeftHalf).toMatchObject({
      verb: "window",
      kind: "gui",
      args: { op: "snap", position: "left_half", app: "Google Chrome" },
    });

    const scaleHalf = parseLiveCommand('window scale 0.5 "Google Chrome"');
    expect(scaleHalf).toMatchObject({
      verb: "window",
      kind: "gui",
      args: { op: "scale", sx: 0.5, sy: 0.5, app: "Google Chrome" },
    });

    const shrink = parseLiveCommand("window shrink");
    expect(shrink).toMatchObject({
      verb: "window",
      kind: "gui",
      args: { op: "scale", sx: 0.5, sy: 0.5 },
    });

    const nudge = parseLiveCommand('window nudge right 15% "Calculator"');
    expect(nudge).toMatchObject({
      verb: "window",
      kind: "gui",
      args: { op: "nudge", direction: "right", percent: 15, app: "Calculator" },
    });

    const rect = parseLiveCommand("window rect 100 100 500 600");
    expect(rect).toMatchObject({
      verb: "window",
      kind: "gui",
      args: { op: "rect", x: 100, y: 100, width: 500, height: 600 },
    });
  });

  it("dispatches window commands to companion with normalized app names and blocks protected apps", async () => {
    const clockMs = 10_000;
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
      getSessionId: () => "sess-window",
      leaseManager,
      targetOs: "macos",
      getCoordinateSpace: () => "norm1000",
      clock: () => clockMs,
    });
    executorRef.current = executor;
    executor.onFrameMeta(makeFrameMeta(1, clockMs));
    const frame = makeFrame(1, clockMs);

    executor.beginTask();
    const resScale = await executor.execute(
      parseLiveCommand('window scale 0.5 "浏览器"')!,
      frame,
      new AbortController().signal,
    );
    expect(resScale.ok).toBe(true);
    expect(dispatched[0]?.cmds[0]).toMatchObject({
      verb: "window",
      args: ["scale", 0.5, 0.5, "Google Chrome"],
    });
    expect(dispatched[0]?.input_capture_pid).toBeUndefined();

    const resSnap = await executor.execute(
      parseLiveCommand('window snap right "计算器"')!,
      frame,
      new AbortController().signal,
    );
    expect(resSnap.ok).toBe(true);
    expect(dispatched[1]?.cmds[0]).toMatchObject({
      verb: "window",
      args: ["snap", "right", "Calculator"],
    });

    // `window rect` in norm1000 projects into active display global logical points (`1470x956`).
    const resRect = await executor.execute(
      parseLiveCommand("window rect 100 100 500 500")!,
      frame,
      new AbortController().signal,
    );
    expect(resRect.ok).toBe(true);
    expect(dispatched[2]?.cmds[0]).toMatchObject({
      verb: "window",
      args: ["rect", 147, 95.6, 735, 478],
    });

    // Protected system apps MUST still be hard-blocked!
    const resProtected = await executor.execute(
      parseLiveCommand('window snap right "System Settings"')!,
      frame,
      new AbortController().signal,
    );
    expect(resProtected.ok).toBe(false);
    expect(resProtected.error).toBe("protected_app");
    expect(dispatched).toHaveLength(3);

    await executor.endTask();
    executor.dispose();
  });

  it("includes active display logical bounds in pixel-mode resolutionNote, omits them in norm1000 to prevent Y-drift, and documents native window command in prompts", () => {
    const normNote = resolutionNote(
      {
        seq: 12,
        width: 1084,
        height: 704,
        activeDisplayId: 1,
        activeDisplayRect: [0, 0, 1470, 956],
      },
      "norm1000",
    );
    expect(normNote).not.toContain("1470×956");

    const pixelNote = resolutionNote(
      {
        seq: 12,
        width: 1084,
        height: 704,
        activeDisplayId: 1,
        activeDisplayRect: [0, 0, 1470, 956],
      },
      "pixels",
    );
    expect(pixelNote).toContain("1470×956");

    const macPrompt = buildLiveSystemPrompt({
      os: "macos",
      coordinateSpace: "norm1000",
    });
    expect(macPrompt).toContain("window snap");
    expect(macPrompt).toContain("window scale");
    expect(macPrompt).not.toContain("adjust window geometry via `osascript`");
  });

  it("suppresses spurious idle screen-change watches when activeDisplayId or frameGen switches", () => {
    let watchCount = 0;
    const target: LiveTriggerTarget = {
      state: "idle",
      lastActionFinishedAt: 0,
      async submitTask(): Promise<LiveTaskCompletedEvent> {
        throw new Error("unexpected");
      },
      async submitPartial(): Promise<LiveTaskCompletedEvent> {
        throw new Error("unexpected");
      },
      async submitScreenWatch(): Promise<LiveTaskCompletedEvent> {
        watchCount += 1;
        return {
          type: "task.completed",
          taskId: "watch-1",
          kind: "watch",
          status: "noop",
          steps: 1,
          totalMs: 10,
          cacheHitRatio: 1,
        };
      },
      pushLive() {},
    };

    const nowMs = 50_000;
    const router = new LiveTriggerRouter({
      loop: target,
      clock: () => nowMs,
    });

    const prevFrame = makeFrame(1, nowMs - 500, {
      frameGen: 1,
      activeDisplayId: 1,
      width: 1084,
      height: 704,
    });
    const switchedFrame = makeFrame(2, nowMs, {
      frameGen: 2,
      activeDisplayId: 2,
      width: 1152,
      height: 648,
      activeDisplayRect: [1470, -484, 2560, 1440],
    });

    const outcome = router.onIngestedFrame({
      frame: switchedFrame,
      deduplicated: false,
      diffRatio: 0.9625,
      prevFrame,
    });
    expect(outcome.action).toBe("skipped_threshold");
    expect(watchCount).toBe(0);
  });
});
