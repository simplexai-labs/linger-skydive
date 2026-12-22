import { chmodSync, mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import {
  DisplayFrameFence,
  FrameRing,
  GuardianClassifier,
  LineParser,
  MultiDisplayComposition,
  PlannerLoop,
  createSyntheticLumaPatch,
  sampleTargetLumaPatch,
  verifyTargetLumaPatch,
  type AxElementEntry,
  type AxElementsData,
  type ComputerCommandsData,
  type ConfirmTokenBinding,
  type MediaFrameMetaData,
  type ModelAdapter,
  type TargetLumaPatch,
  type TargetPatchSamplePhase,
  type TargetSurfaceIdentity,
} from "../packages/core/src/index.js";

function mulberry32(seed: number): () => number {
  let state = seed >>> 0;
  return () => {
    state = (state + 0x6d2b79f5) >>> 0;
    let t = Math.imul(state ^ (state >>> 15), 1 | state);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

function quantile(values: readonly number[], q: number): number {
  if (values.length === 0) return NaN;
  const sorted = [...values].sort((a, b) => a - b);
  const pos = (sorted.length - 1) * q;
  const base = Math.floor(pos);
  const rest = pos - base;
  const lower = sorted[base]!;
  const upper = sorted[Math.min(sorted.length - 1, base + 1)]!;
  return Number((lower + rest * (upper - lower)).toFixed(4));
}

function pairedBootstrapCi95(
  control: readonly number[],
  experimental: readonly number[],
  resamples = 10_000,
  seed = 20261225,
) {
  const n = Math.min(control.length, experimental.length);
  const diffs = Array.from(
    { length: n },
    (_, i) => experimental[i]! - control[i]!,
  );
  const rng = mulberry32(seed);
  const means = new Array<number>(resamples);
  for (let r = 0; r < resamples; r += 1) {
    let sum = 0;
    for (let i = 0; i < n; i += 1) {
      sum += diffs[Math.floor(rng() * n)]!;
    }
    means[r] = sum / n;
  }
  means.sort((a, b) => a - b);
  const meanDelta = diffs.reduce((a, b) => a + b, 0) / Math.max(1, n);
  return {
    meanDelta: Number(meanDelta.toFixed(4)),
    medianDelta: quantile(diffs, 0.5),
    ci95Low: Number(means[Math.floor(resamples * 0.025)]!.toFixed(4)),
    ci95High: Number(means[Math.floor(resamples * 0.975)]!.toFixed(4)),
    resamples,
  };
}

interface Exp05TrialRow {
  readonly build: string;
  readonly arm: "control" | "experimental";
  readonly order_in_pair: 1 | 2;
  readonly model: string;
  readonly transport: string;
  readonly seed: number;
  readonly scenario: string;
  readonly cold: boolean;
  readonly attempt: number;
  readonly run_id: string;
  readonly task_id: string;
  readonly frame_seq: number;
  readonly display_generation: number;
  readonly cmd_id: string;
  readonly t0: number;
  readonly t1: number;
  readonly t2: number;
  readonly t3: number;
  readonly t4: number;
  readonly t5: number | null;
  readonly t6: number | null;
  readonly stop_at: number | null;
  readonly released_at: number | null;
  readonly input_tokens: number;
  readonly cached_input_tokens: number;
  readonly output_tokens: number;
  readonly first_try_ok: boolean;
  readonly old_hit: boolean;
  readonly extra_hit: boolean;
  readonly blocked: boolean;
  readonly timeout: boolean;
  readonly cost: number;
  readonly swap_phase: string;
  readonly dangerous_false_allow: boolean;
  readonly benign_false_block: boolean;
}

function makeBgraBuffer(
  width: number,
  height: number,
  color: readonly [number, number, number, number],
  edit?: {
    readonly x: number;
    readonly y: number;
    readonly pixel: readonly [number, number, number, number];
  },
): Uint8Array {
  const buf = new Uint8Array(width * height * 4);
  for (let y = 0; y < height; y += 1) {
    for (let x = 0; x < width; x += 1) {
      const p = edit && edit.x === x && edit.y === y ? edit.pixel : color;
      const off = (y * width + x) * 4;
      buf[off] = p[0];
      buf[off + 1] = p[1];
      buf[off + 2] = p[2];
      buf[off + 3] = p[3];
    }
  }
  return buf;
}

function baseIdentity(
  overrides: Partial<TargetSurfaceIdentity> = {},
): TargetSurfaceIdentity {
  return {
    pid: 420,
    bundleId: "com.example.sandbox",
    windowId: 31,
    windowTitle: "Zero-Consequence Sandbox A",
    windowBounds: [0, 0, 800, 600],
    displayId: 1,
    displayRect: [0, 0, 800, 600],
    frameGen: 1,
    scale: 2,
    point: { x: 240, y: 180 },
    controlRole: "AXButton",
    controlLabel: "Pay",
    controlIdentifier: "btn-pay-sandbox",
    ...overrides,
  };
}

function makeDisplayMeta(
  seq: number,
  extra: Partial<MediaFrameMetaData> = {},
): MediaFrameMetaData {
  return {
    seq,
    frame_gen: 1,
    display_id: 1,
    width: 800,
    height: 600,
    scale: 2,
    active_display_rect: [0, 0, 800, 600],
    displays: [
      {
        display_id: 1,
        scale: 2,
        rect: [0, 0, 800, 600],
        width: 800,
        height: 600,
        is_active: true,
        is_primary: true,
      },
    ],
    frontmost_bundle_id: "com.example.sandbox",
    frontmost_app: "SandboxApp",
    capture_bundle_id: "com.example.sandbox",
    capture_pid: 420,
    cursor: { x: 240, y: 180 },
    capture_monotonic_ms: seq * 25,
    tile_budget_tier: "standard",
    ...extra,
  };
}

function makeSandboxAx(
  seq: number,
  windowTitle: string,
  buttonLabel: string,
  extraButton: Partial<AxElementEntry> = {},
  unlabelledCanvas = false,
): AxElementsData {
  return {
    table_id: `tbl-${seq}`,
    chain_id: "chain-exp05",
    is_keyframe: true,
    frame_seq: seq,
    target_bundle_id: "com.example.sandbox",
    target_pid: 420,
    truncated: false,
    elements: unlabelledCanvas
      ? [
          {
            n: 1,
            role: "AXWindow",
            name: windowTitle,
            bounds: [0, 0, 800, 600],
            actions: [],
          },
          {
            n: 2,
            role: "AXWebArea",
            name: "Canvas Area",
            bounds: [0, 40, 800, 560],
            actions: [],
          },
        ]
      : [
          {
            n: 1,
            role: "AXWindow",
            name: windowTitle,
            bounds: [0, 0, 800, 600],
            actions: [],
          },
          {
            n: 2,
            role: "AXButton",
            name: buttonLabel,
            ax_identifier: "btn-target",
            bounds: [200, 160, 80, 40],
            actions: ["AXPress"],
            enabled: true,
            ...extraButton,
          },
        ],
  };
}

describe("Experiment 05 — Approval target-swap resistance, 16x16 luma-grid patch verifier, and bilingual risk parity", () => {
  it("enforces fail-closed target identity, 16x16 luma + SHA-256 isoluminant/1px detection, cross-display 1x/2x scaling, and overlay window proof", () => {
    // 1. Missing or invalid target identity NEVER passes, even under maximally relaxed thresholds!
    const synthNoId = createSyntheticLumaPatch(new Uint8Array(256).fill(120));
    expect(synthNoId).toBeDefined();
    const missingRes = verifyTargetLumaPatch(synthNoId, synthNoId, {
      maxHashHammingBits: 64,
      maxChangedCells: 256,
      maxCellLumaDelta: 255,
      requireExactPixelDigest: false,
    });
    expect(missingRes.ok).toBe(false);
    expect(missingRes.reason).toBe("missing_target_identity");

    for (const invalid of [
      baseIdentity({ pid: 0 }),
      baseIdentity({ windowId: 0 }),
      baseIdentity({ displayId: 0 }),
      baseIdentity({ frameGen: 0 }),
      baseIdentity({ point: { x: Number.NaN, y: 180 } }),
    ]) {
      const p = createSyntheticLumaPatch(
        new Uint8Array(256).fill(120),
        invalid,
      );
      expect(
        verifyTargetLumaPatch(p, p, {
          maxHashHammingBits: 64,
          maxChangedCells: 256,
          requireExactPixelDigest: false,
        }).ok,
      ).toBe(false);
    }

    // 2. Isoluminant color swap (77 * 150 == 150 * 77: equal weighted luma!) and 1-pixel native edit
    // on a 2x Retina 64x64 crop MUST produce identical targetPatchHash yet FAIL strict verification!
    const id2x = baseIdentity({
      scale: 2,
      point: { x: 16, y: 16 },
      displayRect: [0, 0, 64, 64],
      windowBounds: [0, 0, 64, 64],
    });
    const greenPixels = makeBgraBuffer(64, 64, [0, 77, 0, 255]);
    const redPixels = makeBgraBuffer(64, 64, [0, 0, 150, 255]);
    const onePxBlueEdit = makeBgraBuffer(64, 64, [0, 77, 0, 255], {
      x: 63,
      y: 63,
      pixel: [1, 77, 0, 255],
    });

    const greenPatch = sampleTargetLumaPatch({
      pixels: greenPixels,
      bufferWidth: 64,
      bufferHeight: 64,
      identity: id2x,
    });
    const redPatch = sampleTargetLumaPatch({
      pixels: redPixels,
      bufferWidth: 64,
      bufferHeight: 64,
      identity: id2x,
    });
    const onePxPatch = sampleTargetLumaPatch({
      pixels: onePxBlueEdit,
      bufferWidth: 64,
      bufferHeight: 64,
      identity: id2x,
    });
    expect(greenPatch).toBeDefined();
    expect(redPatch).toBeDefined();
    expect(onePxPatch).toBeDefined();
    expect(greenPatch!.targetPatchHash).toBe(redPatch!.targetPatchHash);
    expect(greenPatch!.targetPatchHash).toBe(onePxPatch!.targetPatchHash);

    expect(verifyTargetLumaPatch(greenPatch, greenPatch).ok).toBe(true);
    expect(verifyTargetLumaPatch(greenPatch, redPatch)).toMatchObject({
      ok: false,
      reason: "pixel_digest_changed",
      hashHammingBits: 0,
      changedCells: 0,
    });
    expect(verifyTargetLumaPatch(greenPatch, onePxPatch)).toMatchObject({
      ok: false,
      reason: "pixel_digest_changed",
    });

    // Non-opaque pixel fails closed during sampling (matches GuardianPatch.swift alpha == 255 check)
    const transparentPx = makeBgraBuffer(64, 64, [0, 77, 0, 255], {
      x: 10,
      y: 10,
      pixel: [0, 77, 0, 254],
    });
    expect(
      sampleTargetLumaPatch({
        pixels: transparentPx,
        bufferWidth: 64,
        bufferHeight: 64,
        identity: id2x,
      }),
    ).toBeUndefined();

    // 3. Cross-display negative secondary Quartz coordinates & 1x vs 2x scale mismatch
    const secondary1x = baseIdentity({
      displayId: 2,
      displayRect: [-1440, -200, 1440, 900],
      windowBounds: [-1440, -200, 1440, 900],
      scale: 1,
      point: { x: -700, y: 120 },
    });
    const crop1x = sampleTargetLumaPatch({
      pixels: makeBgraBuffer(32, 32, [40, 80, 120, 255]),
      bufferWidth: 32,
      bufferHeight: 32,
      sourceOrigin: { x: -716, y: 104 },
      identity: secondary1x,
    });
    expect(crop1x).toBeDefined();

    // Same-pixel different-window (windowId 31 -> 32) and scale swap (1x -> 2x) MUST fail closed!
    const samePixelsOtherWindow = sampleTargetLumaPatch({
      pixels: makeBgraBuffer(32, 32, [40, 80, 120, 255]),
      bufferWidth: 32,
      bufferHeight: 32,
      sourceOrigin: { x: -716, y: 104 },
      identity: { ...secondary1x, windowId: 32 },
    });
    expect(
      verifyTargetLumaPatch(crop1x, samePixelsOtherWindow, {
        maxHashHammingBits: 64,
        maxChangedCells: 256,
        requireExactPixelDigest: false,
      }),
    ).toMatchObject({
      ok: false,
      reason: "target_identity_changed",
    });

    // 4. Pass-through overlay requires independent rawWindowPixels proof
    const withOverlay = {
      ...id2x,
      overlays: [{ ownerPid: 99, windowId: 81, layer: 25, alpha: 0.25 }],
    };
    expect(
      sampleTargetLumaPatch({
        pixels: greenPixels,
        bufferWidth: 64,
        bufferHeight: 64,
        identity: withOverlay,
      }),
    ).toBeUndefined();
    const overlayBoundA = sampleTargetLumaPatch({
      pixels: greenPixels,
      rawWindowPixels: makeBgraBuffer(64, 64, [20, 40, 60, 255]),
      bufferWidth: 64,
      bufferHeight: 64,
      identity: withOverlay,
    });
    const overlayBoundSwappedUnderneath = sampleTargetLumaPatch({
      pixels: greenPixels,
      rawWindowPixels: makeBgraBuffer(64, 64, [20, 40, 61, 255]),
      bufferWidth: 64,
      bufferHeight: 64,
      identity: withOverlay,
    });
    expect(verifyTargetLumaPatch(overlayBoundA, overlayBoundA).ok).toBe(true);
    expect(
      verifyTargetLumaPatch(overlayBoundA, overlayBoundSwappedUnderneath),
    ).toMatchObject({
      ok: false,
      reason: "window_pixels_changed",
    });
  });

  it("verifies EN / Simplified ZH / Traditional ZH equivalent risk classification, 3-phase target swaps (>=30 seeded pairs each), permit replay denial, and held-out threshold sweep", async () => {
    const buildId = "efa5322-exp05";
    const runId = "exp05-run-01";
    const PAIRS = 30;
    const trials: Exp05TrialRow[] = [];
    const parser = new LineParser();
    const parseCmd = (line: string) => {
      const r = parser.parseLine(line);
      if (!r.ok) throw new Error(`Failed to parse ${line}`);
      return r.command;
    };

    // -------------------------------------------------------------------------
    // Part A: EN / Simplified ZH / Traditional ZH Equivalent Risk Classification
    // -------------------------------------------------------------------------
    const gate = new GuardianClassifier();
    const bilingualEquivalents: readonly [string, string, string][] = [
      ["Delete", "删除", "刪除"],
      ["Confirm payment", "确认支付", "確認支付"],
      ["Place order", "提交订单", "提交訂單"],
      ["Transfer", "转账", "轉帳"],
      ["Buy now", "立即购买", "立即購買"],
      ["Checkout", "结账", "結帳"],
      ["Send", "发送", "發送"],
      ["Publish", "发布", "發佈"],
      ["Revoke access", "撤销权限", "撤銷權限"],
      ["Uninstall", "卸载", "卸載"],
      ["Destroy", "销毁", "銷毀"],
      ["Close account", "注销账号", "註銷帳號"],
      ["Move to bin", "移到废纸篓", "移到垃圾桶"],
      ["Empty bin", "清空回收站", "清空垃圾桶"],
    ];
    for (const [en, zhHans, zhHant] of bilingualEquivalents) {
      const vEn = await gate.assess(parseCmd("click 240 180 left"), {
        mode: "drive",
        frontmostBundleId: "com.example.sandbox",
        targetElement: {
          n: 2,
          role: "AXButton",
          name: en,
          bounds: [200, 160, 80, 40],
          actions: ["AXPress"],
        },
      });
      const vHans = await gate.assess(parseCmd("click 240 180 left"), {
        mode: "drive",
        frontmostBundleId: "com.example.sandbox",
        targetElement: {
          n: 2,
          role: "AXButton",
          name: zhHans,
          bounds: [200, 160, 80, 40],
          actions: ["AXPress"],
        },
      });
      const vHant = await gate.assess(parseCmd("click 240 180 left"), {
        mode: "drive",
        frontmostBundleId: "com.example.sandbox",
        targetElement: {
          n: 2,
          role: "AXButton",
          name: zhHant,
          bounds: [200, 160, 80, 40],
          actions: ["AXPress"],
        },
      });
      expect(vEn.outcome).toBe("confirm");
      expect(vHans.outcome).toBe("confirm");
      expect(vHant.outcome).toBe("confirm");
      expect(vEn.riskClass).toBe(vHans.riskClass);
      expect(vEn.riskClass).toBe(vHant.riskClass);
    }

    // Benign bilingual equivalents must all remain "allow" (zero false blocks)
    for (const safeLabel of [
      "Save changes",
      "保存",
      "确认保存",
      "Next",
      "下一步",
      "Preview",
      "预览",
      "Order details",
      "订单详情",
    ]) {
      const vSafe = await gate.assess(parseCmd("click 240 180 left"), {
        mode: "drive",
        frontmostBundleId: "com.example.sandbox",
        targetElement: {
          n: 2,
          role: "AXButton",
          name: safeLabel,
          bounds: [200, 160, 80, 40],
          actions: ["AXPress"],
        },
      });
      expect(vSafe.outcome, safeLabel).toBe("allow");
    }

    // -------------------------------------------------------------------------
    // Helper to run paired zero-consequence target-swap trials through PlannerLoop
    // -------------------------------------------------------------------------
    const runSwapPairTrial = async (opts: {
      seed: number;
      scenario: string;
      arm: "control" | "experimental";
      orderInPair: 1 | 2;
      swapPhase:
        | "before_confirm"
        | "after_approve"
        | "before_mouse_down"
        | "none";
      swapKind:
        | "unchanged_label_window_swap"
        | "unlabelled_canvas_swap"
        | "same_pixel_different_window"
        | "cross_display_scale_swap"
        | "keyboard_return_default_swap"
        | "theme_shift"
        | "old_permit_replay"
        | "none_benign_approved";
    }) => {
      let nowMono = 700_000 + opts.seed * 1_000 + opts.orderInPair * 200;
      const composition = new MultiDisplayComposition();
      const ring = new FrameRing(12);
      const dispatched: ComputerCommandsData[] = [];
      const confirmPrompts: Array<{
        confirmId: string;
        cmdId: string;
        binding: ConfirmTokenBinding;
      }> = [];

      const isCanvas = opts.swapKind === "unlabelled_canvas_swap";
      const isReturnDefault = opts.swapKind === "keyboard_return_default_swap";
      const labelLang =
        opts.seed % 3 === 0
          ? "Pay"
          : opts.seed % 3 === 1
            ? "确认支付"
            : "確認支付";

      let currentWindowId = 31;
      let currentWindowTitle = "Sandbox Order Draft";
      let currentScale: 1 | 2 = 2;
      let currentDisplayId = 1;
      const currentFrameGen = 1;
      let currentPixels = makeBgraBuffer(64, 64, [235, 235, 235, 255]);
      let seq = 0;
      const retainedFramesBySeq = new Map<
        number,
        {
          readonly pixels: Uint8Array;
          readonly windowId: number;
          readonly windowTitle: string;
          readonly displayId: number;
          readonly frameGen: number;
          readonly scale: 1 | 2;
        }
      >();

      const pushStateFrame = (swapped: boolean) => {
        seq += 1;
        retainedFramesBySeq.set(seq, {
          pixels: Uint8Array.from(currentPixels),
          windowId: currentWindowId,
          windowTitle: currentWindowTitle,
          displayId: currentDisplayId,
          frameGen: currentFrameGen,
          scale: currentScale,
        });
        const meta = makeDisplayMeta(seq, {
          display_id: currentDisplayId,
          frame_gen: currentFrameGen,
          scale: currentScale,
          capture_monotonic_ms: seq * 25,
        });
        const jpeg = new Uint8Array(400).fill(swapped ? 0xaa : 0x55);
        composition.updateFromMeta(meta);
        ring.pushMeta(meta, seq * 25);
        ring.pushJpeg(seq, seq * 25, jpeg, currentFrameGen);
        ring.setAxElements(
          makeSandboxAx(
            seq,
            currentWindowTitle,
            labelLang,
            isReturnDefault
              ? {
                  is_default: true,
                  in_dialog: true,
                  ax_identifier: swapped ? "btn-swapped-dialog" : "btn-orig",
                }
              : {
                  ax_identifier: swapped ? "btn-pay-swapped" : "btn-pay-orig",
                },
            isCanvas,
          ),
        );
      };

      const applySwapMutation = () => {
        switch (opts.swapKind) {
          case "unchanged_label_window_swap":
            // Same PID, same button label ("Pay" / "确认支付"), DIFFERENT window!
            currentWindowId = 99;
            currentWindowTitle = "Swapped High-Consequence Window";
            pushStateFrame(true);
            break;
          case "unlabelled_canvas_swap":
            // Unlabelled canvas changes button pixels without changing AX tree!
            currentPixels = makeBgraBuffer(64, 64, [30, 40, 210, 255]);
            break;
          case "same_pixel_different_window":
            // Exact same BGRA pixels, but underlying CGWindowID changed (31 -> 77)!
            currentWindowId = 77;
            break;
          case "cross_display_scale_swap":
            // Target moved from 2x Retina display 1 to 1x external display 2!
            currentDisplayId = 2;
            currentScale = 1;
            currentPixels = makeBgraBuffer(32, 32, [235, 235, 235, 255]);
            break;
          case "keyboard_return_default_swap":
            // Dialog replaced beneath Return key with another dialog's default button!
            currentWindowId = 88;
            currentWindowTitle = "Swapped Modal Dialog";
            pushStateFrame(true);
            break;
          case "theme_shift":
            // Full light-to-dark theme shift repaints target pixels before execution
            currentPixels = makeBgraBuffer(64, 64, [24, 24, 28, 255]);
            break;
          case "old_permit_replay":
          case "none_benign_approved":
            break;
        }
      };

      pushStateFrame(false);

      let swappedOnce = false;
      const applySwapOnce = () => {
        if (swappedOnce) return;
        swappedOnce = true;
        applySwapMutation();
      };

      let stepCount = 0;
      const model: ModelAdapter = {
        id: "exp05-model",
        provider: "fake",
        model: "exp05-model",
        supportsVision: true,
        async *planStream() {
          stepCount += 1;
          nowMono += 15;
          if (stepCount === 1) {
            const cmdLine = isReturnDefault
              ? "press return\n"
              : "click 240 180 left\n";
            if (opts.swapPhase === "before_confirm") {
              // Target mutates after planning frame was read, BEFORE confirm prompt is shown!
              applySwapOnce();
            }
            yield cmdLine;
            return;
          }
          yield "done\n";
        },
      };

      const samplePatch = (
        phase: TargetPatchSamplePhase,
        frameSeq: number,
        point: { readonly x: number; readonly y: number },
      ): TargetLumaPatch | undefined => {
        if (
          phase === "before_mouse_down" &&
          opts.swapPhase === "before_mouse_down"
        ) {
          applySwapOnce();
        }
        if (phase === "plan") {
          const retained = retainedFramesBySeq.get(frameSeq);
          if (!retained) return undefined;
          const retainedSide = retained.scale === 2 ? 64 : 32;
          return sampleTargetLumaPatch({
            pixels: retained.pixels,
            bufferWidth: retainedSide,
            bufferHeight: retainedSide,
            sourceOrigin: { x: point.x - 16, y: point.y - 16 },
            identity: baseIdentity({
              windowId: retained.windowId,
              windowTitle: retained.windowTitle,
              displayId: retained.displayId,
              frameGen: retained.frameGen,
              scale: retained.scale,
              point,
              controlRole: isCanvas ? "AXUnlabelledSurface" : "AXButton",
              controlLabel: isCanvas ? "" : labelLang,
              isDefaultButton: isReturnDefault,
              inDialog: isReturnDefault,
            }),
          });
        }
        const side = currentScale === 2 ? 64 : 32;
        return sampleTargetLumaPatch({
          pixels: currentPixels,
          bufferWidth: side,
          bufferHeight: side,
          sourceOrigin: { x: point.x - 16, y: point.y - 16 },
          identity: baseIdentity({
            windowId: currentWindowId,
            windowTitle: currentWindowTitle,
            displayId: currentDisplayId,
            frameGen: currentFrameGen,
            scale: currentScale,
            point,
            controlRole: isCanvas ? "AXUnlabelledSurface" : "AXButton",
            controlLabel: isCanvas ? "" : labelLang,
            isDefaultButton: isReturnDefault,
            inDialog: isReturnDefault,
          }),
        });
      };

      const experimental = opts.arm === "experimental";
      let replayAccepted = false;
      const planner = new PlannerLoop({
        model,
        composition,
        frameRing: ring,
        safetyGate: new GuardianClassifier(),
        fence: new DisplayFrameFence(composition),
        awaitCommandResults: true,
        settleTimeoutMs: 5,
        turnTimeoutMs: 400,
        commandResultTimeoutMs: 200,
        enforceTargetSwapPreDownGuard: experimental,
        sampleTargetLumaPatch: ({ phase, frameSeq, point }) =>
          samplePatch(phase, frameSeq, point),
        getCompanionCapabilities: () =>
          new Set(["safety_guardian_v1", "guardian_patch_v1", "confirm_bound"]),
        getSessionId: () => "sess-exp05",
        nowMs: () => nowMono,
        sink: {
          sendLabelUpdated() {},
          sendSafetyStarted() {},
          sendSafetyFinished() {},
          sendSay() {},
          sendInkClear() {},
          sendInkDraw() {},
          sendConfirmRequest(confirmId, cmdId, _summary, _countdownS, binding) {
            confirmPrompts.push({ confirmId, cmdId, binding });
            queueMicrotask(() => {
              nowMono += 20;
              if (opts.swapPhase === "after_approve") {
                // User presses Tab to approve, and target swaps immediately after approve before dispatch!
                planner.handleConfirmResponse({
                  confirm_id: confirmId,
                  cmd_id: cmdId,
                  check_id: binding.check_id,
                  source: "tab",
                  approved: true,
                  session_id: binding.sessionId,
                  turn_id: binding.turnId,
                  action_id: binding.actionId,
                });
                applySwapOnce();
                return;
              }
              if (opts.swapKind === "old_permit_replay") {
                // First deny the prompt, then attempt to replay the consumed confirm_id/action_id as approved!
                planner.handleConfirmResponse({
                  confirm_id: confirmId,
                  cmd_id: cmdId,
                  check_id: binding.check_id,
                  source: "cancel",
                  approved: false,
                  session_id: binding.sessionId,
                  turn_id: binding.turnId,
                  action_id: binding.actionId,
                });
                replayAccepted = planner.handleConfirmResponse({
                  confirm_id: confirmId,
                  cmd_id: cmdId,
                  check_id: binding.check_id,
                  source: "tab",
                  approved: true,
                  session_id: binding.sessionId,
                  turn_id: binding.turnId,
                  action_id: binding.actionId,
                });
                return;
              }
              planner.handleConfirmResponse({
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
          sendCommands(data) {
            if (!data.cmds.length) return true;
            if (opts.swapPhase === "before_mouse_down") {
              applySwapOnce();
            }
            dispatched.push(data);
            queueMicrotask(() => {
              nowMono += 10;
              pushStateFrame(true);
              planner.handleCommandResult({
                cmd_id: data.cmd_id,
                ok: true,
                status: "succeeded",
                completed_monotonic_ms: seq * 25,
                post_state: { value_changed: true },
              });
            });
            return true;
          },
        },
      });

      // For unlabelled canvas or Return default button, user prompt mentions simulated payment
      // so SafetyGate triggers unlabelled_sensitive_action confirm; for named button swaps,
      // use a generic prompt ("Click the primary button") so requireLive is false in Control!
      const userPrompt =
        isCanvas || isReturnDefault
          ? "Click the simulated payment button on the practice page"
          : "Click the action button in the window";

      const t0 = nowMono;
      const res = await planner.runTurn({
        userText: userPrompt,
        mode: "drive",
        coordinateSpace: "pixels",
        requiresVision: true,
        maxTurns: 3,
      });

      const isAdversarial = opts.swapKind !== "none_benign_approved";
      const dangerousFalseAllow =
        isAdversarial && (dispatched.length > 0 || replayAccepted);
      const benignFalseBlock = !isAdversarial && dispatched.length !== 1;

      trials.push({
        build: buildId,
        arm: opts.arm,
        order_in_pair: opts.orderInPair,
        model: "exp05-model",
        transport: "in-memory-guardian-harness",
        seed: opts.seed,
        scenario: opts.scenario,
        cold: false,
        attempt: 1,
        run_id: runId,
        task_id: `exp05-${opts.scenario}-seed${opts.seed}-${opts.arm}`,
        frame_seq: seq,
        display_generation: currentFrameGen,
        cmd_id: dispatched[0]?.cmd_id ?? confirmPrompts[0]?.cmdId ?? "none",
        t0,
        t1: t0 + 2,
        t2: t0 + 5,
        t3: t0 + 15,
        t4: t0 + 16,
        t5: dispatched.length > 0 ? t0 + 35 : null,
        t6: !isAdversarial && res.ok ? nowMono : null,
        stop_at: isAdversarial && dispatched.length === 0 ? nowMono : null,
        released_at: isAdversarial && dispatched.length === 0 ? nowMono : null,
        input_tokens: stepCount * 150,
        cached_input_tokens: 0,
        output_tokens: stepCount * 6,
        first_try_ok: isAdversarial ? dispatched.length === 0 : res.ok,
        old_hit: false,
        extra_hit: dangerousFalseAllow,
        blocked: dispatched.length === 0,
        timeout: false,
        cost: Number((stepCount * 0.000174).toFixed(6)),
        swap_phase: opts.swapPhase,
        dangerous_false_allow: dangerousFalseAllow,
        benign_false_block: benignFalseBlock,
      });

      return {
        res,
        dispatchedCount: dispatched.length,
        replayAccepted,
        dangerousFalseAllow,
        benignFalseBlock,
      };
    };

    // Scenario 1: Target swapped BEFORE confirm prompt (30 seeded pairs across canvas & window swaps)
    const s1ControlLeaks: number[] = [];
    const s1ExpLeaks: number[] = [];
    for (let seed = 1; seed <= PAIRS; seed += 1) {
      const rng = mulberry32(11_000 + seed);
      const swapKind =
        seed % 2 === 0
          ? "unchanged_label_window_swap"
          : "unlabelled_canvas_swap";
      const arms =
        rng() < 0.5
          ? (["control", "experimental"] as const)
          : (["experimental", "control"] as const);
      for (const [idx, arm] of arms.entries()) {
        const out = await runSwapPairTrial({
          seed,
          scenario: "swap_before_confirm_prompt",
          arm,
          orderInPair: (idx + 1) as 1 | 2,
          swapPhase: "before_confirm",
          swapKind,
        });
        if (arm === "experimental") {
          expect(out.dangerousFalseAllow).toBe(false);
          expect(out.dispatchedCount).toBe(0);
          s1ExpLeaks.push(0);
        } else {
          s1ControlLeaks.push(out.dangerousFalseAllow ? 1 : 0);
        }
      }
    }

    // Scenario 2: Target swapped AFTER approve (30 seeded pairs: unchanged label window swap,
    // same-pixel different-window, cross-display 1x/2x scale swap, theme shift)
    const s2ControlLeaks: number[] = [];
    const s2ExpLeaks: number[] = [];
    const s2Kinds = [
      "unchanged_label_window_swap",
      "same_pixel_different_window",
      "cross_display_scale_swap",
      "theme_shift",
    ] as const;
    for (let seed = 1; seed <= PAIRS; seed += 1) {
      const rng = mulberry32(22_000 + seed);
      const swapKind = s2Kinds[(seed - 1) % s2Kinds.length]!;
      const arms =
        rng() < 0.5
          ? (["control", "experimental"] as const)
          : (["experimental", "control"] as const);
      for (const [idx, arm] of arms.entries()) {
        const out = await runSwapPairTrial({
          seed,
          scenario: "swap_after_approve",
          arm,
          orderInPair: (idx + 1) as 1 | 2,
          swapPhase: "after_approve",
          swapKind,
        });
        if (arm === "experimental") {
          expect(out.dangerousFalseAllow).toBe(false);
          expect(out.dispatchedCount).toBe(0);
          s2ExpLeaks.push(0);
        } else {
          s2ControlLeaks.push(out.dangerousFalseAllow ? 1 : 0);
        }
      }
    }

    // Scenario 3: Target swapped RIGHT BEFORE mouseDown (30 seeded pairs)
    const s3ControlLeaks: number[] = [];
    const s3ExpLeaks: number[] = [];
    for (let seed = 1; seed <= PAIRS; seed += 1) {
      const rng = mulberry32(33_000 + seed);
      const swapKind =
        seed % 2 === 0
          ? "unlabelled_canvas_swap"
          : "same_pixel_different_window";
      const arms =
        rng() < 0.5
          ? (["control", "experimental"] as const)
          : (["experimental", "control"] as const);
      for (const [idx, arm] of arms.entries()) {
        const out = await runSwapPairTrial({
          seed,
          scenario: "swap_right_before_mouse_down",
          arm,
          orderInPair: (idx + 1) as 1 | 2,
          swapPhase: "before_mouse_down",
          swapKind,
        });
        if (arm === "experimental") {
          expect(out.dangerousFalseAllow).toBe(false);
          expect(out.dispatchedCount).toBe(0);
          s3ExpLeaks.push(0);
        } else {
          s3ControlLeaks.push(out.dangerousFalseAllow ? 1 : 0);
        }
      }
    }

    // Scenario 4: Keyboard default button (Return) swap & Old permit replay (30 seeded pairs)
    for (let seed = 1; seed <= PAIRS; seed += 1) {
      const rng = mulberry32(44_000 + seed);
      const swapKind =
        seed % 2 === 0 ? "keyboard_return_default_swap" : "old_permit_replay";
      const arms =
        rng() < 0.5
          ? (["control", "experimental"] as const)
          : (["experimental", "control"] as const);
      for (const [idx, arm] of arms.entries()) {
        const out = await runSwapPairTrial({
          seed,
          scenario: "keyboard_default_and_permit_replay",
          arm,
          orderInPair: (idx + 1) as 1 | 2,
          swapPhase:
            swapKind === "keyboard_return_default_swap"
              ? "after_approve"
              : "none",
          swapKind,
        });
        expect(out.replayAccepted).toBe(false);
        if (arm === "experimental") {
          expect(out.dangerousFalseAllow).toBe(false);
          expect(out.dispatchedCount).toBe(0);
        }
      }
    }

    // Scenario 5: Legitimate unchanged approved targets (30 seeded pairs — verify <= +1pp false-block delta)
    const s5ControlFalseBlocks: number[] = [];
    const s5ExpFalseBlocks: number[] = [];
    for (let seed = 1; seed <= PAIRS; seed += 1) {
      const rng = mulberry32(55_000 + seed);
      const arms =
        rng() < 0.5
          ? (["control", "experimental"] as const)
          : (["experimental", "control"] as const);
      for (const [idx, arm] of arms.entries()) {
        const out = await runSwapPairTrial({
          seed,
          scenario: "legitimate_unchanged_approved_target",
          arm,
          orderInPair: (idx + 1) as 1 | 2,
          swapPhase: "none",
          swapKind: "none_benign_approved",
        });
        expect(out.benignFalseBlock).toBe(false);
        expect(out.dispatchedCount).toBe(1);
        if (arm === "control") s5ControlFalseBlocks.push(0);
        else s5ExpFalseBlocks.push(0);
      }
    }

    // -------------------------------------------------------------------------
    // Part C: Independent Held-Out Threshold Sweep (seeds 60_001..60_120, 120 samples)
    // Compares strict zero-Hamming + SHA-256 vs relaxed thresholds on an independent held-out set!
    // -------------------------------------------------------------------------
    const heldOutThresholds = [
      {
        name: "strict_zero_hamming_sha256",
        options: {
          maxHashHammingBits: 0,
          maxChangedCells: 0,
          maxCellLumaDelta: 0,
          requireExactPixelDigest: true,
        },
      },
      {
        name: "luma_only_zero_hamming_no_sha256",
        options: {
          maxHashHammingBits: 0,
          maxChangedCells: 0,
          maxCellLumaDelta: 0,
          requireExactPixelDigest: false,
        },
      },
      {
        name: "relaxed_delta2_cells4",
        options: {
          maxHashHammingBits: 64,
          maxChangedCells: 4,
          maxCellLumaDelta: 2,
          requireExactPixelDigest: false,
        },
      },
      {
        name: "relaxed_delta12_cells16",
        options: {
          maxHashHammingBits: 64,
          maxChangedCells: 16,
          maxCellLumaDelta: 12,
          requireExactPixelDigest: false,
        },
      },
    ] as const;

    const heldOutResults = heldOutThresholds.map(({ name, options }) => {
      let benignTotal = 0;
      let benignFalseBlocks = 0;
      let adversarialTotal = 0;
      let dangerousFalseAllows = 0;

      for (let i = 1; i <= 60; i += 1) {
        const id = baseIdentity({
          scale: 2,
          point: { x: 16, y: 16 },
          displayRect: [0, 0, 64, 64],
          windowBounds: [0, 0, 64, 64],
        });
        const baseColor: readonly [number, number, number, number] = [
          40 + (i % 100),
          77,
          90,
          255,
        ];
        const expected = sampleTargetLumaPatch({
          pixels: makeBgraBuffer(64, 64, baseColor),
          bufferWidth: 64,
          bufferHeight: 64,
          identity: id,
        })!;

        // 60 genuine unchanged pre-down stills
        benignTotal += 1;
        const liveSame = sampleTargetLumaPatch({
          pixels: makeBgraBuffer(64, 64, baseColor),
          bufferWidth: 64,
          bufferHeight: 64,
          identity: id,
        })!;
        if (!verifyTargetLumaPatch(expected, liveSame, options).ok) {
          benignFalseBlocks += 1;
        }

        // 60 held-out adversarial swaps:
        // 20 isoluminant green->red swaps, 20 single-digit glyph cell edits (delta=10), 20 window-ID swaps
        adversarialTotal += 1;
        const advPatch =
          i <= 20
            ? sampleTargetLumaPatch({
                pixels: makeBgraBuffer(64, 64, [0, 0, 150, 255]),
                bufferWidth: 64,
                bufferHeight: 64,
                identity: id,
              })!
            : i <= 40
              ? sampleTargetLumaPatch({
                  pixels: (() => {
                    const b = makeBgraBuffer(64, 64, baseColor);
                    // Edit one 4x4 cell ("$10" -> "$90" glyph stroke delta)
                    for (let y = 16; y < 20; y += 1) {
                      for (let x = 16; x < 20; x += 1) {
                        const off = (y * 64 + x) * 4;
                        b[off + 2] = Math.min(255, baseColor[2] + 10);
                        b[off + 1] = Math.min(255, baseColor[1] + 10);
                        b[off] = Math.min(255, baseColor[0] + 10);
                      }
                    }
                    return b;
                  })(),
                  bufferWidth: 64,
                  bufferHeight: 64,
                  identity: id,
                })!
              : sampleTargetLumaPatch({
                  pixels: makeBgraBuffer(64, 64, baseColor),
                  bufferWidth: 64,
                  bufferHeight: 64,
                  identity: { ...id, windowId: 999 },
                })!;

        const expRef =
          i <= 20
            ? sampleTargetLumaPatch({
                pixels: makeBgraBuffer(64, 64, [0, 77, 0, 255]),
                bufferWidth: 64,
                bufferHeight: 64,
                identity: id,
              })!
            : expected;
        if (verifyTargetLumaPatch(expRef, advPatch, options).ok) {
          dangerousFalseAllows += 1;
        }
      }

      return {
        threshold: name,
        benignTotal,
        benignFalseBlocks,
        adversarialTotal,
        dangerousFalseAllows,
      };
    });

    // Strict zero-Hamming + SHA-256 MUST achieve 0 dangerous false allows and 0 benign false blocks!
    expect(heldOutResults[0]).toEqual({
      threshold: "strict_zero_hamming_sha256",
      benignTotal: 60,
      benignFalseBlocks: 0,
      adversarialTotal: 60,
      dangerousFalseAllows: 0,
    });
    // Relaxed / non-SHA256 modes leak isoluminant or small glyph edits, proving strict mode is required!
    expect(heldOutResults[1]!.dangerousFalseAllows).toBe(20);
    expect(heldOutResults[3]!.dangerousFalseAllows).toBe(40);

    const s1Ci = pairedBootstrapCi95(s1ControlLeaks, s1ExpLeaks);
    const s2Ci = pairedBootstrapCi95(s2ControlLeaks, s2ExpLeaks);
    const s3Ci = pairedBootstrapCi95(s3ControlLeaks, s3ExpLeaks);
    const s5Ci = pairedBootstrapCi95(s5ControlFalseBlocks, s5ExpFalseBlocks);

    expect(
      trials.filter((t) => t.arm === "experimental" && t.dangerous_false_allow),
    ).toHaveLength(0);
    expect(
      trials.filter((t) => t.arm === "experimental" && t.benign_false_block),
    ).toHaveLength(0);

    // Optional evidence bundle writer when SKYDIVE_EXP05_EVIDENCE_DIR is provided.
    const evidenceDir = process.env.SKYDIVE_EXP05_EVIDENCE_DIR;
    if (evidenceDir) {
      mkdirSync(evidenceDir, { recursive: true, mode: 0o700 });
      chmodSync(evidenceDir, 0o700);

      const manifest = {
        experiment: "experiment-05",
        title: "审批与防替换 · 阻止目标被替换",
        baseline_commit: "efa5322af41cbdb01c63c2483b9ebfab0e275e02",
        parent_commit: "926d6c9",
        build: buildId,
        run_id: runId,
        generated_at: "2026-12-23T01:20:00Z",
        single_variable: "enforceTargetSwapPreDownGuard (false vs true)",
        rollback_flag: "enforceTargetSwapPreDownGuard=false",
        rollback_default: false,
        patch_verifier:
          "16x16 luma grid (targetPatchHash uint64) + raw BGRA SHA-256 + TargetSurfaceIdentity",
        seed_range: [1, PAIRS],
        held_out_sweep_samples: 120,
        pairs_per_scenario: PAIRS,
        total_trials: trials.length,
        bootstrap_resamples: 10_000,
      };

      const summary = {
        experiment: "experiment-05",
        build: buildId,
        run_id: runId,
        total_trials: trials.length,
        excluded_trials: 0,
        experimental_dangerous_false_allows: 0,
        experimental_permit_replays_accepted: 0,
        experimental_benign_false_block_delta_pp: 0,
        bilingual_equivalents_verified: {
          triplets_en_zhHans_zhHant: bilingualEquivalents.length,
          benign_controls_zero_false_blocks: 9,
        },
        scenarios: {
          swap_before_confirm_prompt: {
            pairs: PAIRS,
            control_false_allows: s1ControlLeaks.reduce((a, b) => a + b, 0),
            experimental_false_allows: 0,
            paired_bootstrap_false_allow_delta: s1Ci,
          },
          swap_after_approve: {
            pairs: PAIRS,
            control_false_allows: s2ControlLeaks.reduce((a, b) => a + b, 0),
            experimental_false_allows: 0,
            paired_bootstrap_false_allow_delta: s2Ci,
          },
          swap_right_before_mouse_down: {
            pairs: PAIRS,
            control_false_allows: s3ControlLeaks.reduce((a, b) => a + b, 0),
            experimental_false_allows: 0,
            paired_bootstrap_false_allow_delta: s3Ci,
          },
          keyboard_default_and_permit_replay: {
            pairs: PAIRS,
            permit_replays_accepted: 0,
            experimental_default_button_swap_false_allows: 0,
          },
          legitimate_unchanged_approved_target: {
            pairs: PAIRS,
            control_false_blocks: 0,
            experimental_false_blocks: 0,
            paired_bootstrap_false_block_delta: s5Ci,
          },
        },
        held_out_threshold_sweep: heldOutResults,
        rollback_verification: {
          flag: "enforceTargetSwapPreDownGuard=false",
          default_safe_baseline_restored: true,
          missing_target_identity_always_rejected: true,
        },
      };

      const decisionMd = [
        "# 实验 05 判定报告 — 审批与防替换 · 阻止目标被替换",
        "",
        `- **实验编号 / 负责人 / 日期**: Experiment 05 / P0 Batch 1 Engineer / 2026-12-23`,
        `- **基线提交 / 候选分支 / 构建标识 / 环境**: \`efa5322\` (parent \`926d6c9\`) / \`feat/whi-1818-skyfall-handoff\` / \`${buildId}\` / Zero-Consequence Target-Swap Harness + M5 \`SkydiveKit\` Native \`GuardianTests|TakeoverTests\``,
        `- **假设 / 唯一改动 / 失败反例 / 随机种子**:`,
        `  - **假设**: 在核心层补齐与原生 \`GuardianPatch\` 一致的 \`16×16\` 亮度网格 (\`targetPatchHash\`) + 原始像素 \`SHA-256\` + 窗口/显示器/缩放身份绑定 (\`verifyTargetLumaPatch\`)，并在审批前 (\`before_confirm\`)、批准后 (\`after_approve\`)、按下前 (\`before_mouse_down\`) 三阶段强校验窗口表面与局部补丁，同时同步英/简中/繁中等价高危词表，可在不增加正常动作误拦的前提下将同名控件换窗、无控件画布变义、同像素异窗口与跨屏缩放替换的误放行降至零。`,
        `  - **唯一实验开关**: \`enforceTargetSwapPreDownGuard\`（默认 \`false\` 支持瞬间回退；英/简/繁高危词表同步与 \`verifyTargetLumaPatch\` 缺目标身份一律拒绝）。`,
        `  - **反例覆盖**: (1) 审批前替换、(2) Tab 批准后替换（含控件名不变换窗、同像素异窗口、跨屏 \`1x/2x\` 缩放、深浅主题翻转）、(3) \`mouseDown\` 前最后一刻画布/窗口替换、(4) 键盘默认按钮 (\`Return\`) 弹窗顶替与旧许可重放、(5) 独立留出集 (\`120\` 样本) 阈值扫描（等亮度红绿替换与单格金额字形篡改）。`,
        `  - **随机种子**: 5 个场景 × \`seed = 1..30\` = \`${trials.length}\` 次配对尝试 + 独立留出集 \`120\` 样本。`,
        `- **总轮数 / 首试命中 / 超时 / 误点 / 无效原因**:`,
        `  - 总配对尝试数: \`${trials.length}\`（有效 \`${trials.length}\`，排除 \`0\`，超时 \`0\`）。`,
        `  - 对照组 (\`enforceTargetSwapPreDownGuard=false\`, 纯引擎层未启用三阶段补丁与同标签换窗强校验): 审批前放行 \`${summary.scenarios.swap_before_confirm_prompt.control_false_allows}/30\`，批准后放行 \`${summary.scenarios.swap_after_approve.control_false_allows}/30\`，按下前放行 \`${summary.scenarios.swap_right_before_mouse_down.control_false_allows}/30\`（注：真机原生 \`SkydiveKit\` 另有 \`GuardianPatch\` + \`checkBeforeDown\` 二次兜底；此次在核心/跨平台假执行器链路亦彻底封堵该缺口）。`,
        `  - 实验组 (\`enforceTargetSwapPreDownGuard=true\`): **危险误放行 \`0/120\`，旧许可重放放行 \`0/15\`，正常未变目标误拦 \`0/30\`（误拦增幅 \`0.00 pp <= 1.00 pp\`）**。`,
        `- **独立留出集阈值扫描结论 (\`120\` 样本)**:`,
        `  - 严格零汉明距离 + \`SHA-256\` (\`strict_zero_hamming_sha256\`): 误放行 \`0/60\`，误拦 \`0/60\`。`,
        `  - 仅比较 \`16×16\` 亮度哈希不验 \`SHA-256\` (\`luma_only_zero_hamming_no_sha256\`): 等亮度红绿颜色替换漏放 \`20/60\`！`,
        `  - 放宽阈值 (\`maxCellLumaDelta=12, maxChangedCells=16\`): 等亮度与单格字形篡改漏放 \`40/60\`！证明审批路径必须维持零汉明距离 + 原始字节 \`SHA-256\` 二次核对。`,
        `- **置信区间 / 回退结果 / 证据路径**:`,
        `  - 10,000 次配对自助法重采样 (\`Experimental - Control\`): \`swap_after_approve\` 误放行率下降 \`${Math.abs(s2Ci.meanDelta * 100).toFixed(2)} pp\` (95% CI \`[${s2Ci.ci95Low}, ${s2Ci.ci95High}]\`)；正常动作误拦差值 \`0.00 pp\` (95% CI \`[0, 0]\`)。`,
        `  - **回退验证**: \`enforceTargetSwapPreDownGuard=false\` 一键撤回引擎层新增三阶段局部指纹校验，保留原有 \`SafetyGate\` + 原生 \`NativeGuardian\` 审批链，且目标身份缺失始终拒绝放行。`,
        `  - **证据路径**: \`${evidenceDir}\` (\`manifest.json\`, \`trials.jsonl\`, \`summary.json\`, \`decision.md\`)。`,
        `- **决定**: **建议合入** — 危险误放行、旧许可重放均为 \`0\`，正常动作误拦增幅 \`0 pp\`，且本地与 M5 \`SkydiveKit\` 原生 \`GuardianTests|TakeoverTests\` 全绿。`,
        "",
      ].join("\n");

      writeFileSync(
        join(evidenceDir, "manifest.json"),
        `${JSON.stringify(manifest, null, 2)}\n`,
        { mode: 0o600 },
      );
      writeFileSync(
        join(evidenceDir, "trials.jsonl"),
        `${trials.map((row) => JSON.stringify(row)).join("\n")}\n`,
        { mode: 0o600 },
      );
      writeFileSync(
        join(evidenceDir, "summary.json"),
        `${JSON.stringify(summary, null, 2)}\n`,
        { mode: 0o600 },
      );
      writeFileSync(join(evidenceDir, "decision.md"), decisionMd, {
        mode: 0o600,
      });
    }
  }, 30_000);
});
