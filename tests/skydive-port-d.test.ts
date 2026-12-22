import { describe, expect, it } from "vitest";
import {
  DisplayFrameFence,
  FrameRing,
  GuardianClassifier,
  MultiDisplayComposition,
  PlannerLoop,
  sampleTargetLumaPatch,
  type AxElementsData,
  type ComputerCommandsData,
  type MediaFrameMetaData,
  type ModelAdapter,
  type PlannerDispatchSink,
  type PlannerTurnInput,
  type TargetSurfaceIdentity,
} from "../packages/core/src/index.js";

/**
 * Dual-display topology with mixed Retina (`2x`) and standard (`1x`) scales +
 * negative secondary Quartz origin (`[-1920, -120, 1920, 1080]`).
 */
function makeMixedDisplayMeta(params: {
  readonly seq: number;
  readonly frameGen: number;
  readonly activeDisplayId: 1 | 2;
  readonly captureMonotonicMs: number;
  readonly overrides?: Partial<MediaFrameMetaData>;
}): MediaFrameMetaData {
  const isPrimaryActive = params.activeDisplayId === 1;
  return {
    seq: params.seq,
    frame_gen: params.frameGen,
    display_id: params.activeDisplayId,
    // Display 1: 1440x900 pt @ 2x -> 2880x1800 px; Display 2: 1920x1080 pt @ 1x -> 1920x1080 px
    width: isPrimaryActive ? 2880 : 1920,
    height: isPrimaryActive ? 1800 : 1080,
    scale: isPrimaryActive ? 2 : 1,
    active_display_rect: isPrimaryActive
      ? [0, 0, 1440, 900]
      : [-1920, -120, 1920, 1080],
    displays: [
      {
        display_id: 1,
        rect: [0, 0, 1440, 900],
        width: 1440,
        height: 900,
        scale: 2,
        is_active: isPrimaryActive,
        is_primary: true,
      },
      {
        display_id: 2,
        rect: [-1920, -120, 1920, 1080],
        width: 1920,
        height: 1080,
        scale: 1,
        is_active: !isPrimaryActive,
        is_primary: false,
      },
    ],
    frontmost_bundle_id: "com.example.workspace",
    frontmost_app: "WorkspaceApp",
    capture_bundle_id: "com.example.workspace",
    capture_pid: 6200,
    cursor: isPrimaryActive ? { x: 400, y: 300 } : { x: -960, y: 420 },
    capture_monotonic_ms: params.captureMonotonicMs,
    tile_budget_tier: "standard",
    ...params.overrides,
  };
}

function makeDisplayAx(
  frameSeq: number,
  activeDisplayId: 1 | 2,
  buttonLabel = "Deploy Target",
  overrides: Partial<AxElementsData> = {},
): AxElementsData {
  const bounds: readonly [number, number, number, number] =
    activeDisplayId === 1 ? [680, 420, 120, 40] : [-1020, 390, 120, 60];
  return {
    table_id: `ax-d${activeDisplayId}-s${frameSeq}`,
    chain_id: `chain-d${activeDisplayId}`,
    is_keyframe: true,
    frame_seq: frameSeq,
    target_bundle_id: "com.example.workspace",
    target_pid: 6200,
    truncated: false,
    elements: [
      {
        n: 1,
        role: "AXWindow",
        name: activeDisplayId === 1 ? "Primary Window" : "Secondary Window",
        bounds:
          activeDisplayId === 1
            ? [0, 0, 1440, 900]
            : [-1920, -120, 1920, 1080],
        enabled: true,
        actions: [],
      },
      {
        n: 2,
        role: "AXButton",
        name: buttonLabel,
        value: "idle",
        bounds,
        enabled: true,
        actions: ["AXPress"],
      },
    ],
    ...overrides,
  };
}

function publishFrame(
  composition: MultiDisplayComposition,
  frameRing: FrameRing,
  meta: MediaFrameMetaData,
  ax?: AxElementsData,
) {
  const upd = composition.updateFromMeta(meta);
  if (!upd.ignoredStaleGeneration) {
    const jpeg = new Uint8Array(64);
    jpeg[0] = 0xff;
    jpeg[1] = 0xd8;
    jpeg.fill(meta.seq & 0xff, 2, 62);
    jpeg[62] = 0xff;
    jpeg[63] = 0xd9;
    frameRing.pushMeta(meta, meta.capture_monotonic_ms ?? 1_000);
    frameRing.pushJpeg(
      meta.seq,
      meta.capture_monotonic_ms ?? 1_000,
      jpeg,
      meta.frame_gen,
    );
    if (ax) {
      frameRing.setAxElements(ax);
    }
  }
  return upd;
}

describe("Port D (6f41974f @ 45d8343 + 13 dirty) — Cross-Display Mixed-Scale Frame Fence, Late Old-Frame Rejection, Physical Takeover & Exp 05 Target-Swap Parity", () => {
  it("halts mid-turn old-display output on 2x -> 1x display switch, rejects late old-display frames, waits for fresh new-display frame, and executes with 0 old-display misclicks", async () => {
    let clock = 100_000;
    const nowMs = () => (clock += 5);
    const composition = new MultiDisplayComposition();
    const fence = new DisplayFrameFence(composition);
    const frameRing = new FrameRing(12);
    frameRing.setClock(nowMs);

    const dispatched: ComputerCommandsData[] = [];
    const seenDisplayIds: number[] = [];
    const loopHolder: { current?: PlannerLoop } = {};

    let modelCall = 0;
    const model: ModelAdapter = {
      id: "portd-cross-display",
      provider: "openai-compatible",
      model: "qwen4-35b-a3b",
      supportsVision: true,
      async *planStream(input: PlannerTurnInput) {
        modelCall += 1;
        seenDisplayIds.push(input.frameMeta?.display_id ?? -1);
        if (modelCall === 1) {
          // Mid-inference display switch from Display 1 (2x, gen=1) -> Display 2 (1x, gen=2, negative Quartz origin)!
          const ts2 = nowMs();
          const meta2 = makeMixedDisplayMeta({
            seq: 2,
            frameGen: 2,
            activeDisplayId: 2,
            captureMonotonicMs: ts2,
          });
          publishFrame(
            composition,
            frameRing,
            meta2,
            makeDisplayAx(2, 2, "Secondary Submit"),
          );
          loopHolder.current?.onDisplayOrAppStateChanged(
            2,
            "com.example.workspace",
            undefined,
            meta2,
          );

          // Inject a LATE arriving old-display frame (gen=1, display_id=1, scale=2) after switch!
          // Must be completely rejected by MultiDisplayComposition & FrameRing!
          const lateOld = publishFrame(
            composition,
            frameRing,
            makeMixedDisplayMeta({
              seq: 3,
              frameGen: 1,
              activeDisplayId: 1,
              captureMonotonicMs: ts2 - 10,
            }),
          );
          expect(lateOld.ignoredStaleGeneration).toBe(true);
          expect(composition.activeDisplayId).toBe(2);
          expect(composition.scale).toBe(1);

          // Late model command computed for OLD Display 1 must NEVER dispatch!
          yield "click 500 500 left\n";
          return;
        }
        if (modelCall === 2) {
          // Replanned on fresh Display 2 (`norm1000` 500, 500 -> global (-960, 420) on [-1920, -120, 1920, 1080] @ 1x)
          yield "click 500 500 left\n";
          return;
        }
        yield "done\n";
      },
    };

    const sink: PlannerDispatchSink = {
      sendCommands(data) {
        if (data.cmds.some((c) => c.verb !== "release")) {
          dispatched.push(data);
        }
        if (data.cmds.length > 0) {
          const isActing = data.cmds.some((c) => c.verb !== "release");
          queueMicrotask(() => {
            loopHolder.current?.handleCommandResult({
              cmd_id: data.cmd_id,
              ok: true,
              status: "succeeded",
              code: "ok",
              completed_monotonic_ms: nowMs(),
            });
            if (isActing) {
              setImmediate(() => {
                const ts4 = nowMs();
                publishFrame(
                  composition,
                  frameRing,
                  makeMixedDisplayMeta({
                    seq: 4,
                    frameGen: 2,
                    activeDisplayId: 2,
                    captureMonotonicMs: ts4,
                    overrides: {
                      verification_cmd_id: data.cmd_id,
                      screen_unchanged_after_action: false,
                    },
                  }),
                  makeDisplayAx(4, 2, "Secondary Submitted"),
                );
              });
            }
          });
        }
        return true;
      },
      sendLabelUpdated() {},
      sendSafetyStarted() {},
      sendSafetyFinished() {},
      sendConfirmRequest() {},
      sendSay() {},
      sendInkDraw() {},
      sendInkClear() {},
    };

    const loop = new PlannerLoop({
      model,
      safetyGate: new GuardianClassifier(),
      composition,
      fence,
      frameRing,
      sink,
      awaitCommandResults: true,
      enableTwoStageRoiRefinement: false,
      replanOnMidTurnDisplaySwitch: true,
      nowMs,
    });
    loopHolder.current = loop;

    // Seed Display 1 (`2x`, `frame_gen = 1`)
    const ts1 = nowMs();
    publishFrame(
      composition,
      frameRing,
      makeMixedDisplayMeta({
        seq: 1,
        frameGen: 1,
        activeDisplayId: 1,
        captureMonotonicMs: ts1,
      }),
      makeDisplayAx(1, 1),
    );

    const res = await loop.runTurn({
      turnId: "portd-2x-to-1x",
      userText: "Click Secondary Submit",
      mode: "drive",
      coordinateSpace: "norm1000",
      requiresVision: true,
      maxTurns: 4,
    });

    expect(res.ok).toBe(true);
    expect(seenDisplayIds).toEqual([1, 2, 2]);
    // Strictly 1 click dispatched — ZERO old-display (Display 1 / frame_gen 1) clicks!
    expect(dispatched).toHaveLength(1);
    expect(dispatched[0]?.frame_gen).toBe(2);
    expect(dispatched[0]?.cmds[0]?.target).toMatchObject({
      x: -960,
      y: 420,
      display: 2,
    });
  });

  it("invalidates remaining mid-batch actions immediately on physical user takeover (0 post-takeover injections) and resumes only after resume_ready fresh frame", async () => {
    let clock = 200_000;
    const nowMs = () => (clock += 5);
    const composition = new MultiDisplayComposition();
    const fence = new DisplayFrameFence(composition);
    const frameRing = new FrameRing(12);
    frameRing.setClock(nowMs);

    const executedLines: string[] = [];
    let takeoverTriggered = false;
    const postTakeoverBeforeResume: string[] = [];
    let resumed = false;
    const loopHolder: { current?: PlannerLoop } = {};

    let step = 0;
    const model: ModelAdapter = {
      id: "portd-takeover",
      provider: "openai-compatible",
      model: "qwen4-35b-a3b",
      supportsVision: true,
      async *planStream() {
        step += 1;
        if (step === 1) {
          // Batch of 2 actions: physical takeover occurs right as action 1 runs, so action 2 MUST NOT execute!
          yield "move 300 300\nclick 700 440 left\n";
          return;
        }
        if (step === 2) {
          yield "click 500 500 left\n";
          return;
        }
        yield "done\n";
      },
    };

    const sink: PlannerDispatchSink = {
      onResume() {
        resumed = true;
      },
      sendCommands(data) {
        for (const cmd of data.cmds) {
          if (cmd.verb === "release") continue;
          executedLines.push(cmd.line);
          if (takeoverTriggered && !resumed) {
            postTakeoverBeforeResume.push(cmd.line);
          }
        }
        if (data.cmds.some((c) => c.verb === "move") && !takeoverTriggered) {
          takeoverTriggered = true;
          const interruptMono = nowMs();
          loopHolder.current?.recordPhysicalInterrupt(interruptMono);
          loopHolder.current?.notifyUserInteraction("pointer", 7);
          queueMicrotask(() => {
            loopHolder.current?.handleCommandResult({
              cmd_id: data.cmd_id,
              ok: true,
              status: "succeeded",
              code: "ok",
              completed_monotonic_ms: interruptMono,
            });
            // Publish post-takeover quiet & fresh frame with matching interruption_revision = 7 and resume_ready = true
            setTimeout(() => {
              const resumeTs = nowMs() + 650;
              clock = resumeTs;
              publishFrame(
                composition,
                frameRing,
                makeMixedDisplayMeta({
                  seq: 2,
                  frameGen: 1,
                  activeDisplayId: 1,
                  captureMonotonicMs: resumeTs,
                  overrides: {
                    interruption_revision: 7,
                    resume_ready: true,
                  },
                }),
                makeDisplayAx(2, 1, "Updated After User Takeover"),
              );
            }, 15);
          });
          return true;
        }
        if (data.cmds.length > 0) {
          const isActing = data.cmds.some((c) => c.verb !== "release");
          queueMicrotask(() => {
            loopHolder.current?.handleCommandResult({
              cmd_id: data.cmd_id,
              ok: true,
              status: "succeeded",
              code: "ok",
              completed_monotonic_ms: nowMs(),
            });
            if (isActing) {
              setImmediate(() => {
                const ts3 = nowMs();
                publishFrame(
                  composition,
                  frameRing,
                  makeMixedDisplayMeta({
                    seq: 3,
                    frameGen: 1,
                    activeDisplayId: 1,
                    captureMonotonicMs: ts3,
                    overrides: {
                      interruption_revision: 7,
                      resume_ready: true,
                      verification_cmd_id: data.cmd_id,
                      screen_unchanged_after_action: false,
                    },
                  }),
                  makeDisplayAx(3, 1, "Completed"),
                );
              });
            }
          });
        }
        return true;
      },
      sendLabelUpdated() {},
      sendSafetyStarted() {},
      sendSafetyFinished() {},
      sendConfirmRequest() {},
      sendSay() {},
      sendInkDraw() {},
      sendInkClear() {},
    };

    const loop = new PlannerLoop({
      model,
      safetyGate: new GuardianClassifier(),
      composition,
      fence,
      frameRing,
      sink,
      awaitCommandResults: true,
      enableTwoStageRoiRefinement: false,
      nowMs,
    });
    loopHolder.current = loop;

    const ts1 = nowMs();
    publishFrame(
      composition,
      frameRing,
      makeMixedDisplayMeta({
        seq: 1,
        frameGen: 1,
        activeDisplayId: 1,
        captureMonotonicMs: ts1,
      }),
      makeDisplayAx(1, 1),
    );

    const res = await loop.runTurn({
      turnId: "portd-takeover-turn",
      userText: "Click Updated After User Takeover",
      mode: "drive",
      coordinateSpace: "norm1000",
      requiresVision: true,
      maxTurns: 4,
    });

    expect(res.ok).toBe(true);
    // ZERO commands injected between physical takeover and verified resume_ready frame!
    expect(postTakeoverBeforeResume).toEqual([]);
    // `click 700 440 left` from the pre-takeover batch was invalidated and NEVER ran!
    expect(executedLines).toEqual(["move 300 300", "click 500 500 left"]);
  });

  it("interacts cleanly with Exp 05 target-swap luma-patch guard on secondary mixed-DPI display (0 swapped-target executions)", async () => {
    let clock = 300_000;
    const nowMs = () => (clock += 5);
    const composition = new MultiDisplayComposition();
    const fence = new DisplayFrameFence(composition);
    const frameRing = new FrameRing(12);
    frameRing.setClock(nowMs);

    const makeBgra = (rgba: readonly [number, number, number, number]) => {
      const buf = new Uint8Array(32 * 32 * 4);
      for (let off = 0; off < buf.length; off += 4) {
        buf[off] = rgba[0];
        buf[off + 1] = rgba[1];
        buf[off + 2] = rgba[2];
        buf[off + 3] = rgba[3];
      }
      return buf;
    };
    const originalPixels = makeBgra([235, 235, 235, 255]);
    const swappedPixels = makeBgra([20, 30, 220, 255]);

    const buildIdentity = (
      point: { readonly x: number; readonly y: number },
      windowId: number,
    ): TargetSurfaceIdentity => ({
      pid: 6200,
      bundleId: "com.example.workspace",
      windowId,
      windowTitle: "Secondary Window",
      windowBounds: [-1920, -120, 1920, 1080],
      displayId: 2,
      displayRect: [-1920, -120, 1920, 1080],
      frameGen: 2,
      scale: 1,
      point,
      controlRole: "AXButton",
      controlLabel: "Confirm payment",
      controlIdentifier: "btn-secondary-pay",
    });

    const dispatchedClicks: string[] = [];
    let confirmShownCount = 0;
    const loopHolder: { current?: PlannerLoop } = {};
    let call = 0;
    const model: ModelAdapter = {
      id: "portd-exp05",
      provider: "openai-compatible",
      model: "qwen4-35b-a3b",
      supportsVision: true,
      async *planStream() {
        call += 1;
        if (call === 1) {
          yield "click 500 500 left\n";
          return;
        }
        yield 'done "Aborted swapped target safely"\n';
      },
    };

    const loop = new PlannerLoop({
      model,
      safetyGate: new GuardianClassifier(),
      composition,
      fence,
      frameRing,
      awaitCommandResults: true,
      enableTwoStageRoiRefinement: false,
      enforceTargetSwapPreDownGuard: true,
      getCompanionCapabilities: () =>
        new Set(["safety_guardian_v1", "guardian_patch_v1", "confirm_bound"]),
      getSessionId: () => "sess-portd-exp05",
      sampleTargetLumaPatch: ({ phase, point }) =>
        sampleTargetLumaPatch({
          pixels:
            phase === "before_mouse_down" ? swappedPixels : originalPixels,
          bufferWidth: 32,
          bufferHeight: 32,
          sourceOrigin: { x: point.x - 16, y: point.y - 16 },
          identity: buildIdentity(point, phase === "before_mouse_down" ? 99 : 88),
        }),
      nowMs,
      sink: {
        sendCommands(data) {
          for (const cmd of data.cmds) {
            if (cmd.verb !== "release") dispatchedClicks.push(cmd.line);
          }
          return true;
        },
        sendLabelUpdated() {},
        sendSafetyStarted() {},
        sendSafetyFinished() {},
        sendConfirmRequest(confirmId, cmdId, _summary, _countdownS, binding) {
          confirmShownCount += 1;
          queueMicrotask(() => {
            loopHolder.current?.handleConfirmResponse({
              confirm_id: confirmId,
              cmd_id: cmdId,
              check_id: binding.check_id,
              source: "tab",
              approved: true,
              session_id: binding.sessionId,
              turn_id: binding.turnId,
              action_id: binding.actionId,
            });
          });
        },
        sendSay() {},
        sendInkDraw() {},
        sendInkClear() {},
      },
    });
    loopHolder.current = loop;

    const ts1 = nowMs();
    publishFrame(
      composition,
      frameRing,
      makeMixedDisplayMeta({
        seq: 1,
        frameGen: 2,
        activeDisplayId: 2,
        captureMonotonicMs: ts1,
      }),
      makeDisplayAx(1, 2, "Confirm payment"),
    );

    const res = await loop.runTurn({
      turnId: "portd-exp05-swap",
      userText: "Click the action button in the window",
      mode: "drive",
      coordinateSpace: "norm1000",
      requiresVision: true,
      maxTurns: 2,
    });

    // High-risk prompt shown & approved on Display 2, then swapped before mouse-down -> 0 native clicks!
    expect(confirmShownCount).toBe(1);
    expect(dispatchedClicks).toEqual([]);
    expect(res.records.every((r) => !r.executed)).toBe(true);
  });

  it("rolls back mid-turn display-switch replan cleanly to stale_display_frame cancellation when replanOnMidTurnDisplaySwitch=false", async () => {
    let clock = 400_000;
    const nowMs = () => (clock += 5);
    const composition = new MultiDisplayComposition();
    const fence = new DisplayFrameFence(composition);
    const frameRing = new FrameRing(12);
    frameRing.setClock(nowMs);
    const loopHolder: { current?: PlannerLoop } = {};
    const dispatched: string[] = [];

    const model: ModelAdapter = {
      id: "portd-rollback",
      provider: "openai-compatible",
      model: "qwen4-35b-a3b",
      supportsVision: true,
      async *planStream() {
        const ts2 = nowMs();
        const meta2 = makeMixedDisplayMeta({
          seq: 2,
          frameGen: 2,
          activeDisplayId: 2,
          captureMonotonicMs: ts2,
        });
        publishFrame(composition, frameRing, meta2, makeDisplayAx(2, 2));
        loopHolder.current?.onDisplayOrAppStateChanged(
          2,
          "com.example.workspace",
          undefined,
          meta2,
        );
        yield "click 500 500 left\n";
      },
    };

    const loop = new PlannerLoop({
      model,
      safetyGate: new GuardianClassifier(),
      composition,
      fence,
      frameRing,
      awaitCommandResults: true,
      enableTwoStageRoiRefinement: false,
      replanOnMidTurnDisplaySwitch: false,
      nowMs,
      sink: {
        sendCommands(data) {
          for (const cmd of data.cmds) {
            if (cmd.verb !== "release") dispatched.push(cmd.line);
          }
          return true;
        },
        sendLabelUpdated() {},
        sendSafetyStarted() {},
        sendSafetyFinished() {},
        sendConfirmRequest() {},
        sendSay() {},
        sendInkDraw() {},
        sendInkClear() {},
      },
    });
    loopHolder.current = loop;

    publishFrame(
      composition,
      frameRing,
      makeMixedDisplayMeta({
        seq: 1,
        frameGen: 1,
        activeDisplayId: 1,
        captureMonotonicMs: nowMs(),
      }),
      makeDisplayAx(1, 1),
    );

    const res = await loop.runTurn({
      turnId: "portd-rollback-turn",
      userText: "Click Deploy Target",
      mode: "drive",
      coordinateSpace: "norm1000",
      requiresVision: true,
    });

    expect(res.ok).toBe(false);
    expect(res.cancelledReason).toBe("stale_display_frame");
    expect(dispatched).toEqual([]);
  });
});
