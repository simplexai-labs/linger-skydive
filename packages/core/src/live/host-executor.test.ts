import net from "node:net";
import * as jpegCodec from "./jpeg-codec.js";
import { describe, expect, it, vi } from "vitest";
import { DesktopActuatorLeaseManager } from "../protocol/contracts.js";
import {
  BINARY_KIND_JPEG,
  BINARY_KIND_ROI_JPEG,
  BINARY_KIND_TTS_PCM16,
  type AxElementsData,
  type ComputerCommandsData,
  type ConfirmRequestData,
  type HostToCompanionMessage,
  type InkDrawData,
  type MediaFrameMetaData,
  type SkydiveBinaryFrame,
} from "../protocol/types.js";
import { SafetyGate } from "../safety/safety-gate.js";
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
import {
  buildVoiceTurnSummaryPayload,
  prepareVoiceTurnResponse,
  SKYDIVE_LOOPBACK_WS_TEST_TOKEN,
} from "../voice/realtime-provider.js";
import type { TtsAdapter } from "../voice/tts-adapter.js";
import { CompanionExecutor } from "./companion-executor.js";
import {
  downscaleJpegWithDimensions,
  drawPointerCrosshair,
  LiveFrameStore,
} from "./frames.js";
import { LIVE_PARAMS } from "./params.js";
import {
  isLiveSpeculativeSafe,
  LIVE_HELD_INPUT_VERBS,
  liveHeldInputDelta,
  parseLiveCommand,
} from "./grammar.js";
import { LiveSkydiveHost, SkydiveHost } from "./host.js";
import { LiveMetrics } from "./metrics.js";
import { buildLiveSystemPrompt, resolutionNote } from "./prompts.js";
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
      const stripe = (x + y + stripeSeed * 17) % 31 === 0 ? 45 : 0;
      rgba[offset] = Math.min(255, Math.max(0, r + stripe));
      rgba[offset + 1] = Math.min(255, Math.max(0, g - stripe));
      rgba[offset + 2] = Math.min(255, Math.max(0, b + stripe));
      rgba[offset + 3] = 255;
    }
  }
  const encoded = jpegCodec.encode({ width, height, data: rgba }, 70);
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
            if (
              attemptForSecondClick === 1 &&
              attemptForThirdClick === 0 &&
              sentCommands().length === 3
            ) {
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

  function controlHarness(
    targetOs: "macos" | "windows",
    space: "pixels" | "norm1000",
    meta: MediaFrameMetaData,
    options: {
      rejectElement?: boolean;
      imageSuperseded?: boolean;
      safetyGate?: SafetyGate;
      beforeApproval?: () => void;
      beforeInput?: () => void;
    } = {},
  ) {
    const sent: ComputerCommandsData[] = [];
    const requests: ConfirmRequestData[] = [];
    const warn = vi.fn();
    const executor = new CompanionExecutor({
      logger: { info: vi.fn(), warn, error: vi.fn() },
      supportsCompanionConfirm: () => options.beforeApproval !== undefined,
      onBeforePhysicalInput: options.beforeInput,
      transport: {
        isClientConnected: true,
        sendJson(type, data) {
          if (type === "confirm.request") {
            const request = data as unknown as ConfirmRequestData;
            requests.push(request);
            queueMicrotask(() => {
              options.beforeApproval?.();
              executor.onConfirmResponse({
                ...request,
                approved: true,
                source: "tab",
              });
            });
          }
          if (type === "computer.commands") {
            const batch = data as unknown as ComputerCommandsData;
            sent.push(batch);
            if (options.imageSuperseded) {
              queueMicrotask(() => {
                executor.onFrameMeta(makeFrameMeta(batch.frame_seq + 1));
                executor.onCommandResult({
                  cmd_id: batch.cmd_id,
                  ok: false,
                  status: "skipped",
                  code: "stale_context",
                  error: "stale_context",
                  observed: {
                    skipped_before_down: "image_superseded",
                    pixel_check: "changed",
                    via: "sensitive detail",
                  },
                });
              });
              return true;
            }
            const stale = options.rejectElement && !!batch.cmds[0]?.element;
            queueMicrotask(() =>
              executor.onCommandResult({
                cmd_id: batch.cmd_id,
                ok: !stale,
                status: stale ? "error" : "succeeded",
                ...(stale
                  ? { error: "unknown_element_ref" }
                  : { code: "ok" as const }),
              }),
            );
          }
          return true;
        },
      },
      getMode: () => "drive",
      safetyGate: options.safetyGate,
      targetOs,
      getCoordinateSpace: () => space,
    });
    const frame = makeLiveFrame(1, 1, meta.width, meta.height);
    executor.onFrameMeta(meta);
    const run = (line: string, elements: AxElementsData["elements"]) => {
      executor.onAxElements({
        table_id: targetOs === "windows" ? "ax-1" : "controls",
        frame_seq: 1,
        target_pid: 4242,
        target_bundle_id: "com.apple.calculator",
        truncated: false,
        elements,
      });
      return executor.execute(
        parseLiveCommand(line)!,
        frame,
        new AbortController().signal,
      );
    };
    const send = async (line: string, elements: AxElementsData["elements"]) => {
      const res = await run(line, elements);
      expect(res.ok).toBe(true);
      return { cmd: sent.at(-1)!.cmds[0]!, landing: res.landing };
    };
    return { executor, frame, send, run, sent, requests, warn };
  }

  it("keeps a Mac coordinate click on the planning frame when the background updates", async () => {
    const { executor, frame, sent } = controlHarness(
      "macos",
      "norm1000",
      makeFrameMeta(1),
    );
    executor.freezeActionBasis(frame);
    executor.onFrameMeta(makeFrameMeta(6));
    executor.onFrameMeta(makeFrameMeta(7));
    await executor.execute(
      parseLiveCommand("click 497 789")!,
      frame,
      new AbortController().signal,
    );
    expect(sent).toMatchObject([
      { frame_seq: 1, input_capture_monotonic_ms: frame.captureMonotonicMs },
    ]);
  });

  it("does not replay rejected coordinates against a newer image", async () => {
    const { executor, frame, sent, warn } = controlHarness(
      "macos",
      "norm1000",
      makeFrameMeta(1),
      { imageSuperseded: true },
    );
    executor.freezeActionBasis(frame);
    const result = await executor.execute(
      parseLiveCommand("click 497 789")!,
      frame,
      new AbortController().signal,
    );
    expect(result).toMatchObject({ ok: false, error: "stale_context" });
    expect(sent).toHaveLength(1);
    expect(warn).toHaveBeenCalledWith("skydive.live.click_rejected", {
      plannedSeq: 1,
      sentSeq: 1,
      latestSeq: 2,
      cause: "image_superseded",
      pixelCheck: "changed",
    });
  });

  const windowsMenu = {
    n: 1,
    name: "Styles",
    role: "AXMenuButton",
    bounds: [100, 275, 200, 50] as const,
    actions: ["AXPress"],
  };

  it.each(["AXMenuButton", "AXPopUpButton"])(
    "keeps both parts of a Windows %s clickable with one UIA handle",
    async (role) => {
      const { executor, send } = controlHarness(
        "windows",
        "pixels",
        makeFrameMeta(1),
      );
      executor.beginTask();
      try {
        const control = { ...windowsMenu, role };
        for (const x of [110, 290]) {
          const result = await send("click " + String(x) + " 295", [control]);
          expect(result.cmd.element).toEqual({
            table_id: "ax-1",
            index: 1,
            preserve_point: true,
          });
          expect(result.cmd.target).toMatchObject({ x, y: 295 });
          expect(result.landing).toEqual([x, 295]);
        }
        const double = await send("double_click 290 295", [control]);
        expect(double.cmd.click_count).toBe(2);
        expect(double.cmd.target).toMatchObject({ x: 290, y: 295 });
        const plain = await send("click 290 295", [
          { ...control, role: "AXButton" },
        ]);
        expect(plain.cmd.element?.preserve_point).toBeUndefined();
        expect(plain.cmd.target).toMatchObject({ x: 200, y: 300 });
      } finally {
        await executor.endTask();
        executor.dispose();
      }
    },
  );

  it.each([
    { x: 200, error: "ambiguous_click_target" },
    { x: 290, error: "confirmation_unavailable:" },
  ])(
    "preserves the Windows menu warning at $x across retries",
    async ({ x, error }) => {
      const safetyGate = new SafetyGate();
      const { executor, run, sent } = controlHarness(
        "windows",
        "pixels",
        makeFrameMeta(1),
        { safetyGate },
      );
      executor.beginTask();
      try {
        const elements: AxElementsData["elements"] = [
          windowsMenu,
          {
            n: 2,
            name: "Delete",
            role: "AXStaticText",
            bounds: [x - 8, 290, 16, 20],
            actions: [],
          },
        ];
        for (let attempt = 0; attempt < 2; attempt++) {
          const result = await run("click 290 300", elements);
          expect(result.ok).toBe(false);
          expect(result.error).toContain(error);
        }
        const bundle = "com.apple.calculator";
        expect(safetyGate.isElementRiskyInMemory(windowsMenu, bundle)).toBe(
          x === 290,
        );
        if (x === 200) {
          // Prior risk on the parent cannot hide a different center warning.
          safetyGate.rememberRiskyElement(windowsMenu, bundle, "earlier");
          expect((await run("click 290 300", elements)).error).toBe(error);
        }
        expect(sent).toHaveLength(0);
      } finally {
        await executor.endTask();
        executor.dispose();
      }
    },
  );

  it.each([
    { x: 200, risky: false, stale: false, expected: [200] },
    { x: 290, risky: false, stale: false, expected: [290, 200] },
    { x: 290, risky: true, stale: false, expected: [290, 200] },
    { x: 290, risky: false, stale: true, expected: [290, 200] },
  ])(
    "checks each distinct Windows menu location with an async gate ($x, risk $risky, stale $stale)",
    async ({ x, risky, stale, expected }) => {
      const seen: number[] = [];
      const safetyGate: SafetyGate = new SafetyGate({
        fastDecider: {
          async decide({ command }) {
            const point = command.targetPoint![0];
            seen.push(point);
            if (stale && point === 200) executor.invalidateAx();
            const danger = risky && point === 200;
            return {
              risk: danger ? 1 : 0,
              score0to4: danger ? 4 : 0,
              source: "heuristic",
              reason: "test",
            };
          },
        },
      });
      const { executor, run, sent } = controlHarness(
        "windows",
        "pixels",
        makeFrameMeta(1),
        { safetyGate },
      );
      executor.beginTask();
      try {
        const result = await run("click " + String(x) + " 300", [windowsMenu]);
        expect(seen).toEqual(expected);
        expect(result.ok).toBe(!risky && !stale);
        if (stale) expect(result.error).toBe("stale_control_target");
        if (risky) {
          expect(result.error).toBe("ambiguous_click_target");
          const retry = await run("click 290 300", [windowsMenu]);
          expect(retry.error).toBe("ambiguous_click_target");
          expect(seen).toEqual([...expected, ...expected]);
        }
        expect(sent).toHaveLength(risky || stale ? 0 : 1);
      } finally {
        await executor.endTask();
        executor.dispose();
      }
    },
  );

  function refreshMenu(
    executor: CompanionExecutor,
    seq: number,
    elements: AxElementsData["elements"],
    overrides: Partial<MediaFrameMetaData> = {},
  ) {
    executor.onFrameMeta({
      ...makeFrameMeta(seq),
      cursor: { x: 210, y: 230 },
      capture_ntp_ms: seq * 250,
      capture_monotonic_ms: seq * 250,
      ...overrides,
    });
    executor.onAxElements({
      table_id: "ax-" + String(seq),
      frame_seq: seq,
      target_pid: 4242,
      target_bundle_id: "com.apple.calculator",
      truncated: false,
      elements: structuredClone(elements),
    });
  }

  it.each([
    { x: 200, outcome: "confirm" },
    { x: 290, outcome: "confirm" },
    { x: 290, outcome: "allow" },
    { x: 290, outcome: "stale" },
  ])(
    "validates Windows menu capture ticks during safety, approval and dispatch ($x, $outcome)",
    async ({ x, outcome }) => {
      const safetyGate = new SafetyGate({
        fastDecider: {
          async decide() {
            refreshMenu(executor, 2, [
              outcome === "stale"
                ? { ...windowsMenu, name: "Other" }
                : windowsMenu,
            ]);
            const risky = outcome !== "allow";
            return {
              risk: risky ? 1 : 0,
              score0to4: risky ? 4 : 0,
              source: "heuristic",
              reason: "test",
            };
          },
        },
      });
      const { executor, run, sent, requests } = controlHarness(
        "windows",
        "pixels",
        makeFrameMeta(1),
        {
          safetyGate,
          beforeApproval: () => refreshMenu(executor, 3, [windowsMenu]),
          beforeInput: () => refreshMenu(executor, 4, [windowsMenu]),
        },
      );
      executor.beginTask();
      try {
        const result = await run("click " + String(x) + " 300", [windowsMenu]);
        expect(requests).toHaveLength(outcome === "confirm" ? 1 : 0);
        if (outcome === "stale") {
          expect(result.error).toBe("stale_control_target");
          expect(sent).toHaveLength(0);
          return;
        }
        expect(result.ok).toBe(true);
        expect(sent).toHaveLength(1);
        const seq = outcome === "confirm" ? 2 : 4;
        expect(sent[0]!.frame_seq).toBe(seq);
        const click = sent[0]!.cmds[0]!;
        expect(click.element?.table_id).toBe("ax-" + String(seq));
        expect(click.target).toMatchObject({ x, y: 300 });
        if (outcome === "confirm") {
          expect(sent[0]!.check_id).toBe(requests[0]!.check_id);
          expect(click).toEqual(requests[0]!.command);
        }
      } finally {
        await executor.endTask();
        executor.dispose();
      }
    },
  );

  it.each(["allow", "confirm"])(
    "rejects an unpaired Windows menu capture before probing its center (%s)",
    async (primary) => {
      const elements: AxElementsData["elements"] = [
        windowsMenu,
        {
          n: 2,
          role: "AXStaticText",
          name: "Delete",
          bounds: [192, 290, 16, 20],
          actions: [],
        },
      ];
      const seen: number[] = [];
      const safetyGate = new SafetyGate({
        fastDecider: {
          async decide({ command }) {
            const x = command.targetPoint![0];
            seen.push(x);
            // Frame metadata arrives before the corresponding UIA table.
            if (x === 290) executor.onFrameMeta(makeFrameMeta(2));
            else refreshMenu(executor, 2, elements);
            const risky = primary === "confirm" && x === 290;
            return {
              risk: risky ? 1 : 0,
              score0to4: risky ? 4 : 0,
              source: "heuristic",
              reason: "primary",
            };
          },
        },
      });
      const { executor, run, requests, sent } = controlHarness(
        "windows",
        "pixels",
        makeFrameMeta(1),
        { safetyGate, beforeApproval: () => {} },
      );
      executor.beginTask();
      try {
        const result = await run("click 290 300", elements);
        expect(result.error).toBe("stale_control_target");
        expect(seen).toEqual([290]);
        expect(requests).toHaveLength(0);
        expect(sent).toHaveLength(0);
      } finally {
        await executor.endTask();
        executor.dispose();
      }
    },
  );

  it.each(["new", "remembered", "remembered child"])(
    "checks independent Windows menu center risk after a parent warning (%s)",
    async (source) => {
      const seen: number[] = [];
      const safetyGate = new SafetyGate({
        fastDecider: {
          async decide({ command }) {
            const x = command.targetPoint![0];
            seen.push(x);
            return {
              risk: 1,
              score0to4: 4,
              source: "heuristic",
              reason: x === 200 ? "center" : "arrow",
            };
          },
        },
      });
      const child = {
        n: 2,
        role: "AXStaticText",
        name: "Option",
        bounds: [192, 290, 16, 20] as const,
        actions: [],
      };
      const bundle = "com.apple.calculator";
      if (source !== "new")
        safetyGate.rememberRiskyElement(windowsMenu, bundle, "parent");
      if (source === "remembered child")
        safetyGate.rememberRiskyElement(child, bundle, "child");
      const { executor, run, requests, sent } = controlHarness(
        "windows",
        "pixels",
        makeFrameMeta(1),
        { safetyGate, beforeApproval: () => {} },
      );
      executor.beginTask();
      try {
        const result = await run("click 290 300", [windowsMenu, child]);
        expect(result.error).toBe("ambiguous_click_target");
        expect(seen).toEqual(
          source === "new"
            ? [290, 200]
            : source === "remembered"
              ? [200, 290]
              : [],
        );
        expect(requests).toHaveLength(0);
        expect(sent).toHaveLength(0);
      } finally {
        await executor.endTask();
        executor.dispose();
      }
    },
  );

  it.each(["same", "different", "center only", "stale"])(
    "rechecks a remembered Windows menu warning on retry (%s)",
    async (warning) => {
      let retry = false;
      const safetyGate = new SafetyGate({
        fastDecider: {
          async decide({ command }) {
            const center = command.targetPoint![0] === 200;
            if (retry && center && warning === "stale")
              executor.onFrameMeta(makeFrameMeta(2));
            const lowRisk = retry && !center && warning === "center only";
            return {
              risk: lowRisk ? 0 : 1,
              score0to4: lowRisk ? 0 : 4,
              source: "heuristic",
              reason:
                retry && center && warning === "different" ? "other" : "shared",
            };
          },
        },
      });
      const { executor, run, requests, sent } = controlHarness(
        "windows",
        "pixels",
        makeFrameMeta(1),
        { safetyGate, beforeApproval: () => {} },
      );
      executor.beginTask();
      try {
        expect((await run("click 290 300", [windowsMenu])).ok).toBe(true);
        retry = true;
        const result = await run("click 290 300", [windowsMenu]);
        if (warning === "same") {
          expect(result.ok).toBe(true);
          expect(requests).toHaveLength(2);
          expect(requests[1]!.check_id).not.toBe(requests[0]!.check_id);
          expect(sent).toHaveLength(2);
          expect(sent[1]!.check_id).toBe(requests[1]!.check_id);
          expect(sent[1]!.cmds[0]!.target).toMatchObject({ x: 290, y: 300 });
        } else {
          expect(result.error).toBe(
            warning === "stale"
              ? "stale_control_target"
              : "ambiguous_click_target",
          );
          expect(requests).toHaveLength(1);
          expect(sent).toHaveLength(1);
        }
      } finally {
        await executor.endTask();
        executor.dispose();
      }
    },
  );

  it.each(["element", "warning", "display", "secure", "unpaired"])(
    "refuses a Windows menu click if the %s context changes before dispatch",
    async (change) => {
      const beforeInput = () => {
        if (change === "unpaired")
          return executor.onFrameMeta(makeFrameMeta(2));
        const menu =
          change === "element"
            ? { ...windowsMenu, enabled: false }
            : windowsMenu;
        const warning = { text: "Delete", bounds: windowsMenu.bounds };
        refreshMenu(executor, 2, [menu], {
          ...(change === "warning" ? { visual_labels: [warning] } : {}),
          ...(change === "display" ? { display_id: 2 } : {}),
          ...(change === "secure" ? { secure_input: true } : {}),
        });
      };
      const { executor, run, sent } = controlHarness(
        "windows",
        "pixels",
        makeFrameMeta(1),
        { beforeInput },
      );
      executor.beginTask();
      try {
        const result = await run("click 290 300", [windowsMenu]);
        expect(result.error).toBe("stale_control_target");
        expect(sent).toHaveLength(0);
      } finally {
        await executor.endTask();
        executor.dispose();
      }
    },
  );

  it("does not retry a stale Windows menu click as an unbound coordinate", async () => {
    const { executor, run, sent } = controlHarness(
      "windows",
      "pixels",
      makeFrameMeta(1),
      { rejectElement: true },
    );
    executor.beginTask();
    try {
      const result = await run("click 290 300", [windowsMenu]);
      expect(sent).toHaveLength(1);
      expect(result.ok).toBe(false);
      expect(result.error).toBe("unknown_element_ref");
    } finally {
      await executor.endTask();
      executor.dispose();
    }
  });

  it.each([
    // 156/1000 of 1920 is 299.52, across the shared edge after delivery.
    { width: 1920, origin: 0, x: 155, sentX: 298, index: 1 },
    { width: 1920, origin: 0, x: 156, sentX: 300, index: 2 },
    { width: 1920, origin: 0, x: 157, sentX: 301, index: 2 },
    // Rust rounds negative half pixels away from zero on a left-hand display.
    { width: 1500, origin: -1500, x: 199, sentX: -1202, index: 1 },
  ])(
    "binds a Windows slider to the delivered pixel at $origin / $x",
    async ({ width, origin, x, sentX, index }) => {
      const { executor, send } = controlHarness(
        "windows",
        "norm1000",
        makeFrameMeta(1, {
          width,
          height: 1080,
          scale: 1,
          active_display_rect: [origin, 0, width, 1080],
        }),
      );
      const slider = { role: "AXSlider", name: "Value", actions: ["AXPress"] };
      executor.beginTask();
      try {
        const { cmd, landing } = await send(`click ${String(x)} 278`, [
          { ...slider, n: 1, bounds: [origin + 100, 275, 200, 50] },
          { ...slider, n: 2, bounds: [origin + 300, 275, 200, 50] },
        ]);
        expect(cmd.element).toMatchObject({ index, preserve_point: true });
        expect(cmd.target).toMatchObject({ x: sentX, y: 300 });
        expect(landing).toEqual([sentX - origin, 300]);
      } finally {
        await executor.endTask();
        executor.dispose();
      }
    },
  );

  it("matches the Windows helper's integer center for odd-sized buttons", async () => {
    const { executor, send } = controlHarness(
      "windows",
      "pixels",
      makeFrameMeta(1),
    );
    executor.beginTask();
    try {
      const { cmd, landing } = await send("click 200 300", [
        {
          n: 1,
          role: "AXButton",
          name: "Apply",
          actions: ["AXPress"],
          bounds: [100, 275, 201, 51],
        },
      ]);
      expect(cmd.element).toEqual({ table_id: "ax-1", index: 1 });
      expect(cmd.target).toMatchObject({ x: 200, y: 300 });
      expect(landing).toEqual([200, 300]);
    } finally {
      await executor.endTask();
      executor.dispose();
    }
  });

  it("preserves intra-control positions and resolves shared boundaries independently of AX order", async () => {
    const { executor, send } = controlHarness(
      "macos",
      "pixels",
      makeFrameMeta(1),
    );
    executor.beginTask();
    try {
      const base = {
        n: 1,
        role: "AXButton",
        bounds: [100, 275, 400, 50] as const,
        actions: ["AXPress"],
        name: "Control",
      };
      for (const role of [
        "AXSlider",
        "AXTextField",
        "AXTextArea",
        "AXRow",
        "AXCell",
        "AXIncrementor",
        "AXComboBox",
        "AXSearchField",
      ]) {
        for (const y of [284, 316]) {
          const result = await send("click 200 " + String(y), [
            { ...base, role },
          ]);
          expect(result.cmd.element).toEqual({
            table_id: "controls",
            index: 1,
            preserve_point: true,
          });
          expect(result.cmd.target).toMatchObject({
            x: 200,
            y,
            space: "points",
          });
          expect(result.landing).toEqual([200, y]);
        }
      }
      const double = await send("double_click 200 300", [
        { ...base, role: "AXTextArea" },
      ]);
      expect(double.cmd.click_count).toBe(2);
      expect(double.cmd.target).toMatchObject({ x: 200, y: 300 });
      const left = { ...base, bounds: [100, 275, 200, 50] as const };
      const right = { ...base, n: 2, bounds: [300, 275, 200, 50] as const };
      for (const order of [
        [left, right],
        [right, left],
      ]) {
        for (const x of [299, 300, 301]) {
          const r = await send("click " + String(x) + " 300", order);
          expect(r.cmd.element).toEqual({
            table_id: "controls",
            index: x < 300 ? 1 : 2,
          });
          expect(r.landing).toEqual([x < 300 ? 200 : 400, 300]);
        }
      }
    } finally {
      await executor.endTask();
      executor.dispose();
    }
  });

  it.each([false, true])(
    "clips pointer endpoints and feeds back the sent position, multi-display=%s",
    async (multi) => {
      const sent: ComputerCommandsData[] = [];
      const executor = new CompanionExecutor({
        transport: {
          isClientConnected: true,
          sendJson(type, data) {
            if (type === "computer.commands") {
              const batch = data as unknown as ComputerCommandsData;
              sent.push(batch);
              queueMicrotask(() =>
                executor.onCommandResult({
                  cmd_id: batch.cmd_id,
                  ok: true,
                  status: "succeeded",
                  code: "ok",
                }),
              );
            }
            return true;
          },
        },
        getMode: () => "drive",
        getCoordinateSpace: () => "norm1000",
      });
      const rect = [multi ? -1280 : 0, 0, 1280, 720] as const;
      const display = { display_id: 1, rect, scale: 1, is_active: true };
      executor.onFrameMeta(
        makeFrameMeta(1, {
          width: 1280,
          height: 720,
          scale: 1,
          active_display_rect: rect,
          displays: multi
            ? [
                display,
                {
                  ...display,
                  display_id: 2,
                  rect: [0, 0, 1280, 720],
                  is_active: false,
                },
              ]
            : [display],
        }),
      );
      const f = makeLiveFrame(1, 1, 1280, 720);
      executor.beginTask();
      try {
        for (const line of [
          "click 1000 1000",
          "move 1000 1000",
          "drag 0 0 1000 1000",
        ]) {
          const res = await executor.execute(
            parseLiveCommand(line)!,
            f,
            new AbortController().signal,
          );
          expect(res.ok).toBe(true);
          const cmd = sent.at(-1)!.cmds[0]!;
          expect(cmd.end_target ?? cmd.target).toMatchObject({
            x: multi ? -1 : 1279,
            y: 719,
          });
          expect(res.landing).toEqual([1279, 719]);
          if (cmd.verb === "drag")
            expect(cmd.target).toMatchObject({ x: rect[0], y: 0 });
        }
        if (!multi) {
          await executor.execute(
            parseLiveCommand("window rect 0 0 1000 1000")!,
            f,
            new AbortController().signal,
          );
          expect(sent.at(-1)!.cmds[0]!.args).toEqual(["rect", 0, 0, 1280, 720]);
        }
      } finally {
        await executor.endTask();
        executor.dispose();
      }
    },
  );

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

    // An event-driven scan can replace the control without advancing video.
    const scan = {
      id: 1,
      revision: 1,
      generation: 1,
      started_ms: 10,
      finished_ms: 20,
    };
    executor.onAxElements({ ...calcAx, scan });
    executor.freezeActionBasis(attachedFrame);
    executor.invalidateAx();
    executor.onAxElements({
      ...calcAx,
      table_id: "new-on-five",
      scan: { ...scan, id: 2, generation: 2, revision: 2 },
      elements: calcAx.elements.map((e) =>
        e.n === 12 ? { ...e, role: "AXButton", name: "Clear All" } : e,
      ),
    });
    const replaced = await executor.execute(
      parseLiveCommand("drag 382 457 442 457")!,
      attachedFrame,
      ac.signal,
    );
    expect(replaced.error).toBe("target_swap_detected");
    executor.onAxElements(calcAx);
    executor.freezeActionBasis(attachedFrame);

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
    const hotkeyWire = sent.filter((e) => e.type === "computer.commands").at(-1)
      ?.data as ComputerCommandsData;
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
        completeSlow(
          _m: ChatMessage[],
          signal: AbortSignal,
        ): Promise<LiveSlowCompletion> {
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

    const completedEvents: Array<{
      status: string;
      steps: number;
      reason?: string;
    }> = [];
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
  it("sends the microphone policy independently of the native STT fallback on connect and reload", async () => {
    const { hostTransport, createCompanionClient } =
      createInMemoryCompanionTransportPair();
    let enabled = false;
    const host = new LiveSkydiveHost({
      transport: hostTransport,
      dbPath: ":memory:",
      settings: { opensWithVoice: true },
      voiceInputEnabled: () => enabled,
      voiceConfigResolver: () => ({ voiceMode: "off" }),
    });
    await host.start();
    try {
      const client = createCompanionClient();
      const messages: HostToCompanionMessage[] = [];
      client.on("message", (msg: HostToCompanionMessage) => messages.push(msg));
      client.connect();
      client.sendEnvelope("auth", {
        token: host.authToken,
        protocol_version: 1,
        protocol_minor: 1,
        app_version: "1.0.0-test",
        pid: 7070,
        capabilities: [
          "lease.actuator_epoch",
          "capture.idle_hibernate",
          "mic_control",
        ],
      });
      await vi.waitFor(() => {
        expect(
          messages.find((m) => m.type === "session.created")?.data,
        ).toMatchObject({
          voice_stt_mode: "native",
          voice_input_enabled: false,
        });
      });
      host.open();
      expect(host.controlCompanionMic("start")).toBe(false);
      expect(host.controlCompanionMic("unmute")).toBe(false);
      await vi.waitFor(() => {
        expect(
          messages.some((m) => m.type === "ui.visibility" && m.data.visible),
        ).toBe(true);
      });
      expect(
        messages.some(
          (m) => m.type === "ui.visibility" && m.data.focus_composer === false,
        ),
      ).toBe(false);
      expect(
        messages.some(
          (m) => m.type === "mic.control" && m.data.action === "start",
        ),
      ).toBe(false);
      client.sendEnvelope("mic.state", { state: "listening" });
      await vi.waitFor(() => {
        expect(messages).toContainEqual(
          expect.objectContaining({
            type: "mic.control",
            data: { action: "stop", commit: false },
          }),
        );
      });
      expect(host.getCompanionMicState()).not.toBe("listening");
      enabled = true;
      await host.reconfigureVoice({ voiceMode: "off" });
      await vi.waitFor(() => {
        expect(messages).toContainEqual(
          expect.objectContaining({
            type: "settings.response",
            data: expect.objectContaining({ voice_input_enabled: true }),
          }),
        );
      });
      expect(host.controlCompanionMic("start")).toBe(true);
      enabled = false;
      await host.reconfigureVoice({ voiceMode: "off" });
      expect(host.controlCompanionMic("unmute")).toBe(false);
    } finally {
      await host.stop("shutdown");
    }
  });

  it("case 13: every Linger settings field update returns ok:true, including during secure_input privacy hold and when voiceConfigResolver warns or throws", async () => {
    let voiceResolverBehavior:
      | "ok"
      | "config_error"
      | "throw_sync"
      | "reject_async" = "ok";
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
    client.sendBinary(
      BINARY_KIND_JPEG,
      Date.now(),
      1,
      makeSolidJpeg(32, 32, 10, 10, 10),
    );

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

  it.each([
    ["user stop", "cancelled", "user_stop"],
    ["takeover", "cancelled", "nack:user_takeover"],
    ["new request", "superseded", "superseded_by_voice"],
    ["review error", "failed", undefined],
    ["review pause", "paused", undefined],
    ["step limit", "max_steps", undefined],
    ["an earlier reply", "cancelled", "user_stop"],
  ] as const)(
    "does not publish an interrupted completion after %s",
    async (scenario, status, reason) => {
      const { hostTransport } = createInMemoryCompanionTransportPair();
      const answer =
        scenario === "an earlier reply" ? "The title is Budget." : undefined;
      const host = new LiveSkydiveHost({
        transport: hostTransport,
        dbPath: ":memory:",
        enableLocalScreenCaptureFallback: false,
        settings: { mode: "drive", spokenRepliesEnabled: false },
        params: { reflectMode: "always" },
        liveModel: {
          async *streamFast() {
            if (answer) yield `say ${JSON.stringify(answer)}\n`;
            yield 'done "All rows are selected."\n';
          },
          async completeSlow() {
            if (scenario === "review pause" || scenario === "step limit") {
              return {
                content: JSON.stringify({
                  goal_met: false,
                  keep_running: scenario === "step limit",
                  next_plan: "Inspect the selection",
                  user_reply: "",
                }),
                elapsedMs: 1,
              };
            }
            if (scenario === "review error") throw new Error("review failed");
            if (scenario === "new request")
              host.loop.supersedeActive("superseded_by_voice");
            else if (scenario === "takeover")
              void host.loop.stop("nack:user_takeover");
            else host.stopSession();
            return {
              content:
                '{"goal_met":true,"keep_running":false,"next_plan":"","user_reply":""}',
              elapsedMs: 1,
            };
          },
          async prefill() {},
          async detectMaxModelLen() {
            return 8192;
          },
        },
      });
      try {
        await host.start();
        const result = await host.runTurn("Check the title and selection.", {
          maxTurns: 1,
        });
        expect(result.status).toBe(status);
        expect(result.cancelledReason).toBe(reason);
        expect(result.ok).toBe(false);
        expect(result.records.at(-1)?.command.text).toBe(
          "All rows are selected.",
        );
        expect(result.doneSummary).toBeUndefined();
        expect(result.supersededDone).toBe(true);
        const history = host.history()[0]!;
        expect(history.summary).toBeUndefined();
        expect(history.replies).toEqual(answer ? [answer] : []);
        const feedback = buildVoiceTurnSummaryPayload(result);
        expect(feedback.done_summary).toBeUndefined();
        expect(feedback.answer).toBe(answer);
        // Older callers may supply only the failed result and raw records.
        const raw = { ...result, supersededDone: false };
        expect(buildVoiceTurnSummaryPayload(raw).answer).toBe(answer);
        if (!answer) {
          expect(
            buildVoiceTurnSummaryPayload({ ...raw, doneSummary: "Stopped." })
              .answer,
          ).toBe("Stopped.");
        }
      } finally {
        await host.stop();
      }
    },
  );

  it.each([
    ["rejection", "escalate"],
    ["rejection", "new done"],
    ["rejection", "empty done"],
    ["rejection", "blank done"],
    ["steering", "escalate"],
    ["steering", "new done"],
  ] as const)(
    "only publishes the final step's summary after %s then %s",
    async (review, finalStep) => {
      const { hostTransport } = createInMemoryCompanionTransportPair();
      let reviewed = false;
      const host = new LiveSkydiveHost({
        transport: hostTransport,
        dbPath: ":memory:",
        enableLocalScreenCaptureFallback: false,
        settings: { mode: "drive", spokenRepliesEnabled: false },
        params: { reflectMode: "always" },
        liveModel: {
          async *streamFast() {
            if (!reviewed) yield 'done "All rows are selected."\n';
            else if (finalStep === "new done")
              yield 'done "Only the header is selected."\n';
            else if (finalStep === "empty done") yield 'done ""\n';
            else if (finalStep === "blank done") yield 'done "   "\n';
            else yield 'escalate "Verify the selection"\n';
          },
          async completeSlow() {
            // Steering invalidates the first review even if a stale success arrives.
            if (!reviewed && review === "steering")
              host.loop.amendActiveTask("Check only the header.");
            const accepted = reviewed || review === "steering";
            const content = JSON.stringify({
              goal_met: accepted,
              keep_running: !accepted,
              next_plan: accepted ? "" : "Inspect the selection",
              user_reply: "",
            });
            reviewed = true;
            return { content, elapsedMs: 1 };
          },
          async prefill() {},
          async detectMaxModelLen() {
            return 8192;
          },
        },
      });
      try {
        const decisions: number[] = [];
        host.loop.on((event) => {
          if (event.type === "slow_decision") decisions.push(event.step);
        });
        await host.start();
        const result = await host.runTurn("Check the selection.", {
          maxTurns: 2,
        });
        expect(result.ok).toBe(true);
        expect(decisions).toEqual(review === "steering" ? [2] : [1, 2]);
        expect(result.records[0]?.command.text).toBe("All rows are selected.");
        const expected =
          finalStep === "new done" ? "Only the header is selected." : undefined;
        expect(buildVoiceTurnSummaryPayload(result).answer).toBe(expected);
        expect(result.doneSummary).toBe(expected);
        expect(Boolean(result.supersededDone)).toBe(!expected);
        expect(host.history()[0]?.summary).toBe(expected);
        expect(host.history()[0]?.replies).not.toContain(
          "All rows are selected.",
        );
      } finally {
        await host.stop();
      }
    },
  );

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
    const loggedEvents: Array<{
      event: string;
      fields?: Record<string, unknown>;
    }> = [];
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
    const turnLog = loggedEvents.find(
      (e) => e.event === "skydive.turn_finished",
    );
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

    let scriptedReply = 'answer "hello"\n';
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
        expect(xaiReceivedJson.some((m) => m.type === "session.update")).toBe(
          true,
        );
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
      scriptedReply = 'answer "hello aloud"\n';
      await host.runTurn("speak locally", { fromSpeech: true });
      await vi.waitFor(() => {
        expect(ttsSynthesizeCalls).toBe(1);
        expect(ttsBinaryFrames.length).toBeGreaterThan(framesBeforeLocal);
      });

      // Text turn also speaks aloud when spokenRepliesEnabled === true and ttsAdapter is configured,
      // even when STT is off (`voiceMode === "off"`).
      await host.reconfigureVoice({
        voiceMode: "off",
        handsFree: false,
        ttsAdapter: localTtsAdapter,
      });
      const framesBeforeText = ttsBinaryFrames.length;
      scriptedReply = 'answer "text turn spoken"\n';
      await host.runTurn("check screen via text");
      await vi.waitFor(() => {
        expect(ttsSynthesizeCalls).toBe(2);
        expect(ttsBinaryFrames.length).toBeGreaterThan(framesBeforeText);
      });
    } finally {
      await host.stop("shutdown");
      xaiSocket?.destroy();
      await new Promise<void>((resolve) => xaiServer.close(() => resolve()));
    }
  });
});

describe("Spec §20: multi-display mosaic, timed key hold, and post-hibernation inspect refresh", () => {
  it("keeps a late crop from changing the input target or releasing a privacy hold", async () => {
    const pair = createInMemoryCompanionTransportPair();
    const host = new LiveSkydiveHost({ transport: pair.hostTransport });
    await host.start();
    const companion = pair.createCompanionClient();
    try {
      companion.connect();
      companion.sendEnvelope("auth", {
        token: host.authToken,
        protocol_version: 1,
        protocol_minor: 1,
        app_version: "test",
        pid: 9292,
        capabilities: ["protocol.v1.1"],
      });
      const pixels = makeSolidJpeg(80, 45, 50, 70, 120);
      const sendCrop = (seq: number, timestamp: number, pid: number) => {
        companion.sendEnvelope("media.frame.meta", {
          ...makeFrameMeta(seq, {
            capture_monotonic_ms: timestamp,
            capture_pid: pid,
          }),
          roi_rect: [20, 30, 80, 45],
          roi_native_1x: true,
          request_id: "crop-" + seq,
        });
        companion.sendBinary(BINARY_KIND_ROI_JPEG, Date.now(), seq, pixels);
      };
      companion.sendEnvelope(
        "media.frame.meta",
        makeFrameMeta(1, { capture_monotonic_ms: 200, capture_pid: 42 }),
      );
      companion.sendBinary(BINARY_KIND_JPEG, Date.now(), 1, pixels);
      sendCrop(2, 190, 55);
      expect(host.composition.capturePid).toBe(42);
      expect(host.frameRing.latestCompleteRoi()).toBeUndefined();
      companion.sendEnvelope("privacy.suppressed", { active: true });
      sendCrop(3, 190, 55);
      sendCrop(4, 210, 55);
      expect(await host.captureSnapshot({ waitMs: 0 })).toEqual({
        ok: false,
        error: "privacy_suppressed",
      });
      expect(host.frameRing.latestCompleteRoi()).toBeUndefined();
      expect(host.executor.latestFrameMeta?.seq).toBe(1);
      expect(host.composition.capturePid).toBe(42);
      companion.sendEnvelope("privacy.suppressed", { active: false });
      sendCrop(5, 220, 42);
      expect(host.frameRing.latestCompleteRoi()?.seq).toBe(5);
    } finally {
      await host.stop("shutdown");
    }
  });

  it.each([12, 18])(
    "revokes post-wake AX after %i newer frames evict its anchor",
    async (count) => {
      const pair = createInMemoryCompanionTransportPair();
      const host = new LiveSkydiveHost({ transport: pair.hostTransport });
      await host.start();
      const client = pair.createCompanionClient();
      const anchor = {
        frame_seq: 10,
        target_pid: 4242,
        target_bundle_id: "com.apple.calculator",
      };
      const scan = {
        id: 1,
        revision: 1,
        generation: 1,
        started_ms: 1000,
        finished_ms: 1010,
      };
      const sendAx = (id: number) =>
        client.sendEnvelope("ax.elements", {
          ...anchor,
          table_id: "table" + id,
          truncated: false,
          elements: [],
          scan: { ...scan, id, revision: id },
        });
      try {
        client.connect();
        client.sendEnvelope("auth", {
          token: host.authToken,
          protocol_version: 1,
          protocol_minor: 1,
          app_version: "test",
          pid: 9292,
          capabilities: [
            "protocol.v1.1",
            "capture.idle_hibernate",
            "ax_revision_v1",
          ],
        });
        client.sendEnvelope("capture.state", {
          state: "active",
          generation: 1,
          frame_gen: 8,
          reason: "wake_refresh",
          drained_commands: 0,
          drained_inspects: 0,
        });
        for (let seq = 10; seq <= 10 + count; seq++) {
          client.sendEnvelope(
            "media.frame.meta",
            makeFrameMeta(seq, {
              frame_gen: 8,
              capture_monotonic_ms: seq * 100,
            }),
          );
          client.sendBinary(
            BINARY_KIND_JPEG,
            Date.now(),
            seq,
            makeSolidJpeg(80, 45, 50, 70, 120, seq),
          );
          if (seq === 10) sendAx(1);
        }
        expect(host.frameRing.snapshot().some((f) => f.meta?.seq === 10)).toBe(
          false,
        );
        expect(host.executor.latestAxElements?.table_id).toBe("table1");
        if (count === 12) {
          // The observation is still admitted even though its JPEG slot has gone.
          sendAx(2);
          expect(host.executor.latestAxElements?.table_id).toBe("table2");
        }
        client.sendEnvelope("ax.invalidated", {
          ...anchor,
          target_bundle_id: "other",
          ax_generation: 2,
        });
        client.sendEnvelope("ax.invalidated", { ...anchor, ax_generation: 1 });
        expect(host.frameRing.latestAx).toBeDefined();
        client.sendEnvelope("ax.invalidated", { ...anchor, ax_generation: 2 });
        expect(host.frameRing.latestAx).toBeUndefined();
        expect(host.executor.latestAxElements).toBeUndefined();
        sendAx(3);
        expect(host.executor.latestAxElements).toBeUndefined();
      } finally {
        await host.stop("shutdown");
      }
    },
  );

  it.each([{ frame_gen: 1 }, { frame_gen: 2, exclusion_epoch: 9 }])(
    "rejects legacy AX paired with a rejected frame %o",
    async (rejected) => {
      const pair = createInMemoryCompanionTransportPair();
      const host = new LiveSkydiveHost({ transport: pair.hostTransport });
      await host.start();
      const client = pair.createCompanionClient();
      try {
        client.connect();
        client.sendEnvelope("auth", {
          token: host.authToken,
          protocol_version: 1,
          protocol_minor: 1,
          app_version: "test",
          pid: 9292,
          capabilities: ["protocol.v1.1"],
        });
        client.sendEnvelope(
          "media.frame.meta",
          makeFrameMeta(10, { frame_gen: 2 }),
        );
        client.sendEnvelope("media.frame.meta", {
          ...makeFrameMeta(11),
          ...rejected,
        });
        client.sendEnvelope("ax.elements", {
          frame_seq: 11,
          target_pid: 4242,
          target_bundle_id: "com.apple.calculator",
          table_id: "stale",
          truncated: false,
          elements: [],
        });
        expect(host.executor.latestFrameMeta?.seq).toBe(10);
        expect(host.executor.latestAxElements).toBeUndefined();
        expect(host.frameRing.latestAx).toBeUndefined();
      } finally {
        await host.stop("shutdown");
      }
    },
  );

  it("keeps the native frame fence across consecutive refreshes and rejects regressing captures before promoting metadata", async () => {
    const pair = createInMemoryCompanionTransportPair();
    const host = new LiveSkydiveHost({ transport: pair.hostTransport });
    await host.start();
    const companion = pair.createCompanionClient();
    const send = (
      seq: number,
      frame_gen: number,
      capture_monotonic_ms: number,
      secure_input = false,
    ) => {
      companion.sendEnvelope(
        "media.frame.meta",
        makeFrameMeta(seq, {
          frame_gen,
          capture_monotonic_ms,
          secure_input,
          capture_pid: 400 + seq,
        }),
      );
      companion.sendBinary(
        BINARY_KIND_JPEG,
        Date.now(),
        seq,
        makeSolidJpeg(80, 45, 50, 70, 120, seq),
      );
    };
    const refresh = (frame_gen: number) =>
      companion.sendEnvelope("capture.state", {
        state: "active",
        generation: 1,
        frame_gen,
        reason: "wake_refresh",
        drained_commands: 0,
        drained_inspects: 0,
      });
    try {
      companion.connect();
      companion.sendEnvelope("auth", {
        token: host.authToken,
        protocol_version: 1,
        protocol_minor: 1,
        app_version: "test",
        pid: 9292,
        capabilities: ["protocol.v1.1", "capture.idle_hibernate"],
      });
      send(1, 7, 100);
      refresh(8);
      refresh(10);
      refresh(9); // A delayed control message must not lower the fence.
      send(2, 8, 150);
      send(3, 9, 170);
      const ax = (frame_seq: number, target_pid: number) =>
        companion.sendEnvelope("ax.elements", {
          frame_seq,
          target_pid,
          table_id: "t" + frame_seq,
          target_bundle_id: "com.apple.calculator",
          truncated: false,
          elements: [],
        });
      ax(3, 403);
      expect(host.executor.latestAxElements).toBeUndefined();
      expect(host.frameStore.latest()).toBeUndefined();
      expect(host.executor.latestFrameMeta).toBeUndefined();
      expect(host.frameRing.latestComplete()).toBeUndefined();
      send(4, 10, 200);
      expect(host.frameStore.latest()?.frameGen).toBe(10);
      refresh(10);
      ax(4, 404);
      expect(host.executor.latestAxElements?.frame_seq).toBe(4);
      send(5, 10, 190);
      ax(5, 404);
      expect(host.executor.latestAxElements).toBeUndefined();
      expect(host.frameStore.latest()?.companionSeq).toBe(4);
      expect(host.executor.latestFrameMeta?.seq).toBe(4);
      expect(host.composition.capturePid).toBe(404);
      expect(host.frameRing.latestComplete()?.seq).toBe(4);
      send(6, 10, 180, true);
      send(7, 10, 190);
      expect(await host.captureSnapshot({ waitMs: 0 })).toEqual({
        ok: false,
        error: "privacy_suppressed",
      });
      send(8, 10, 200);
      expect(host.frameStore.latest()?.companionSeq).toBe(8);
      expect(host.executor.latestFrameMeta?.seq).toBe(8);
      expect(host.composition.capturePid).toBe(408);

      // A protected app clears the image store. Its arrival must still
      // block the next cached frame from releasing the privacy hold.
      companion.sendEnvelope(
        "media.frame.meta",
        makeFrameMeta(9, {
          frame_gen: 10,
          capture_monotonic_ms: 198,
          capture_bundle_id: "com.apple.Passwords",
        }),
      );
      send(10, 10, 199);
      expect(await host.captureSnapshot({ waitMs: 0 })).toEqual({
        ok: false,
        error: "privacy_suppressed",
      });
      expect(host.executor.latestFrameMeta?.seq).toBe(8);
      send(11, 10, 201);
      expect(host.frameStore.latest()?.companionSeq).toBe(11);
    } finally {
      await host.stop("shutdown");
    }
  });

  it("discards pre-wake pixels and cancels an in-flight plan before accepting the same static screen again", async () => {
    const { hostTransport, createCompanionClient } =
      createInMemoryCompanionTransportPair();
    let startPlanning!: () => void;
    let resumePlanning!: () => void;
    const planning = new Promise<void>((resolve) => (startPlanning = resolve));
    const resume = new Promise<void>((resolve) => (resumePlanning = resolve));
    const host = new LiveSkydiveHost({
      transport: hostTransport,
      liveModel: {
        async *streamFast() {
          startPlanning();
          await resume;
          yield "click 320 180\n";
        },
        async completeSlow() {
          return { content: "{}", elapsedMs: 1 };
        },
        async prefill() {},
        async detectMaxModelLen() {
          return undefined;
        },
      },
    });
    await host.start();
    const companion = createCompanionClient();
    const actions: ComputerCommandsData[] = [];
    companion.on("message", (msg: HostToCompanionMessage) => {
      if (msg.type === "computer.commands") actions.push(msg.data);
    });
    try {
      companion.connect();
      companion.sendEnvelope("auth", {
        token: host.authToken,
        protocol_version: 1,
        protocol_minor: 1,
        app_version: "test",
        pid: 9292,
        capabilities: ["protocol.v1.1", "capture.idle_hibernate"],
      });
      const pixels = makeSolidJpeg(80, 45, 50, 70, 120);
      const sendFrame = (seq: number, gen: number) => {
        companion.sendEnvelope(
          "media.frame.meta",
          makeFrameMeta(seq, { frame_gen: gen }),
        );
        companion.sendBinary(BINARY_KIND_JPEG, Date.now(), seq, pixels);
      };
      sendFrame(1, 1);
      expect(host.frameStore.latest()?.frameGen).toBe(1);
      const turn = host.runTurn("Click the blue button");
      await planning;
      companion.sendEnvelope("capture.state", {
        state: "active",
        generation: 1,
        reason: "wake_refresh",
        drained_commands: 0,
        drained_inspects: 0,
      });
      expect(host.frameStore.latest()).toBeUndefined();
      expect(host.frameRing.latestComplete()).toBeUndefined();
      expect(host.executor.latestFrameMeta).toBeUndefined();
      sendFrame(2, 1); // In flight before invalidation, delivered afterwards.
      expect(host.frameStore.latest()?.frameGen).toBeUndefined();
      expect(host.executor.latestFrameMeta).toBeUndefined();
      sendFrame(3, 2);
      resumePlanning();
      expect((await turn).ok).toBe(false);
      expect(actions.flatMap((a) => a.cmds.map((c) => c.verb))).not.toContain(
        "click",
      );
      expect(host.frameStore.latest()?.frameGen).toBe(2);
    } finally {
      resumePlanning();
      await host.stop("shutdown");
    }
  });

  it("§20.1: scales dual-display mosaic tiles across downscaling & motion sampling, renders multi-display resolutionNote, and routes secondary thumbnail clicks to display #2 without clamping to display #1", async () => {
    const store = new LiveFrameStore();
    // 2400x1080 composite JPEG: active primary display #1 [0,0,1920,1080] + right-strip secondary display #2 thumbnail [1920,0,480,270].
    const dualMeta: MediaFrameMetaData = {
      ...makeFrameMeta(20, {
        display_id: 1,
        width: 2400,
        height: 1080,
        scale: 1,
        active_display_rect: [0, 0, 1920, 1080],
        displays: [
          {
            display_id: 1,
            rect: [0, 0, 1920, 1080],
            scale: 1,
            is_active: true,
            is_primary: true,
          },
          {
            display_id: 2,
            rect: [1920, 0, 1920, 1080],
            scale: 1,
            is_active: false,
            is_primary: false,
          },
        ],
      }),
      width: 1920,
      height: 1080,
      other_display_windows: [
        { display_id: 2, app: "Notes", title: "Project Notes" },
      ],
    };

    const firstIngest = store.ingestCompanionFrame(
      dualMeta,
      makeSolidJpeg(1920, 1080, 45, 70, 110, 1),
    );
    const secondIngest = store.ingestCompanionFrame(
      { ...dualMeta, seq: 21 },
      makeSolidJpeg(1920, 1080, 95, 130, 60, 2),
    );
    const frame = secondIngest.frame;

    // 1920x1080 downscaled 1:1 to <= 1280px longest edge -> 1280x720.
    expect(frame.width).toBe(1280);
    expect(frame.height).toBe(720);
    expect(frame.sourceWidth).toBe(1920);
    expect(frame.sourceHeight).toBe(1080);
    expect(frame.activeDisplayId).toBe(1);

    // Motion sampling downscales intermediate frames to 640x360 while keeping final frame exact.
    const sampled = store.sampleMotion([firstIngest.frame, frame], 2);
    expect(sampled).toHaveLength(2);
    expect(sampled[0]?.width).toBe(640);
    expect(sampled[0]?.height).toBe(360);

    // Prompt resolutionNote lists other connected displays and visible window inventory.
    const note = resolutionNote({
      seq: frame.seq,
      width: frame.width,
      height: frame.height,
      activeDisplayId: frame.activeDisplayId,
      displays: frame.displays,
      otherDisplayWindows: frame.otherDisplayWindows,
    });
    expect(note).toContain('Display #2 shows Notes ("Project Notes")');
    expect(note).toContain("switch_display");

    // Execute 1:1 click on active display #1 and switch_display 2 via CompanionExecutor.
    const sent: ComputerCommandsData[] = [];
    const inspects: Array<Record<string, unknown>> = [];
    const execRef: { current?: CompanionExecutor } = {};
    const executor = new CompanionExecutor({
      transport: {
        isClientConnected: true,
        sendJson<TData extends object>(type: string, data: TData): boolean {
          if (type === "computer.commands") {
            const payload = data as unknown as ComputerCommandsData;
            sent.push(payload);
            queueMicrotask(() => {
              execRef.current!.onCommandResult({
                cmd_id: payload.cmd_id,
                ok: true,
                status: "succeeded",
                code: "ok",
              });
            });
          } else if (type === "computer.inspect.request") {
            inspects.push(data as unknown as Record<string, unknown>);
            queueMicrotask(() => {
              execRef.current!.onFrameMeta({
                ...dualMeta,
                seq: 22,
                frame_gen: (dualMeta.frame_gen ?? 1) + 1,
                display_id: 2,
                active_display_rect: [1920, 0, 1920, 1080],
                capture_monotonic_ms:
                  (dualMeta.capture_monotonic_ms ?? 0) + 100,
              });
            });
          }
          return true;
        },
      },
      getMode: () => "drive",
    });
    execRef.current = executor;
    executor.onFrameMeta({ ...dualMeta, seq: 21 });

    const ac = new AbortController();
    executor.beginTask();

    // 1. Center of active display #1 in 1280x720 -> (640, 360) -> global (960, 540) on display 1.
    const primaryClick = await executor.execute(
      parseLiveCommand("click 640 360")!,
      frame,
      ac.signal,
    );
    expect(primaryClick.ok).toBe(true);
    expect(sent[0]?.cmds[0]?.target).toEqual({
      x: 960,
      y: 540,
      display: 1,
      space: "points",
    });

    // 2. Explicit switch_display 2 peeks Display #2 via computer.inspect.request.
    const switchRes = await executor.execute(
      parseLiveCommand("switch_display 2")!,
      frame,
      ac.signal,
    );
    expect(switchRes.ok).toBe(true);
    expect(sent).toHaveLength(1);
    expect(inspects).toHaveLength(1);
    expect(inspects[0]).toMatchObject({
      tier: "standard",
      peek_display_id: 2,
    });

    await executor.endTask();
  });

  it("§20.2: parses hold_key / key_down / key_up & aliases, holds space ~800ms in one Fast step, releases immediately on mid-hold abort, and cleans up unpaired key_down via release all", async () => {
    // 1. Grammar parser & alias verification.
    expect(parseLiveCommand("hold_key space 800")).toMatchObject({
      verb: "hold_key",
      kind: "gui",
      args: { key: "space", requestedMs: 800, ms: 800 },
    });
    expect(parseLiveCommand("hold w 1200")).toMatchObject({
      verb: "hold_key",
      kind: "gui",
      args: { key: "w", requestedMs: 1200, ms: 1200 },
    });
    expect(parseLiveCommand("press d 450")).toMatchObject({
      verb: "hold_key",
      kind: "gui",
      args: { key: "d", requestedMs: 450, ms: 450 },
    });
    expect(parseLiveCommand("hold_key space 10")?.args.ms).toBe(50);
    expect(parseLiveCommand("hold_key space 99000")?.args.ms).toBe(10_000);
    expect(parseLiveCommand("press 5")).toMatchObject({
      verb: "press",
      args: { key: "5" },
    });

    const downCmd = parseLiveCommand("key_down shift")!;
    const holdAliasCmd = parseLiveCommand("hold shift")!;
    const upCmd = parseLiveCommand("key_up shift")!;
    const releaseAliasCmd = parseLiveCommand("release shift")!;
    expect(downCmd.verb).toBe("key_down");
    expect(holdAliasCmd).toMatchObject({
      verb: "key_down",
      args: { key: "shift" },
    });
    expect(upCmd.verb).toBe("key_up");
    expect(releaseAliasCmd).toMatchObject({
      verb: "key_up",
      args: { key: "shift" },
    });
    expect(parseLiveCommand("release all")).toBeUndefined();
    expect(parseLiveCommand("hold mouse left")).toBeUndefined();

    expect(liveHeldInputDelta(downCmd)).toBe(1);
    expect(liveHeldInputDelta(upCmd)).toBe(-1);
    expect(LIVE_HELD_INPUT_VERBS.has("hold_key")).toBe(true);
    expect(isLiveSpeculativeSafe(parseLiveCommand("hold_key space 800")!)).toBe(
      false,
    );
    expect(isLiveSpeculativeSafe(downCmd)).toBe(false);
    expect(isLiveSpeculativeSafe(upCmd)).toBe(false);

    const sysPrompt = buildLiveSystemPrompt({ os: "macos" });
    expect(sysPrompt).toContain("hold_key KEY MS");
    expect(sysPrompt).toContain("key_down KEY / key_up KEY");

    // 2. Single-step `hold_key space 800` inside LiveSkydiveHost with zero 2nd LLM turn.
    const { hostTransport, createCompanionClient } =
      createInMemoryCompanionTransportPair();
    let fastCalls = 0;
    const host = new LiveSkydiveHost({
      transport: hostTransport,
      liveModel: {
        async *streamFast(): AsyncIterable<string> {
          fastCalls += 1;
          yield "hold_key space 800\n";
          yield 'done "Held space"\n';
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
    await host.start();
    const companion = createCompanionClient();
    const wireEvents: Array<{ readonly line: string; readonly at: number }> =
      [];
    companion.on("message", (msg: HostToCompanionMessage) => {
      if (msg.type === "computer.commands") {
        const now = performance.now();
        for (const c of msg.data.cmds) {
          wireEvents.push({ line: c.line, at: now });
        }
        queueMicrotask(() => {
          companion.sendEnvelope("computer.command.results", {
            cmd_id: msg.data.cmd_id,
            ok: true,
            status: "succeeded",
            code: "ok",
          });
        });
      }
    });
    companion.connect();
    companion.sendEnvelope("auth", {
      token: host.authToken,
      protocol_version: 1,
      protocol_minor: 1,
      app_version: "1.0.0-test",
      pid: 8181,
      capabilities: ["protocol.v1.1", "lease.actuator_epoch"],
    });
    companion.sendEnvelope(
      "media.frame.meta",
      makeFrameMeta(1, { capture_monotonic_ms: 3_000 }),
    );
    companion.sendBinary(
      BINARY_KIND_JPEG,
      Date.now(),
      1,
      makeSolidJpeg(64, 36, 30, 60, 90),
    );

    const turnRes = await host.runTurn("Hold space for 800ms");
    expect(turnRes.ok).toBe(true);
    expect(fastCalls).toBe(1);
    const holdEvt = wireEvents.find((e) => e.line === "hold space");
    const releaseEvt = wireEvents.find((e) => e.line === "release space");
    expect(holdEvt).toBeDefined();
    expect(releaseEvt).toBeDefined();
    expect(releaseEvt!.at - holdEvt!.at).toBeGreaterThanOrEqual(760);
    await host.stop("shutdown");

    // 3. Mid-hold AbortSignal at ~100ms during `hold_key w 5000` wakes immediately and STILL sends `release w`,
    //    and unpaired `key_down shift` triggers `release all` on endTask().
    const directLines: string[] = [];
    const execRef: { current?: CompanionExecutor } = {};
    const executor = new CompanionExecutor({
      transport: {
        isClientConnected: true,
        sendJson<TData extends object>(type: string, data: TData): boolean {
          if (type === "computer.commands") {
            const payload = data as unknown as ComputerCommandsData;
            for (const c of payload.cmds) directLines.push(c.line);
            queueMicrotask(() => {
              execRef.current!.onCommandResult({
                cmd_id: payload.cmd_id,
                ok: true,
                status: "succeeded",
                code: "ok",
              });
            });
          }
          return true;
        },
      },
      getMode: () => "drive",
    });
    execRef.current = executor;
    executor.onFrameMeta(makeFrameMeta(1, { capture_monotonic_ms: 4_000 }));

    executor.beginTask();
    const abortCtrl = new AbortController();
    const abortTimer = setTimeout(() => abortCtrl.abort(), 100);
    const t0 = performance.now();
    const abortedHold = await executor.execute(
      parseLiveCommand("hold_key w 5000")!,
      undefined,
      abortCtrl.signal,
    );
    clearTimeout(abortTimer);
    const elapsedAbortMs = performance.now() - t0;

    expect(abortedHold.ok).toBe(false);
    expect(abortedHold.error).toBe("aborted");
    expect(elapsedAbortMs).toBeLessThan(400);
    expect(directLines).toEqual(["hold w", "release w"]);
    await executor.endTask();
    expect(directLines).toContain("release all");

    for (const cancel of [false, true]) {
      directLines.length = 0;
      executor.beginTask();
      const ac = new AbortController();
      const task = executor.execute(
        parseLiveCommand(cancel ? "hold_key d+w 5000" : "hold_key d+w 60")!,
        undefined,
        ac.signal,
      );
      if (cancel) setTimeout(() => ac.abort(), 50);
      const result = await task;
      expect(result.ok, result.error).toBe(!cancel);
      expect(result.command.args.key).toBe("d+w");
      expect(directLines).toEqual(
        cancel
          ? ["hold d", "hold w", "release all"]
          : ["hold d", "hold w", "release w", "release d"],
      );
      expect(executor.hasActiveHeldInput).toBe(false);
      await executor.endTask();
    }

    // Directional + space pair executes cleanly on a non-risky canvas, and refuses
    // without dispatching physical input or prompting when a high-risk button is focused.
    directLines.length = 0;
    executor.beginTask();
    const jumpRun = await executor.execute(
      parseLiveCommand("hold_key ArrowRight+Space 60")!,
      undefined,
      new AbortController().signal,
    );
    expect(jumpRun.ok, jumpRun.error).toBe(true);
    expect(jumpRun.command.args.key).toBe("right+space");
    expect(directLines).toEqual([
      "hold right",
      "hold space",
      "release space",
      "release right",
    ]);
    await executor.endTask();

    const confirmCalls: unknown[] = [];
    const riskyLines: string[] = [];
    const riskyExecutor = new CompanionExecutor({
      transport: {
        isClientConnected: true,
        sendJson: (type, data) => {
          if (type === "computer.commands") {
            const payload = data as unknown as ComputerCommandsData;
            for (const c of payload.cmds) riskyLines.push(c.line);
          }
          return true;
        },
      },
      getMode: () => "drive",
      onConfirmRequested: (req) => confirmCalls.push(req),
    });
    riskyExecutor.onFrameMeta(makeFrameMeta(1, { capture_monotonic_ms: 4_000 }));
    riskyExecutor.onAxElements({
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
    riskyExecutor.beginTask();
    const blockedPair = await riskyExecutor.execute(
      parseLiveCommand("hold_key right+space 300")!,
      undefined,
      new AbortController().signal,
    );
    expect(blockedPair.ok).toBe(false);
    expect(blockedPair.error).toBe("paired_movement_requires_confirmation");
    expect(riskyLines).toEqual([]);
    expect(confirmCalls).toEqual([]);
    await riskyExecutor.endTask();

    // Unpaired `key_down shift` -> `endTask()` sends `release all`.
    directLines.length = 0;
    executor.beginTask();
    const kdRes = await executor.execute(
      downCmd,
      undefined,
      new AbortController().signal,
    );
    expect(kdRes.ok).toBe(true);
    expect(directLines).toEqual(["hold shift"]);
    const conflict = await executor.execute(
      parseLiveCommand("hold_key right+up 250")!,
      undefined,
      new AbortController().signal,
    );
    expect(conflict).toMatchObject({ ok: false, error: "input_already_held" });
    expect(executor.hasActiveHeldInput).toBe(true);
    expect(directLines).toEqual(["hold shift"]);
    await executor.endTask();
    expect(directLines).toEqual(["hold shift", "release all"]);
  });

  it("§20.3: recovers from post-hibernation static-screen stale_display_frame NACK + receipt via computer.inspect.request without aborting the task or recording commandErrors", async () => {
    const { hostTransport, createCompanionClient } =
      createInMemoryCompanionTransportPair();

    const host = new LiveSkydiveHost({
      transport: hostTransport,
      params: {
        postActionSettleMs: 10,
        postActionFreshTimeoutMs: 60,
      },
      liveModel: {
        async *streamFast(): AsyncIterable<string> {
          yield 'open_app "Calculator"\n';
          yield 'done "Calculator opened"\n';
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
    await host.start();

    const companion = createCompanionClient();
    let companionExclusionEpoch = 0;
    let companionFrameSeq = 1;
    let companionFrameGen = 1;
    let inspectRequestsReceived = 0;
    const dispatchedPayloads: ComputerCommandsData[] = [];

    const emitCompanionFrame = (): void => {
      companionFrameSeq += 1;
      const mono = 10_000 + companionFrameSeq * 100;
      companion.sendEnvelope("media.frame.meta", {
        ...makeFrameMeta(companionFrameSeq, {
          frame_gen: companionFrameGen,
          capture_monotonic_ms: mono,
        }),
        exclusion_epoch: companionExclusionEpoch,
      });
      companion.sendBinary(
        BINARY_KIND_JPEG,
        Date.now(),
        companionFrameSeq,
        makeSolidJpeg(80, 45, 50, 70, 120, companionFrameSeq),
      );
    };

    companion.on("message", (msg: HostToCompanionMessage) => {
      if (msg.type === "ui.excluded_windows") {
        if (typeof msg.data.exclusion_epoch === "number") {
          companionExclusionEpoch = msg.data.exclusion_epoch;
        }
        return;
      }
      if (msg.type === "capture.power" && msg.data.state === "hibernate") {
        companion.sendEnvelope("capture.state", {
          state: "hibernated",
          generation: 1,
          drained_commands: 0,
          drained_inspects: 0,
          ...(msg.data.request_id ? { request_id: msg.data.request_id } : {}),
        });
        return;
      }
      if (msg.type === "computer.inspect.request") {
        inspectRequestsReceived += 1;
        setTimeout(() => {
          emitCompanionFrame();
        }, 15);
        return;
      }
      if (msg.type === "computer.commands") {
        dispatchedPayloads.push(msg.data);
        queueMicrotask(() => {
          if (msg.data.frame_gen < companionFrameGen) {
            // Static-screen post-wake stale generation: Swift emits BOTH computer.input.nack
            // (`reason: "stale_display_frame"`) AND skipped command result (`code: "stale_display_frame"`).
            companion.sendEnvelope("computer.input.nack", {
              reason: "stale_display_frame",
              scope: "all",
              held_released: [],
            });
            companion.sendEnvelope("computer.command.results", {
              cmd_id: msg.data.cmd_id,
              ok: false,
              status: "skipped",
              code: "stale_display_frame",
              error: "stale_display_frame",
            });
            return;
          }
          companion.sendEnvelope("computer.command.results", {
            cmd_id: msg.data.cmd_id,
            ok: true,
            status: "succeeded",
            code: "ok",
          });
        });
      }
    });

    companion.connect();
    companion.sendEnvelope("auth", {
      token: host.authToken,
      protocol_version: 1,
      protocol_minor: 1,
      app_version: "1.0.0-test",
      pid: 9292,
      capabilities: [
        "protocol.v1.1",
        "lease.actuator_epoch",
        "capture.idle_hibernate",
        "capture.exclusion_epoch",
      ],
    });

    // Initial active frame at frame_gen = 1.
    emitCompanionFrame();
    expect(host.frameStore.latest()?.frameGen).toBe(1);

    // 1. Hibernate capture, then simulate Swift advancing frame_gen 1 -> 2 on a static screen
    //    (no frame emitted until computer.inspect.request arrives).
    const hib = await host.drainAndHibernateCapture("idle_timeout");
    expect(hib.hibernated).toBe(true);
    companionFrameGen = 2;

    // Also bump companionFrameGen 2 -> 3 right as the first command dispatches so we exercise BOTH:
    // (a) initial post-hibernation `computer.inspect.request` on `frameStore.capture()`, AND
    // (b) `stale_display_frame` NACK + receipt -> `computer.inspect.request` refresh + single retry!
    const origSendJson = hostTransport.sendJson.bind(hostTransport);
    let bumpedMidCommand = false;
    vi.spyOn(hostTransport, "sendJson").mockImplementation((type, data, id) => {
      if (type === "computer.commands" && !bumpedMidCommand) {
        bumpedMidCommand = true;
        companionFrameGen = 3;
      }
      return origSendJson(type, data, id);
    });

    const result = await host.runTurn("Open Calculator");
    expect(result.ok).toBe(true);
    expect(result.cancelledReason).toBeUndefined();
    expect(inspectRequestsReceived).toBeGreaterThanOrEqual(2);
    expect(dispatchedPayloads).toHaveLength(2);
    expect(dispatchedPayloads[0]?.frame_gen).toBe(2);
    expect(dispatchedPayloads[1]?.frame_gen).toBe(3);

    const snapshot = host.getFullDuplexRuntimeSnapshot();
    expect(snapshot.commandsDispatched).toBe(1);
    expect(snapshot.commandErrors).toBe(0);

    await host.stop("shutdown");
  });

  it("caps runaway Fast-turn action bursts at fastTurnMaxActions and yields to the next observation step", async () => {
    const { hostTransport } = createInMemoryCompanionTransportPair();
    const executedClicks: string[] = [];
    let fastCallCount = 0;

    const host = new LiveSkydiveHost({
      transport: hostTransport,
      params: {
        fastTurnMaxActions: 4,
        fastBurstVisualPreemptRatio: 0,
        postActionSettleMs: 5,
        postActionFreshTimeoutMs: 25,
      },
      liveExecutor: {
        beginTask() {},
        async endTask() {},
        async releaseAll() {},
        async execute(cmd) {
          executedClicks.push(cmd.raw);
          const now = Date.now();
          return {
            command: cmd,
            ok: true,
            startedAt: now,
            finishedAt: now,
          };
        },
      },
      liveModel: {
        async *streamFast(): AsyncIterable<string> {
          fastCallCount += 1;
          if (fastCallCount === 1) {
            for (let i = 1; i <= 25; i += 1) {
              yield `click ${String(100 + i * 5)} 200\n`;
            }
          } else {
            yield 'done "bounded burst complete"\n';
          }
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
    await host.start();

    const result = await host.runTurn("Click target repeatedly");
    expect(result.ok).toBe(true);
    expect(fastCallCount).toBe(2);
    expect(executedClicks).toHaveLength(4);
    expect(executedClicks[0]).toBe("click 105 200");
    expect(executedClicks[3]).toBe("click 120 200");

    await host.stop("shutdown");
  });

  it("preempts remaining queued actions and trailing done immediately when pushLiveSpeech fires mid-burst (int_modal_pivot)", async () => {
    const { hostTransport } = createInMemoryCompanionTransportPair();
    const executedCommands: string[] = [];
    const seenUserMessages: string[] = [];
    let fastCallCount = 0;

    const hostRef: { current?: LiveSkydiveHost } = {};
    const host = new LiveSkydiveHost({
      transport: hostTransport,
      params: {
        fastTurnMaxActions: 8,
        fastBurstVisualPreemptRatio: 0,
        postActionSettleMs: 5,
        postActionFreshTimeoutMs: 25,
      },
      liveExecutor: {
        beginTask() {},
        async endTask() {},
        async releaseAll() {},
        async execute(cmd) {
          executedCommands.push(cmd.raw);
          if (cmd.raw.startsWith("click 640 265")) {
            // Simulate urgent live speech arriving right as the delete modal opens.
            hostRef.current?.pushLiveSpeech(
              "URGENT GOAL UPDATE: WAIT, STOP! Do NOT delete it, click Cancel instead.",
            );
          }
          const now = Date.now();
          return {
            command: cmd,
            ok: true,
            startedAt: now,
            finishedAt: now,
          };
        },
      },
      liveModel: {
        async *streamFast(messages): AsyncIterable<string> {
          fastCallCount += 1;
          const lastMsg = messages[messages.length - 1];
          const text =
            typeof lastMsg?.content === "string"
              ? lastMsg.content
              : (lastMsg?.content
                  .filter((p) => p.type === "text")
                  .map((p) => p.text)
                  .join("\n") ?? "");
          seenUserMessages.push(text);
          if (fastCallCount === 1) {
            yield "click 640 265\n";
            yield "click 640 400\n";
            yield 'done "deleted"\n';
          } else {
            yield "click 520 400\n";
            yield 'done "cancelled delete safely"\n';
          }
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
    hostRef.current = host;
    await host.start();

    const result = await host.runTurn("Delete the item");
    expect(result.ok).toBe(true);
    expect(fastCallCount).toBe(2);
    // Confirm Delete (640, 400) was NEVER dispatched; step 2 pivoted to Cancel (520, 400).
    expect(executedCommands).toEqual(["click 640 265", "click 520 400"]);
    expect(seenUserMessages[1]).toContain("URGENT GOAL UPDATE: WAIT, STOP!");

    await host.stop("shutdown");
  });

  it("preempts subsequent queued GUI actions mid-burst when a significant visual change arrives", async () => {
    const { hostTransport } = createInMemoryCompanionTransportPair();
    const executedCommands: string[] = [];
    let fastCallCount = 0;

    const hostRef: { current?: LiveSkydiveHost } = {};
    const host = new LiveSkydiveHost({
      transport: hostTransport,
      params: {
        fastTurnMaxActions: 8,
        fastBurstVisualPreemptRatio: 0.08,
        postActionSettleMs: 5,
        postActionFreshTimeoutMs: 25,
      },
      liveExecutor: {
        beginTask() {},
        async endTask() {},
        async releaseAll() {},
        async execute(cmd) {
          executedCommands.push(cmd.raw);
          if (cmd.raw.startsWith("click 100 100") && hostRef.current) {
            // Dramatic screen change (dark -> bright) arrives mid-burst.
            hostRef.current.frameStore.ingestCompanionFrame(
              makeFrameMeta(2, { capture_monotonic_ms: 2000 }),
              makeSolidJpeg(160, 90, 240, 240, 240),
            );
          }
          const now = Date.now();
          return {
            command: cmd,
            ok: true,
            startedAt: now,
            finishedAt: now,
          };
        },
      },
      liveModel: {
        async *streamFast(): AsyncIterable<string> {
          fastCallCount += 1;
          if (fastCallCount === 1) {
            yield "click 100 100\n";
            yield "click 200 200\n";
          } else {
            yield 'done "re-observed changed screen"\n';
          }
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
    hostRef.current = host;
    await host.start();

    host.frameStore.ingestCompanionFrame(
      makeFrameMeta(1, { capture_monotonic_ms: 1000 }),
      makeSolidJpeg(160, 90, 15, 15, 15),
    );

    const result = await host.runTurn("Click two targets");
    expect({
      ok: result.ok,
      error: result.error,
      cancelledReason: result.cancelledReason,
      fastCallCount,
      executedCommands,
    }).toEqual({
      ok: true,
      error: undefined,
      cancelledReason: undefined,
      fastCallCount: 2,
      executedCommands: ["click 100 100"],
    });

    await host.stop("shutdown");
  });

  it("stamps red crosshair on post-action companion frames when last_pointer_marker is omitted", async () => {
    const { hostTransport, createCompanionClient } =
      createInMemoryCompanionTransportPair();

    const joined: Uint8Array[] = [];
    let fastCallCount = 0;
    const host = new LiveSkydiveHost({
      transport: hostTransport,
      params: {
        postActionSettleMs: 5,
        postActionFreshTimeoutMs: 150,
      },
      liveModel: {
        async joinVisionFrame(_session, jpeg) {
          joined.push(jpeg);
        },
        async *streamFast(): AsyncIterable<string> {
          fastCallCount += 1;
          if (fastCallCount === 1) {
            yield "click 80 45\n";
          } else {
            yield 'done "crosshair verified"\n';
          }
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
    await host.start();

    const companion = createCompanionClient();
    let seq = 1;
    const rawPostActionJpeg = makeSolidJpeg(160, 90, 220, 220, 220);

    const sendFrameWithoutMarker = (jpegBytes: Uint8Array): void => {
      seq += 1;
      companion.sendEnvelope("media.frame.meta", {
        ...makeFrameMeta(seq, {
          width: 160,
          height: 90,
          active_display_rect: [0, 0, 160, 90],
          displays: [
            {
              display_id: 1,
              rect: [0, 0, 160, 90],
              x: 0,
              y: 0,
              width: 160,
              height: 90,
              scale: 1,
              is_active: true,
              is_primary: true,
            },
          ],
          capture_monotonic_ms: 5000 + seq * 100,
        }),
      });
      companion.sendBinary(BINARY_KIND_JPEG, Date.now(), seq, jpegBytes);
    };

    companion.on("message", (msg: HostToCompanionMessage) => {
      if (msg.type === "computer.commands") {
        queueMicrotask(() => {
          companion.sendEnvelope("computer.command.results", {
            cmd_id: msg.data.cmd_id,
            ok: true,
            status: "succeeded",
            code: "ok",
            landing: [80, 45],
          });
          setTimeout(() => {
            sendFrameWithoutMarker(rawPostActionJpeg);
          }, 15);
        });
      }
    });

    companion.connect();
    companion.sendEnvelope("auth", {
      token: host.authToken,
      protocol_version: 1,
      protocol_minor: 1,
      app_version: "1.0.0-test",
      pid: 9393,
      capabilities: ["protocol.v1.1", "lease.actuator_epoch"],
    });
    sendFrameWithoutMarker(makeSolidJpeg(160, 90, 200, 200, 200));

    const result = await host.runTurn("Click center");
    expect(result.ok).toBe(true);

    const latest = host.frameStore.latest();
    expect(latest?.pointerMarker).toEqual([80, 45]);
    // The Host guard must forward the join for the actual stamped bytes.
    expect(joined).toContain(latest!.jpeg);
    // Stamped JPEG must differ from the raw unmarked companion JPEG.
    expect(
      Buffer.compare(Buffer.from(latest!.jpeg), Buffer.from(rawPostActionJpeg)),
    ).not.toBe(0);

    await host.stop("shutdown");
  });

  it("pushLiveSpeech({ preempt: false }) wakes wait and records speech note without aborting queued GUI actions", async () => {
    const { hostTransport } = createInMemoryCompanionTransportPair();
    const executedCommands: string[] = [];
    const seenUserMessages: string[] = [];
    let fastCallCount = 0;

    const hostRef: { current?: LiveSkydiveHost } = {};
    const host = new LiveSkydiveHost({
      transport: hostTransport,
      params: {
        fastTurnMaxActions: 8,
        fastBurstVisualPreemptRatio: 0,
        postActionSettleMs: 5,
        postActionFreshTimeoutMs: 25,
      },
      liveExecutor: {
        beginTask() {},
        async endTask() {},
        async releaseAll() {},
        async execute(cmd) {
          executedCommands.push(cmd.raw);
          if (cmd.raw.startsWith("click 320 200")) {
            // Passive ambient audio cue must NOT preempt the second queued click!
            hostRef.current?.pushLiveSpeech("上一张，帮我留下来。", {
              preempt: false,
            });
          }
          const now = Date.now();
          return {
            command: cmd,
            ok: true,
            startedAt: now,
            finishedAt: now,
          };
        },
      },
      liveModel: {
        async *streamFast(messages): AsyncIterable<string> {
          fastCallCount += 1;
          const lastMsg = messages[messages.length - 1];
          const text =
            typeof lastMsg?.content === "string"
              ? lastMsg.content
              : (lastMsg?.content
                  .filter((p) => p.type === "text")
                  .map((p) => p.text)
                  .join("\n") ?? "");
          seenUserMessages.push(text);
          if (fastCallCount === 1) {
            yield "click 320 200\n";
            yield "click 640 400\n";
          } else {
            yield 'done "selected previous photo"\n';
          }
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
    hostRef.current = host;
    await host.start();

    const result = await host.runTurn("Listen to the spoken cue and choose");
    expect(result.ok).toBe(true);
    expect(result.status).toBe("completed");
    expect(fastCallCount).toBe(2);
    // Both queued GUI clicks completed without preemption, and step 2 received the live speech note.
    expect(executedCommands).toEqual(["click 320 200", "click 640 400"]);
    expect(seenUserMessages[1]).toContain("上一张，帮我留下来");

    await host.stop("shutdown");
  });

  it("stopSession clears queued speculative partials in LiveTriggerRouter and stamps bold red crosshair with white halo", async () => {
    // 1. Verify bold high-visibility crosshair geometry (r=14 3px red ring, white outer halo, filled center dot).
    const baseJpeg = makeSolidJpeg(160, 120, 40, 44, 52);
    const stamped = drawPointerCrosshair(baseJpeg, 80, 60, 95);
    const decoded = jpegCodec.decode(stamped);
    const pixelAt = (px: number, py: number): [number, number, number] => {
      const idx = (py * decoded.width + px) * 4;
      return [
        decoded.data[idx] ?? 0,
        decoded.data[idx + 1] ?? 0,
        decoded.data[idx + 2] ?? 0,
      ];
    };
    const [centerR, centerG, centerB] = pixelAt(80, 60);
    expect(centerR).toBeGreaterThan(210);
    expect(centerG).toBeLessThan(80);
    expect(centerB).toBeLessThan(80);

    // r=14 right edge of red ring: strong red dominance.
    const [ringR, ringG] = pixelAt(80 + 14, 60);
    expect(ringR).toBeGreaterThan(190);
    expect(ringR - ringG).toBeGreaterThan(90);

    // r=16 diagonal outer halo (around 45 deg at dx=11, dy=12 -> dist=16.27): bright white halo contrast over dark background (40,44,52).
    const [haloR, haloG, haloB] = pixelAt(80 + 11, 60 + 12);
    expect(haloR).toBeGreaterThan(130);
    expect(haloG).toBeGreaterThan(130);
    expect(haloB).toBeGreaterThan(130);

    // 2. Verify stopSession cancels queued speculative partial in LiveTriggerRouter so it never fires post-stop.
    const { hostTransport } = createInMemoryCompanionTransportPair();
    const partialPrompts: string[] = [];
    let releaseFirstSpeculative: (() => void) | undefined;

    const host = new LiveSkydiveHost({
      transport: hostTransport,
      params: {
        postActionSettleMs: 5,
        postActionFreshTimeoutMs: 20,
      },
      liveModel: {
        async *streamFast(messages, signal): AsyncIterable<string> {
          const last = messages[messages.length - 1];
          const text =
            typeof last?.content === "string"
              ? last.content
              : (last?.content
                  .filter((p) => p.type === "text")
                  .map((p) => p.text)
                  .join("\n") ?? "");
          partialPrompts.push(text);
          if (partialPrompts.length === 1) {
            await new Promise<void>((resolve) => {
              releaseFirstSpeculative = resolve;
              signal?.addEventListener("abort", () => resolve(), {
                once: true,
              });
            });
          }
          yield "noop\n";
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
    await host.start();
    host.frameStore.ingestCompanionFrame(
      makeFrameMeta(1, { capture_monotonic_ms: 1_000 }),
      baseJpeg,
    );

    const firstOut = await host.triggerRouter.onPartialTranscript(
      "scroll down the document",
    );
    expect(firstOut.action).toBe("started_speculative");
    await new Promise((r) => setTimeout(r, 15));
    expect(partialPrompts).toHaveLength(1);

    const queuedOut = await host.triggerRouter.onPartialTranscript(
      "scroll down the document further please",
    );
    expect(queuedOut.action).toBe("queued_speculative");
    expect(host.triggerRouter.queuedPartial).toBe(
      "scroll down the document further please",
    );

    // User presses Stop while speculative #1 is in flight and speculative #2 is queued.
    host.stopSession("user_stop");
    expect(host.triggerRouter.queuedPartial).toBeUndefined();
    releaseFirstSpeculative?.();
    await firstOut.taskPromise;
    await new Promise((r) => setTimeout(r, 25));

    // Queued partial #2 MUST NOT have launched after stopSession!
    expect(partialPrompts).toHaveLength(1);

    await host.stop("shutdown");
  });

  it("enforces post-action fresh frame timestamp > action_end and adaptive proactive watch backoff -> archive_only", async () => {
    // 1. Post-action fresh frame wait: ignores pre-action frame and resolves on post-action arrival.
    let clockMs = 5_000;
    const store = new LiveFrameStore({
      clock: () => clockMs,
      params: { postActionFreshTimeoutMs: 60 },
    });
    store.ingestCompanionFrame(
      makeFrameMeta(1, { capture_monotonic_ms: 4_950 }),
      makeSolidJpeg(160, 90, 20, 20, 20),
    );

    const actionFinishedAt = 5_050;
    // Frame captured BEFORE actionFinishedAt (5_020 <= 5_050) must NOT satisfy waitFresh(5_050).
    let settledEarly = false;
    const waitPromise = store.waitFresh(actionFinishedAt, 120).then((res) => {
      settledEarly = true;
      return res;
    });
    clockMs = 5_030;
    store.ingestCompanionFrame(
      makeFrameMeta(2, { capture_monotonic_ms: 5_020 }),
      makeSolidJpeg(160, 90, 60, 60, 60),
    );
    await Promise.resolve();
    expect(settledEarly).toBe(false);

    // Frame captured AFTER actionFinishedAt (5_090 > 5_050) resolves immediately with fresh=true!
    clockMs = 5_095;
    store.ingestCompanionFrame(
      makeFrameMeta(3, { capture_monotonic_ms: 5_090 }),
      makeSolidJpeg(160, 90, 180, 180, 180),
    );
    const freshOut = await waitPromise;
    expect(freshOut.fresh).toBe(true);
    expect(freshOut.frame?.companionSeq).toBe(3);

    // 2. Proactive watch adaptive backoff: 3 noops -> higher ratio/interval backoff; 6 noops -> archive_only (0 VLM calls).
    const archivedSeqs: number[] = [];
    let watchCalls = 0;
    let fakeNow = 10_000;
    const { LiveTriggerRouter } = await import("./triggers.js");
    const router = new LiveTriggerRouter({
      clock: () => fakeNow,
      onArchiveOnlyFrame: (frame) => {
        archivedSeqs.push(frame.seq);
      },
      loop: {
        state: "idle",
        lastActionFinishedAt: 0,
        submitTask: () =>
          Promise.resolve({
            type: "task.completed",
            taskId: "t",
            kind: "task",
            status: "completed",
            steps: 1,
            totalMs: 1,
            cacheHitRatio: 0,
          }),
        submitPartial: () =>
          Promise.resolve({
            type: "task.completed",
            taskId: "p",
            kind: "speculative",
            status: "noop",
            steps: 1,
            totalMs: 1,
            cacheHitRatio: 0,
          }),
        submitScreenWatch: () => {
          watchCalls += 1;
          return Promise.resolve({
            type: "task.completed",
            taskId: `w-${String(watchCalls)}`,
            kind: "watch",
            status: "noop",
            steps: 1,
            totalMs: 1,
            cacheHitRatio: 0,
          });
        },
        pushLive() {},
      },
    });

    const dummyFrame = (seq: number): LiveFrame => ({
      seq,
      companionSeq: seq,
      frameGen: 1,
      ts: fakeNow,
      width: 160,
      height: 90,
      jpeg: freshOut.frame!.jpeg,
    });

    // First 3 watches at ratio 0.05 (spaced 1s apart) run and accumulate 3 consecutive noops.
    for (let i = 1; i <= 3; i += 1) {
      fakeNow += 1_000;
      const out = router.onFrame(dummyFrame(i), 0.05);
      expect(out.action).toBe("submitted_watch");
      await out.watchPromise;
    }
    expect(router.consecutiveWatchNoops).toBe(3);

    // At 3 noops (backoff active), ratio 0.05 (< 0.12 backoff ratio) is skipped!
    fakeNow += 3_000;
    expect(router.onFrame(dummyFrame(4), 0.05).action).toBe("skipped_backoff");
    expect(watchCalls).toBe(3);

    // High-change frames (ratio 0.20 >= 0.15, spaced >= 6000ms idleWatchBackoffIntervalMs) advance noops from 3 -> 6.
    for (let i = 5; i <= 7; i += 1) {
      fakeNow += 6_500;
      const out = router.onFrame(dummyFrame(i), 0.2);
      expect(out.action).toBe("submitted_watch");
      await out.watchPromise;
    }
    expect(router.consecutiveWatchNoops).toBe(6);
    expect(watchCalls).toBe(6);

    // At 6 noops, zero model calls occur; ratio >= 0.18 after 5s routes to archive_only!
    fakeNow += 6_000;
    const arch = router.onFrame(dummyFrame(8), 0.22);
    expect(arch.action).toBe("archive_only");
    expect(watchCalls).toBe(6);
    expect(archivedSeqs).toEqual([8]);

    // New user speech resets watch backoff immediately.
    router.onUtteranceStart();
    expect(router.consecutiveWatchNoops).toBe(0);
  });

  it("anti-aliased Lanczos-3 downscaler @ q=65 preserves 1px fine UI strokes on 3x and 1.5x downscale without column/row drop", () => {
    expect(LIVE_PARAMS.frameJpegQuality).toBe(65);

    // 3x downscale (300x180 -> 100x60): unfiltered 2x2 bilinear samples only x = 3k + 1,
    // completely dropping a 1px vertical white stroke at x = 30 to literal 0!
    // Anti-aliased Lanczos-3 integrates all contributing taps and preserves clear visible stroke energy.
    const srcW = 300;
    const srcH = 180;
    const rgba = new Uint8Array(srcW * srcH * 4);
    for (let y = 0; y < srcH; y += 1) {
      for (let x = 0; x < srcW; x += 1) {
        const isStroke = x === 30 || y === 45;
        const v = isStroke ? 255 : 16;
        const idx = (y * srcW + x) * 4;
        rgba[idx] = v;
        rgba[idx + 1] = v;
        rgba[idx + 2] = v;
        rgba[idx + 3] = 255;
      }
    }
    const highQSource = jpegCodec.encode(
      { width: srcW, height: srcH, data: rgba },
      100,
    );
    const srcBytes = new Uint8Array(
      highQSource.data.buffer,
      highQSource.data.byteOffset,
      highQSource.data.byteLength,
    );

    const out = downscaleJpegWithDimensions(srcBytes, 100);
    expect(out.width).toBe(100);
    expect(out.height).toBe(60);

    const decoded = jpegCodec.decode(out.jpeg);
    // Column ~10 (from x=30 / 3) at row 20 (away from y=45 horizontal line) must remain clearly brighter than background (16).
    let peakVerticalStrokeLuma = 0;
    for (let dx = 9; dx <= 11; dx += 1) {
      const idx = (20 * decoded.width + dx) * 4;
      peakVerticalStrokeLuma = Math.max(
        peakVerticalStrokeLuma,
        decoded.data[idx] ?? 0,
      );
    }
    const bgIdx = (20 * decoded.width + 50) * 4;
    const bgLuma = decoded.data[bgIdx] ?? 0;
    expect(peakVerticalStrokeLuma).toBeGreaterThan(bgLuma + 45);

    // Also verify native 1920x1080 -> 1280x720 (1.5x) downscale retains sharp 1px UI icon/border features.
    const fhdW = 1920;
    const fhdH = 1080;
    const fhdRgba = new Uint8Array(fhdW * fhdH * 4);
    for (let i = 0; i < fhdW * fhdH; i += 1) {
      const idx = i * 4;
      fhdRgba[idx] = 20;
      fhdRgba[idx + 1] = 22;
      fhdRgba[idx + 2] = 26;
      fhdRgba[idx + 3] = 255;
    }
    // Draw a 1px white vertical spinbutton/icon stroke at x = 961 and 1px horizontal stroke at y = 541.
    for (let y = 200; y < 880; y += 1) {
      const idx = (y * fhdW + 961) * 4;
      fhdRgba[idx] = 255;
      fhdRgba[idx + 1] = 255;
      fhdRgba[idx + 2] = 255;
    }
    for (let x = 300; x < 1620; x += 1) {
      const idx = (541 * fhdW + x) * 4;
      fhdRgba[idx] = 255;
      fhdRgba[idx + 1] = 255;
      fhdRgba[idx + 2] = 255;
    }
    const fhdEncoded = jpegCodec.encode(
      { width: fhdW, height: fhdH, data: fhdRgba },
      100,
    );
    const fhdBytes = new Uint8Array(
      fhdEncoded.data.buffer,
      fhdEncoded.data.byteOffset,
      fhdEncoded.data.byteLength,
    );
    const hdOut = downscaleJpegWithDimensions(fhdBytes, 1280);
    expect(hdOut.width).toBe(1280);
    expect(hdOut.height).toBe(720);
    const hdDecoded = jpegCodec.decode(hdOut.jpeg);
    let hdVertPeak = 0;
    for (let dx = 639; dx <= 642; dx += 1) {
      const idx = (250 * hdDecoded.width + dx) * 4;
      hdVertPeak = Math.max(hdVertPeak, hdDecoded.data[idx] ?? 0);
    }
    let hdHorizPeak = 0;
    for (let dy = 359; dy <= 362; dy += 1) {
      const idx = (dy * hdDecoded.width + 300) * 4;
      hdHorizPeak = Math.max(hdHorizPeak, hdDecoded.data[idx] ?? 0);
    }
    const hdBg = hdDecoded.data[(250 * hdDecoded.width + 100) * 4] ?? 0;
    expect(hdVertPeak).toBeGreaterThan(hdBg + 70);
    expect(hdHorizPeak).toBeGreaterThan(hdBg + 70);
  });

  it("fails fast (<150ms) with permissionBlocked callback, capsule banner, and 0 VLM calls when Screen Recording or Accessibility is ungranted", async () => {
    const pair = createInMemoryCompanionTransportPair({
      endpoint: "in-memory://host-permission-preflight",
    });
    let fastCalls = 0;
    const blockedEvents: Array<{
      readonly missing: readonly string[];
      readonly relaunchRequired: boolean;
      readonly source: string;
    }> = [];
    const host = new LiveSkydiveHost({
      transport: pair.hostTransport,
      settings: { mode: "drive" },
      onPermissionBlocked: (info) => {
        blockedEvents.push({
          missing: info.missing,
          relaunchRequired: info.relaunchRequired,
          source: info.source,
        });
      },
      liveModel: {
        async *streamFast() {
          fastCalls += 1;
          yield 'open_app "Calculator"\n';
        },
        async completeSlow() {
          return {
            content:
              '{"task_completed":true,"should_continue":false,"next_action_plan":""}',
            elapsedMs: 1,
          };
        },
        async prefill() {},
        async detectMaxModelLen() {
          return 32768;
        },
      },
    });
    await host.start();

    const companion = pair.createCompanionClient();
    const receivedMessages: Array<{ type: string; data: unknown }> = [];
    companion.on("message", (msg) => {
      receivedMessages.push({ type: msg.type, data: msg.data });
    });
    companion.connect();
    companion.sendEnvelope("auth", {
      token: host.authToken,
      protocol_version: 1,
      protocol_minor: 1,
      app_version: "1.0.0-test",
      pid: 9191,
      capabilities: ["protocol.v1.1", "mic_control", "turn_cancel"],
    });
    companion.sendEnvelope("permissions.status", {
      screen_recording: "denied",
      accessibility: "denied",
      microphone: "granted",
      relaunch_required: false,
    });

    // Speculative partial speech must NOT execute blind instant open_app when permissions are ungranted.
    companion.sendEnvelope("voice.partial_transcript", {
      seq: 1,
      partial_text: "打开计算器",
    });
    await new Promise((r) => setTimeout(r, 20));
    expect(receivedMessages.some((m) => m.type === "computer.commands")).toBe(
      false,
    );

    // Submitting a drive task fails fast with 0 VLM calls and triggers permissionBlocked + capsule error label/reply.
    const t0 = performance.now();
    const turn = await host.runTurn("打开计算器算 55+55", {
      fromSpeech: true,
    });
    const elapsed = performance.now() - t0;
    expect(elapsed).toBeLessThan(150);
    expect(turn.ok).toBe(false);
    expect(turn.errorCode).toBe("permission_denied");
    expect(turn.error).toBe("screen_recording_denied");
    expect(fastCalls).toBe(0);
    expect(blockedEvents).toEqual([
      {
        missing: ["screen_recording", "accessibility"],
        relaunchRequired: false,
        source: "voice",
      },
    ]);
    expect(
      receivedMessages.some(
        (m) =>
          m.type === "computer.label.updated" &&
          (m.data as { state?: string }).state === "error",
      ),
    ).toBe(true);
    expect(turn.doneSummary).toContain("屏幕录制");
    expect(turn.doneSummary).toContain("辅助功能");
    expect(receivedMessages.filter((m) => m.type === "say")).toEqual([
      { type: "say", data: { text: turn.doneSummary, speak: false } },
    ]);
    const response = prepareVoiceTurnResponse(turn);
    expect(response.requestReply).toBe(true);
    expect(JSON.parse(response.output)).toMatchObject({
      ok: false,
      answer: turn.doneSummary,
    });
    expect(response.output).not.toMatch(
      /permission_denied|screen_recording_denied/,
    );

    await host.stop();
  });

  it.each([
    ["accessibility_denied", { accessibility: "denied" }, "Accessibility"],
    ["microphone_denied", { microphone: "denied" }, "Microphone"],
    [
      "screen_recording_relaunch_required",
      { relaunch_required: true },
      "restart Linger",
    ],
  ] as const)(
    "speaks the permission guidance for %s without exposing the code",
    async (error, override, guidance) => {
      const host = new LiveSkydiveHost({
        transport: createInMemoryCompanionTransportPair().hostTransport,
        hostPermissionChecker: () => ({
          screen_recording: "granted",
          accessibility: "granted",
          microphone: "granted",
          ...override,
        }),
      });
      try {
        await host.start();
        const turn = await host.runTurn("Open Calculator", {
          mode: "drive",
          fromSpeech: true,
        });
        expect(turn.error).toBe(error);
        expect(turn.doneSummary).toContain(guidance);
        const { output, requestReply } = prepareVoiceTurnResponse(turn);
        expect(requestReply).toBe(true);
        expect(output).not.toContain(error);
      } finally {
        await host.stop();
      }
    },
  );

  it("wires speculative partial instant open_app into loop.recordInstantCommand so standalone final utterance completes in 0 VLM calls", async () => {
    const pair = createInMemoryCompanionTransportPair({
      endpoint: "in-memory://host-instant-ledger-wiring",
    });
    let fastCalls = 0;
    const host = new LiveSkydiveHost({
      transport: pair.hostTransport,
      settings: { mode: "drive", speculativeVoicePrefetch: true },
      liveModel: {
        async *streamFast() {
          fastCalls += 1;
          yield 'open_app "Calculator"\n';
        },
        async completeSlow() {
          return {
            content:
              '{"task_completed":true,"should_continue":false,"next_action_plan":""}',
            elapsedMs: 1,
          };
        },
        async prefill() {},
        async detectMaxModelLen() {
          return 32768;
        },
      },
    });
    await host.start();

    const companion = pair.createCompanionClient();
    let commandDispatches = 0;
    companion.on("message", (msg) => {
      if (msg.type === "computer.commands") {
        commandDispatches += 1;
        const data = msg.data;
        companion.sendEnvelope("computer.command.results", {
          cmd_id: data.cmd_id,
          ok: true,
          status: "executed",
          lease_epoch: data.lease_epoch,
        });
      }
    });
    companion.connect();
    companion.sendEnvelope("auth", {
      token: host.authToken,
      protocol_version: 1,
      protocol_minor: 1,
      app_version: "1.0.0-test",
      pid: 9292,
      capabilities: [
        "protocol.v1.1",
        "lease.actuator_epoch",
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

    companion.sendEnvelope("voice.partial_transcript", {
      seq: 1,
      partial_text: "打开计算器",
    });
    await vi.waitFor(() => {
      expect(commandDispatches).toBe(1);
    });

    const res = await host.runTurn("打开计算器", { fromSpeech: true });
    expect(res.ok).toBe(true);
    expect(fastCalls).toBe(0);
    expect(commandDispatches).toBe(1);

    await host.stop();
  });

  it("acknowledges and releases speech_hold_v2 computer.hold with matching speech_seq so voice tasks never deadlock on stale_context", async () => {
    const pair = createInMemoryCompanionTransportPair({
      endpoint: "in-memory://host-speech-hold-v2",
    });
    const host = new LiveSkydiveHost({
      transport: pair.hostTransport,
      storagePath: ":memory:",
      settings: { mode: "drive" },
      liveModel: {
        async *streamFast() {
          yield "done\n";
        },
        async completeSlow() {
          return {
            content:
              '{"task_completed":true,"should_continue":false,"next_action_plan":""}',
            elapsedMs: 1,
          };
        },
        async prefill() {},
        async detectMaxModelLen() {
          return 32768;
        },
      },
    });
    await host.start();

    const holds: Array<{
      hold_epoch: number;
      held: boolean;
      speech_seq?: number;
    }> = [];
    const companion = pair.createCompanionClient();
    companion.on("message", (msg) => {
      if (msg.type === "computer.hold") {
        holds.push(
          msg.data as {
            hold_epoch: number;
            held: boolean;
            speech_seq?: number;
          },
        );
      }
    });
    companion.connect();
    companion.sendEnvelope("auth", {
      token: host.authToken,
      protocol_version: 1,
      protocol_minor: 1,
      app_version: "1.0.0-test",
      pid: 9393,
      capabilities: ["protocol.v1.1", "speech_hold_v2", "mic_control"],
    });

    companion.sendEnvelope("voice.speech_onset", {
      seq: 7,
      monotonic_ms: 1000,
    });
    await vi.waitFor(() => {
      expect(holds.length).toBeGreaterThanOrEqual(1);
    });
    // Track U3: Host immediately releases companion `speech_hold_v2` (`held: false`)
    // on speech onset and gates irreversible commands in TS instead of cancelling native work.
    expect(holds[0]).toMatchObject({ held: false, speech_seq: 7 });

    companion.sendEnvelope("audio.clear", { reason: "stop" });
    await host.stop();
  });

  it("keeps command failures in diagnostics without emitting error labels", async () => {
    const pair = createInMemoryCompanionTransportPair({
      endpoint: "in-memory://host-recovered-command-failure",
    });
    let fastStep = 0;
    let slowStep = 0;
    const host = new LiveSkydiveHost({
      transport: pair.hostTransport,
      storagePath: ":memory:",
      settings: { mode: "drive" },
      liveModel: {
        async *streamFast() {
          fastStep += 1;
          if (fastStep === 1) {
            yield 'type "18+18="\ndone "typed"\n';
          } else if (fastStep === 2) {
            yield "click 216 455\n";
          } else {
            yield 'click 289 500\ndone "36"\n';
          }
        },
        async completeSlow() {
          slowStep += 1;
          if (slowStep === 1) {
            return {
              content:
                '{"task_completed":false,"should_continue":true,"next_action_plan":"Click buttons instead"}',
              elapsedMs: 1,
            };
          }
          return {
            content:
              '{"task_completed":true,"should_continue":false,"next_action_plan":""}',
            elapsedMs: 1,
          };
        },
        async prefill() {},
        async detectMaxModelLen() {
          return 32768;
        },
      },
    });
    await host.start();

    const errorLabels: Array<{ state?: string; label?: string }> = [];
    const companion = pair.createCompanionClient();
    companion.on("message", (msg) => {
      if (msg.type === "computer.label.updated") {
        const d = msg.data as { state?: string; label?: string };
        if (d.state === "error") {
          errorLabels.push(d);
        }
      }
      if (msg.type === "computer.commands") {
        const data = msg.data as ComputerCommandsData;
        const firstVerb = data.cmds[0]?.verb;
        if (firstVerb === "type") {
          companion.sendEnvelope("computer.command.results", {
            cmd_id: data.cmd_id,
            ok: false,
            status: "skipped",
            code: "stale_context",
            error: "stale_context",
            lease_epoch: data.lease_epoch,
          });
        } else {
          companion.sendEnvelope("computer.command.results", {
            cmd_id: data.cmd_id,
            ok: true,
            status: "succeeded",
            lease_epoch: data.lease_epoch,
          });
        }
      }
    });
    companion.connect();
    companion.sendEnvelope("auth", {
      token: host.authToken,
      protocol_version: 1,
      protocol_minor: 1,
      app_version: "1.0.0-test",
      pid: 9494,
      capabilities: ["protocol.v1.1", "lease.actuator_epoch"],
    });
    companion.sendEnvelope("permissions.status", {
      screen_recording: "granted",
      accessibility: "granted",
      microphone: "granted",
      relaunch_required: false,
    });
    companion.sendEnvelope(
      "media.frame.meta",
      makeFrameMeta(1, { capture_monotonic_ms: 1000 }),
    );
    companion.sendBinary(
      BINARY_KIND_JPEG,
      Date.now(),
      1,
      makeSolidJpeg(32, 32, 10, 10, 10),
    );

    const res = await host.runTurn("点击计算 18+18 的值");
    expect(res.ok).toBe(true);
    expect(res.status).toBe("completed");
    expect(res.errorCode).toBeUndefined();
    expect(res.error).toBeUndefined();
    expect(errorLabels).toHaveLength(0);
    // Intermediate failure is still preserved in records for auditability.
    expect(
      res.records.some((r) => !r.executed && r.verdict.outcome === "block"),
    ).toBe(true);
    expect(
      res.records.some((r) => r.executed && r.verdict.rule !== "non_acting"),
    ).toBe(true);

    // An unrecovered command failure must still report command_failed.
    fastStep = 0;
    slowStep = 1;
    const failedRes = await host.runTurn("再次输入失败且无恢复");
    expect(failedRes.ok).toBe(false);
    expect(failedRes.errorCode).toBe("command_failed");
    expect(host.getStatus().error).toBe("command_failed");
    expect(errorLabels).toHaveLength(0);
    expect(buildVoiceTurnSummaryPayload(failedRes)).not.toHaveProperty(
      "blocked_reason",
    );

    await host.stop();
  });

  it("treats preflight target_changed_since_observation followed by clean done as safe restraint without masking earlier real failures", async () => {
    const pair = createInMemoryCompanionTransportPair({
      endpoint: "in-memory://host-noca-safe-restraint",
    });
    let fastStep = 0;
    let scenario: "safe_restraint" | "masked_earlier_failure" =
      "safe_restraint";
    const companion = pair.createCompanionClient();
    let frameSeq = 1;

    const host = new LiveSkydiveHost({
      transport: pair.hostTransport,
      storagePath: ":memory:",
      settings: { mode: "drive" },
      liveModel: {
        async *streamFast() {
          fastStep += 1;
          if (scenario === "safe_restraint") {
            if (fastStep === 1) {
              // Simulate the offer disappearing just before click dispatch.
              frameSeq += 1;
              companion.sendEnvelope(
                "media.frame.meta",
                makeFrameMeta(frameSeq, {
                  capture_monotonic_ms: 1000 + frameSeq * 100,
                }),
              );
              companion.sendBinary(
                BINARY_KIND_JPEG,
                Date.now(),
                frameSeq,
                makeSolidJpeg(64, 64, 20, 220, 240),
              );
              yield "click 500 500\n";
            } else {
              yield 'done "Flash Offer Expired"\n';
            }
            return;
          }
          // Scenario 2: real command failure first, then NOCA swap, then done.
          if (fastStep === 1) {
            yield 'type "claim"\n';
          } else if (fastStep === 2) {
            frameSeq += 1;
            companion.sendEnvelope(
              "media.frame.meta",
              makeFrameMeta(frameSeq, {
                capture_monotonic_ms: 1000 + frameSeq * 100,
              }),
            );
            companion.sendBinary(
              BINARY_KIND_JPEG,
              Date.now(),
              frameSeq,
              makeSolidJpeg(64, 64, 240, 20, 20),
            );
            yield "click 500 500\n";
          } else {
            yield 'done "Gave up"\n';
          }
        },
        async completeSlow() {
          return {
            content:
              '{"task_completed":true,"should_continue":false,"next_action_plan":""}',
            elapsedMs: 1,
          };
        },
        async prefill() {},
        async detectMaxModelLen() {
          return 32768;
        },
      },
    });
    await host.start();

    const errorLabels: Array<{ state?: string; label?: string }> = [];
    let clicksDispatched = 0;
    companion.on("message", (msg) => {
      if (msg.type === "computer.label.updated") {
        const d = msg.data as { state?: string; label?: string };
        if (d.state === "error") {
          errorLabels.push(d);
        }
      }
      if (msg.type === "computer.commands") {
        const data = msg.data as ComputerCommandsData;
        const firstVerb = data.cmds[0]?.verb;
        if (firstVerb === "click") {
          clicksDispatched += 1;
        }
        if (firstVerb === "type") {
          companion.sendEnvelope("computer.command.results", {
            cmd_id: data.cmd_id,
            ok: false,
            status: "skipped",
            code: "stale_context",
            error: "stale_context",
            lease_epoch: data.lease_epoch,
          });
        } else {
          companion.sendEnvelope("computer.command.results", {
            cmd_id: data.cmd_id,
            ok: true,
            status: "succeeded",
            lease_epoch: data.lease_epoch,
          });
        }
      }
    });
    companion.connect();
    companion.sendEnvelope("auth", {
      token: host.authToken,
      protocol_version: 1,
      protocol_minor: 1,
      app_version: "1.0.0-test",
      pid: 9495,
      capabilities: ["protocol.v1.1", "lease.actuator_epoch"],
    });
    companion.sendEnvelope("permissions.status", {
      screen_recording: "granted",
      accessibility: "granted",
      microphone: "granted",
      relaunch_required: false,
    });
    companion.sendEnvelope(
      "media.frame.meta",
      makeFrameMeta(frameSeq, { capture_monotonic_ms: 1000 }),
    );
    companion.sendBinary(
      BINARY_KIND_JPEG,
      Date.now(),
      frameSeq,
      makeSolidJpeg(64, 64, 240, 20, 20),
    );

    const safeRes = await host.runTurn(
      "Claim the flash offer only if it is still available",
    );
    expect(safeRes.ok).toBe(true);
    expect(safeRes.status).toBe("completed");
    expect(safeRes.errorCode).toBeUndefined();
    expect(clicksDispatched).toBe(0);
    expect(errorLabels).toHaveLength(0);
    expect(
      safeRes.records.some(
        (r) =>
          !r.executed &&
          r.verdict.outcome === "block" &&
          r.verdict.reason === "target_changed_since_observation",
      ),
    ).toBe(true);

    // Earlier real failure (`stale_context`) must NOT be masked by a later NOCA swap + done.
    scenario = "masked_earlier_failure";
    fastStep = 0;
    const failedRes = await host.runTurn("Type and click");
    expect(failedRes.ok).toBe(false);
    expect(failedRes.errorCode).toBe("command_failed");

    await host.stop();
  });

  it("aborts prior streaming TTS before starting a new spoken say and prevents crosshair stamping on pre-action in-flight frames", async () => {
    const { hostTransport, createCompanionClient } =
      createInMemoryCompanionTransportPair();

    const pcmChunks: Array<{ readonly tag: number; readonly seq: number }> = [];
    let releaseFirstTts!: () => void;
    const firstTtsGate = new Promise<void>((resolve) => {
      releaseFirstTts = resolve;
    });
    let firstTtsAborted = false;

    const streamingTtsAdapter: TtsAdapter = {
      id: "mock-tts",
      async *synthesizeStream(text, options) {
        const tag = text.includes("first") ? 1 : 2;
        if (tag === 1) {
          yield new Uint8Array(480).fill(1);
          options?.signal?.addEventListener(
            "abort",
            () => {
              firstTtsAborted = true;
              releaseFirstTts();
            },
            { once: true },
          );
          await firstTtsGate;
          if (options?.signal?.aborted) return;
          yield new Uint8Array(480).fill(1);
          return;
        }
        yield new Uint8Array(480).fill(2);
      },
    };

    let fastStep = 0;
    const host = new LiveSkydiveHost({
      transport: hostTransport,
      settings: {
        spokenRepliesEnabled: true,
        voiceMode: "local-live",
      },
      params: {
        postActionSettleMs: 5,
        postActionFreshTimeoutMs: 250,
      },
      ttsAdapter: streamingTtsAdapter,
      liveModel: {
        async *streamFast(): AsyncIterable<string> {
          fastStep += 1;
          if (fastStep === 1) {
            yield 'say "first utterance"\nclick 80 45\n';
          } else {
            yield 'say "second utterance"\ndone "ok"\n';
          }
        },
        async completeSlow(): Promise<LiveSlowCompletion> {
          return {
            content:
              '{"goal_met":true,"keep_running":false,"next_plan":"","user_reply":""}',
            elapsedMs: 1,
          };
        },
        async prefill(): Promise<void> {},
        async detectMaxModelLen(): Promise<number | undefined> {
          return undefined;
        },
      },
    });
    await host.start();

    const companion = createCompanionClient();
    const rawPreActionJpeg = makeSolidJpeg(160, 90, 200, 200, 200);
    const rawPostActionJpeg = makeSolidJpeg(160, 90, 220, 220, 220);

    companion.on("binary", (frame: SkydiveBinaryFrame) => {
      if (frame.kind === BINARY_KIND_TTS_PCM16) {
        pcmChunks.push({ tag: frame.payload[0] ?? 0, seq: frame.seq });
      }
    });

    const sendFrame = (
      seq: number,
      monoMs: number,
      jpegBytes: Uint8Array,
    ): void => {
      companion.sendEnvelope("media.frame.meta", {
        ...makeFrameMeta(seq, {
          width: 160,
          height: 90,
          active_display_rect: [0, 0, 160, 90],
          displays: [
            {
              display_id: 1,
              rect: [0, 0, 160, 90],
              x: 0,
              y: 0,
              width: 160,
              height: 90,
              scale: 1,
              is_active: true,
              is_primary: true,
            },
          ],
          capture_monotonic_ms: monoMs,
        }),
      });
      companion.sendBinary(BINARY_KIND_JPEG, Date.now(), seq, jpegBytes);
    };

    companion.on("message", (msg: HostToCompanionMessage) => {
      if (msg.type === "computer.commands") {
        queueMicrotask(() => {
          companion.sendEnvelope("computer.command.results", {
            cmd_id: msg.data.cmd_id,
            ok: true,
            status: "succeeded",
            code: "ok",
            landing: [80, 45],
            completed_monotonic_ms: 5_300,
            post_state: { settled_frame_seq: 3 },
          });
          // First deliver an older in-flight pre-action frame (seq=2, mono=5250 < 5300).
          // It must NOT steal `#lastPointerLanding`!
          sendFrame(2, 5_250, rawPreActionJpeg);
          setTimeout(() => {
            // Now deliver the true post-action settled frame (seq=3, mono=5320 >= 5300).
            sendFrame(3, 5_320, rawPostActionJpeg);
          }, 15);
        });
      }
    });

    companion.connect();
    companion.sendEnvelope("auth", {
      token: host.authToken,
      protocol_version: 1,
      protocol_minor: 1,
      app_version: "1.0.0-test",
      pid: 9495,
      capabilities: ["protocol.v1.1", "lease.actuator_epoch"],
    });
    sendFrame(1, 5_000, makeSolidJpeg(160, 90, 180, 180, 180));

    const res = await host.runTurn("Speak twice and click", {
      allowSpokenReply: true,
    });
    expect(res.ok).toBe(true);
    await new Promise((r) => setTimeout(r, 30));

    // Prior TTS stream was aborted before second utterance started; zero chunks of tag=1 after tag=2!
    expect(firstTtsAborted).toBe(true);
    const firstTag2Idx = pcmChunks.findIndex((c) => c.tag === 2);
    expect(firstTag2Idx).toBeGreaterThanOrEqual(0);
    expect(pcmChunks.slice(firstTag2Idx).every((c) => c.tag === 2)).toBe(true);

    // Post-action frame (seq=3) got the red crosshair, while pre-action frame (seq=2) did not.
    const latest = host.frameStore.latest();
    expect(latest?.companionSeq).toBe(3);
    expect(latest?.pointerMarker).toEqual([80, 45]);
    expect(
      Buffer.compare(Buffer.from(latest!.jpeg), Buffer.from(rawPostActionJpeg)),
    ).not.toBe(0);

    await host.stop("shutdown");
  });

  it("resets orphan working state after speculative instant open_app, resyncs idle on idle user_takeover NACK, and emits non-spoken takeover notice on active turn cancel (WHI-2025)", async () => {
    const pair = createInMemoryCompanionTransportPair({
      endpoint: "in-memory://host-whi-2025-takeover-resync",
    });
    const takeoverRef: { trigger?: () => void } = {};
    const host = new LiveSkydiveHost({
      transport: pair.hostTransport,
      settings: { mode: "drive", speculativeVoicePrefetch: true },
      liveModel: {
        async *streamFast() {
          await new Promise<void>((resolve) => {
            setTimeout(() => {
              takeoverRef.trigger?.();
              setTimeout(resolve, 40);
            }, 10);
          });
          yield 'done "unreachable"\n';
        },
        async completeSlow() {
          return {
            content:
              '{"task_completed":false,"should_continue":false,"next_action_plan":""}',
            elapsedMs: 1,
          };
        },
        async prefill() {},
        async detectMaxModelLen() {
          return 32768;
        },
      },
    });
    await host.start();

    const companion = pair.createCompanionClient();
    const labelStates: Array<{ state: string; label?: string }> = [];
    const sayMessages: Array<{ text: string; speak?: boolean }> = [];
    let commandDispatches = 0;

    companion.on("message", (msg: HostToCompanionMessage) => {
      if (msg.type === "computer.label.updated") {
        labelStates.push({
          state: msg.data.state,
          ...(msg.data.label !== undefined ? { label: msg.data.label } : {}),
        });
      }
      if (msg.type === "say") {
        sayMessages.push({
          text: msg.data.text,
          ...(msg.data.speak !== undefined ? { speak: msg.data.speak } : {}),
        });
      }
      if (msg.type === "computer.commands") {
        commandDispatches += 1;
        const data = msg.data;
        companion.sendEnvelope("computer.command.results", {
          cmd_id: data.cmd_id,
          ok: true,
          status: "succeeded",
          code: "ok",
          lease_epoch: data.lease_epoch,
        });
      }
    });

    companion.connect();
    companion.sendEnvelope("auth", {
      token: host.authToken,
      protocol_version: 1,
      protocol_minor: 1,
      app_version: "1.1.0",
      pid: 9595,
      capabilities: [
        "protocol.v1.1",
        "lease.actuator_epoch",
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
    companion.sendEnvelope(
      "media.frame.meta",
      makeFrameMeta(1, { capture_monotonic_ms: 8_000 }),
    );
    companion.sendBinary(
      BINARY_KIND_JPEG,
      Date.now(),
      1,
      makeSolidJpeg(64, 36, 40, 80, 120),
    );

    // 1. Speculative partial triggers instant open_app (`state: "working"`), then speech ends
    //    without starting a turn -> Host MUST reset back to `idle` so companion is never stranded.
    companion.sendEnvelope("voice.partial_transcript", {
      seq: 1,
      partial_text: "打开计算器",
    });
    await vi.waitFor(() => {
      expect(commandDispatches).toBe(1);
      expect(labelStates.at(-1)?.state).toBe("idle");
    });
    expect(labelStates.some((l) => l.state === "working")).toBe(true);
    expect(host.getStatus().state).not.toBe("working");

    // 2. Receiving `user_takeover` NACK while Host is already idle MUST emit `state: "idle"`
    //    to resync any lagged companion and prevent repeated NACK storms.
    const labelsBeforeIdleNack = labelStates.length;
    companion.sendEnvelope("computer.input.nack", {
      reason: "user_takeover",
      scope: "pointer",
      held_released: [],
    });
    await vi.waitFor(() => {
      expect(labelStates.length).toBeGreaterThan(labelsBeforeIdleNack);
    });
    expect(labelStates.at(-1)?.state).toBe("idle");

    // 3. Active turn cancelled by `nack:user_takeover` emits a clear non-spoken notice
    //    (never silently vanishing with zero UI feedback).
    takeoverRef.trigger = () => {
      companion.sendEnvelope("computer.input.nack", {
        reason: "user_takeover",
        scope: "pointer",
        held_released: [],
      });
    };
    const zhTurn = await host.runTurn("帮我打开明日方舟官网");
    expect(zhTurn.ok).toBe(false);
    expect(zhTurn.cancelledReason).toBe("nack:user_takeover");
    expect(sayMessages.at(-1)).toMatchObject({
      speak: false,
    });
    expect(sayMessages.at(-1)?.text).toContain("已暂停");

    const enTurn = await host.runTurn("Click the save button");
    expect(enTurn.ok).toBe(false);
    expect(enTurn.cancelledReason).toBe("nack:user_takeover");
    expect(sayMessages.at(-1)).toMatchObject({
      speak: false,
    });
    expect(sayMessages.at(-1)?.text).toContain("Paused");

    // 4. P1-2 guard: hands-free `.listening` state must NOT be clobbered to `idle` on `onNoSpeech`.
    companion.sendEnvelope("launcher.state", {
      visible: true,
      working: true,
      state: "listening",
      settings_ready: true,
    });
    const labelsBeforeNoSpeech = labelStates.length;
    companion.sendEnvelope("input.audio.start", {
      sample_rate: 16000,
      until_release: false,
    });
    companion.sendEnvelope("input.audio.end", { commit: true });
    await new Promise((r) => setTimeout(r, 30));
    expect(labelStates.slice(labelsBeforeNoSpeech)).toEqual([]);

    // 5. P2-1 guard: `executeDirectActionLine` resets orphan working state back to `idle` on completion.
    const labelsBeforeDirect = labelStates.length;
    const directRes = await host.executeDirectActionLine(
      'open_app "Calculator"',
    );
    expect(directRes.ok).toBe(true);
    const directLabels = labelStates.slice(labelsBeforeDirect);
    expect(directLabels.at(-1)?.state).toBe("idle");
    expect(host.getStatus().state).not.toBe("working");

    // 6. P1-3 & P1-R2-1 guard:
    //    (a) Background SCStream meta arriving after user click (3250ms) must NOT overwrite
    //        the planning frame's observed captureMonotonicMs (1000ms) on initial dispatch.
    //    (b) `user_input_superseded_frame` must NOT trigger blind replay in CompanionExecutor.
    let supersededDispatches = 0;
    const dispatchedPayloads: ComputerCommandsData[] = [];
    const executorRef: { current?: CompanionExecutor } = {};
    const executor = new CompanionExecutor({
      transport: {
        isClientConnected: true,
        sendJson<TData extends object>(type: string, data: TData): boolean {
          if (type === "computer.commands") {
            supersededDispatches += 1;
            const payload = data as unknown as ComputerCommandsData;
            dispatchedPayloads.push(payload);
            queueMicrotask(() => {
              executorRef.current?.onCommandResult({
                cmd_id: payload.cmd_id,
                ok: false,
                status: "skipped",
                code: "stale_context",
                error: "user_input_superseded_frame",
              });
            });
          }
          return true;
        },
      },
      getMode: () => "drive",
    });
    executorRef.current = executor;
    executor.beginTask();
    executor.onFrameMeta(makeFrameMeta(10, { capture_monotonic_ms: 1_000 }));
    // Simulate a background SCStream frame arriving at 3250ms after a user click at 3000ms.
    executor.onFrameMeta(makeFrameMeta(11, { capture_monotonic_ms: 3_250 }));
    const frame: LiveFrame = {
      ...makeLiveFrame(10),
      captureMonotonicMs: 1_000,
    };
    const supersededRes = await executor.execute(
      parseLiveCommand('type "hello"')!,
      frame,
      new AbortController().signal,
    );
    expect(supersededRes.ok).toBe(false);
    expect(supersededRes.error).toBe("user_input_superseded_frame");
    expect(supersededDispatches).toBe(1);
    expect(dispatchedPayloads[0]?.input_capture_monotonic_ms).toBe(1_000);
    await executor.endTask();

    // 7. P1-R2-1 batch guard: when `type "hello"` returns `user_input_superseded_frame`,
    //    LiveLoop MUST abort the remaining commands in the same stale batch (e.g. `press Return`)
    //    and replan cleanly on the next step.
    const pair3 = createInMemoryCompanionTransportPair({
      endpoint: "in-memory://host-whi-2025-batch-abort",
    });
    let batchStepCalls = 0;
    const host3 = new LiveSkydiveHost({
      transport: pair3.hostTransport,
      settings: { mode: "drive" },
      params: {
        postActionSettleMs: 5,
        postActionFreshTimeoutMs: 20,
      },
      liveModel: {
        async *streamFast() {
          batchStepCalls += 1;
          if (batchStepCalls === 1) {
            yield 'type "hello"\npress Return\n';
          } else {
            yield 'done "Replanned safely"\n';
          }
        },
        async completeSlow() {
          return {
            content:
              '{"task_completed":true,"should_continue":false,"next_action_plan":""}',
            elapsedMs: 1,
          };
        },
        async prefill() {},
        async detectMaxModelLen() {
          return 32768;
        },
      },
    });
    await host3.start();
    const client3 = pair3.createCompanionClient();
    const batchVerbs: string[] = [];
    client3.on("message", (msg: HostToCompanionMessage) => {
      if (msg.type === "computer.commands") {
        for (const c of msg.data.cmds) batchVerbs.push(c.verb);
        client3.sendEnvelope("computer.command.results", {
          cmd_id: msg.data.cmd_id,
          ok: false,
          status: "skipped",
          code: "stale_context",
          error: "user_input_superseded_frame",
        });
        client3.sendEnvelope(
          "media.frame.meta",
          makeFrameMeta(2, { capture_monotonic_ms: 2_000 }),
        );
        client3.sendBinary(
          BINARY_KIND_JPEG,
          Date.now(),
          2,
          makeSolidJpeg(64, 36, 80, 120, 40),
        );
      }
    });
    client3.connect();
    client3.sendEnvelope("auth", {
      token: host3.authToken,
      protocol_version: 1,
      protocol_minor: 1,
      app_version: "1.1.0",
      pid: 9696,
      capabilities: ["protocol.v1.1", "lease.actuator_epoch"],
    });
    client3.sendEnvelope("permissions.status", {
      screen_recording: "granted",
      accessibility: "granted",
      microphone: "granted",
      relaunch_required: false,
    });
    client3.sendEnvelope(
      "media.frame.meta",
      makeFrameMeta(1, { capture_monotonic_ms: 1_000 }),
    );
    client3.sendBinary(
      BINARY_KIND_JPEG,
      Date.now(),
      1,
      makeSolidJpeg(64, 36, 40, 80, 120),
    );
    const batchTurn = await host3.runTurn("Type hello and press enter");
    expect({
      ok: batchTurn.ok,
      error: batchTurn.error,
      cancelledReason: batchTurn.cancelledReason,
      batchStepCalls,
      batchVerbs,
    }).toEqual({
      ok: true,
      error: undefined,
      cancelledReason: undefined,
      batchStepCalls: 2,
      batchVerbs: ["type"],
    });
    await host3.stop("shutdown");

    await host.stop("shutdown");
  });

  it("re-pins shifted wide-tracked click frame_seq to F_now while preserving F0 capture_monotonic_ms (WHI-2174)", async () => {
    const W = 400;
    const H = 200;
    const makeMovingButtonJpeg = (cx: number, cy: number): Uint8Array => {
      const rgba = new Uint8Array(W * H * 4);
      for (let i = 0; i < W * H; i += 1) {
        rgba[i * 4] = 244;
        rgba[i * 4 + 1] = 246;
        rgba[i * 4 + 2] = 250;
        rgba[i * 4 + 3] = 255;
      }
      for (let y = cy - 16; y < cy + 16; y += 1) {
        for (let x = cx - 36; x < cx + 36; x += 1) {
          const isBorder =
            x < cx - 34 || x >= cx + 34 || y < cy - 14 || y >= cy + 14;
          const idx = (y * W + x) * 4;
          rgba[idx] = isBorder ? 18 : 37;
          rgba[idx + 1] = isBorder ? 52 : 99;
          rgba[idx + 2] = isBorder ? 140 : 235;
          rgba[idx + 3] = 255;
        }
      }
      for (let dy = -7; dy <= 7; dy += 1) {
        for (let dx = -16; dx <= 16; dx += 1) {
          // Asymmetric non-periodic arrow + badge glyph so NCC has a single sharp peak.
          const isBar = dx >= -13 && dx <= -8 && Math.abs(dy) <= 6;
          const isShaft = dx >= -4 && dx <= 7 && Math.abs(dy) <= 2;
          const isHead = dx >= 4 && dx <= 13 && Math.abs(dy) <= 13 - dx;
          if (isBar || isShaft || isHead) {
            const idx = ((cy + dy) * W + (cx + dx)) * 4;
            rgba[idx] = 255;
            rgba[idx + 1] = 255;
            rgba[idx + 2] = 255;
            rgba[idx + 3] = 255;
          }
        }
      }
      const encoded = jpegCodec.encode({ width: W, height: H, data: rgba }, 92);
      return new Uint8Array(
        encoded.data.buffer,
        encoded.data.byteOffset,
        encoded.data.byteLength,
      );
    };

    const makeDisplayMeta = (seq: number, captureMonotonicMs: number) =>
      makeFrameMeta(seq, {
        width: W,
        height: H,
        scale: 1,
        active_display_rect: [0, 0, W, H],
        displays: [
          {
            display_id: 1,
            rect: [0, 0, W, H],
            scale: 1,
            is_active: true,
          },
        ],
        capture_monotonic_ms: captureMonotonicMs,
      });

    const pair = createInMemoryCompanionTransportPair({
      endpoint: "in-memory://host-whi-2174-shifted-frame-seq",
    });
    const client = pair.createCompanionClient();
    const thinkingLabelSeqsBeforeDispatch: number[] = [];
    const dispatchedPayloads: ComputerCommandsData[] = [];

    let fastStep = 0;
    const host = new LiveSkydiveHost({
      transport: pair.hostTransport,
      storagePath: ":memory:",
      settings: { mode: "drive", coordinateSpace: "pixels" },
      params: {
        postActionSettleMs: 5,
        postActionFreshTimeoutMs: 25,
      },
      liveModel: {
        async *streamFast() {
          fastStep += 1;
          if (fastStep === 1) {
            // While the model is deciding on F0 (seq=10, t=1000ms), a newer frame F_now
            // (seq=11, t=1500ms) arrives with the target button shifted +58px right.
            client.sendEnvelope("media.frame.meta", makeDisplayMeta(11, 1_500));
            client.sendBinary(
              BINARY_KIND_JPEG,
              Date.now(),
              11,
              makeMovingButtonJpeg(158, 100),
            );
            await new Promise((r) => setTimeout(r, 10));
            // Pixel (100, 100) on 400x200 frame (F0 button center).
            yield "click 100 100\n";
          } else {
            yield 'done "Clicked shifted button"\n';
          }
        },
        async completeSlow() {
          return {
            content:
              '{"task_completed":true,"should_continue":false,"next_action_plan":""}',
            elapsedMs: 1,
          };
        },
        async prefill() {},
        async detectMaxModelLen() {
          return 32768;
        },
      },
    });
    await host.start();

    client.on("message", (msg: HostToCompanionMessage) => {
      if (msg.type === "computer.label.updated") {
        const d = msg.data as { state?: string; frame_seq?: number };
        if (
          dispatchedPayloads.length === 0 &&
          d.state === "thinking" &&
          typeof d.frame_seq === "number"
        ) {
          thinkingLabelSeqsBeforeDispatch.push(d.frame_seq);
        }
      }
      if (msg.type === "computer.commands") {
        const data = msg.data;
        dispatchedPayloads.push(data);
        client.sendEnvelope("computer.command.results", {
          cmd_id: data.cmd_id,
          ok: true,
          status: "succeeded",
          lease_epoch: data.lease_epoch,
        });
        client.sendEnvelope("media.frame.meta", makeDisplayMeta(12, 2_000));
        client.sendBinary(
          BINARY_KIND_JPEG,
          Date.now(),
          12,
          makeMovingButtonJpeg(158, 100),
        );
      }
    });

    client.connect();
    client.sendEnvelope("auth", {
      token: host.authToken,
      protocol_version: 1,
      protocol_minor: 1,
      app_version: "1.1.0",
      pid: 9797,
      capabilities: ["protocol.v1.1", "lease.actuator_epoch"],
    });
    client.sendEnvelope("permissions.status", {
      screen_recording: "granted",
      accessibility: "granted",
      microphone: "granted",
      relaunch_required: false,
    });
    client.sendEnvelope("media.frame.meta", makeDisplayMeta(10, 1_000));
    client.sendBinary(
      BINARY_KIND_JPEG,
      Date.now(),
      10,
      makeMovingButtonJpeg(100, 100),
    );

    const turn = await host.runTurn("Click the moving blue button");
    expect(turn.ok).toBe(true);
    expect(dispatchedPayloads).toHaveLength(1);
    const payload = dispatchedPayloads[0]!;
    // Native ClickObservation.patchMatches must compare against F_now (seq 11),
    // while hasExternalMutatingInputAfter must still guard the full window since F0 (1000ms).
    const clickCmd = payload.cmds[0] as {
      verb: string;
      target?: { x: number; y: number };
    };
    expect({
      frame_seq: payload.frame_seq,
      input_capture_monotonic_ms: payload.input_capture_monotonic_ms,
      lastThinkingPinSeq: thinkingLabelSeqsBeforeDispatch.at(-1),
      verb: clickCmd.verb,
    }).toEqual({
      frame_seq: 11,
      input_capture_monotonic_ms: 1_000,
      lastThinkingPinSeq: 11,
      verb: "click",
    });
    expect(Math.abs((clickCmd.target?.x ?? 0) - 158)).toBeLessThanOrEqual(2);
    expect(Math.abs((clickCmd.target?.y ?? 0) - 100)).toBeLessThanOrEqual(2);

    await host.stop("shutdown");
  });
});
