import { createRequire } from "node:module";
import { describe, expect, it } from "vitest";
import {
  CompanionExecutor,
  LiveHistory,
  LiveLedger,
  LiveLoop,
  SlowGear,
  computeRoi512Plan,
  extractLeadingInlineRoiZoomDirective,
  isSingleTargetSlowGroundingPlan,
  parseLiveCommand,
  resolveRoiConsistencyRefinement,
  shouldTriggerConditional4KRoiZoom,
  shouldTriggerHighResQuadrantRescue,
  slowReflectTurn,
  type ChatMessage,
  type LiveActionResult,
  type LiveCommand,
  type LiveFrame,
  type LiveFrameSource,
  type LiveFreshFrameResult,
  type LiveSlowCompletion,
} from "../packages/core/src/index.js";

const requireFromCore = createRequire(
  new URL("../packages/core/package.json", import.meta.url),
);
const jpegJs = requireFromCore("jpeg-js") as {
  encode: (
    img: { width: number; height: number; data: Uint8Array },
    quality: number,
  ) => { data: Uint8Array };
};

function makeTestJpeg(width = 64, height = 48, fill = 90): Uint8Array {
  const rgba = new Uint8Array(width * height * 4);
  for (let i = 0; i < width * height; i += 1) {
    rgba[i * 4] = fill;
    rgba[i * 4 + 1] = fill;
    rgba[i * 4 + 2] = fill;
    rgba[i * 4 + 3] = 255;
  }
  const encoded = jpegJs.encode({ width, height, data: rgba }, 80);
  return new Uint8Array(
    encoded.data.buffer,
    encoded.data.byteOffset,
    encoded.data.byteLength,
  );
}

function makeFrame(
  opts: Partial<LiveFrame> & {
    width: number;
    height: number;
    sourceWidth: number;
    sourceHeight: number;
  },
): LiveFrame {
  return {
    seq: opts.seq ?? 1,
    companionSeq: opts.companionSeq ?? opts.seq ?? 1,
    frameGen: opts.frameGen ?? 1,
    ts: opts.ts ?? 1_000,
    jpeg: opts.jpeg ?? makeTestJpeg(64, 36, 110),
    width: opts.width,
    height: opts.height,
    sourceWidth: opts.sourceWidth,
    sourceHeight: opts.sourceHeight,
    ...(opts.secureInput !== undefined
      ? { secureInput: opts.secureInput }
      : {}),
    ...(opts.activeDisplayRect
      ? { activeDisplayRect: opts.activeDisplayRect }
      : {}),
  };
}

class StaticFrameSource implements LiveFrameSource {
  #frame: LiveFrame;
  constructor(frame: LiveFrame) {
    this.#frame = frame;
  }
  latest(): LiveFrame | undefined {
    return this.#frame;
  }
  async capture(): Promise<LiveFrame | undefined> {
    return this.#frame;
  }
  async waitFresh(): Promise<LiveFreshFrameResult> {
    return { frame: this.#frame, fresh: true };
  }
}

describe("WHI-2054: sub-grid ROI precision, single-target SlowPlan ROI recovery, and drag start-point ROI", () => {
  it("preserves 0.01 sub-grid precision in norm1000 and pixels across ROI refinement, grammar parsing, and CompanionExecutor projection", async () => {
    const frame6k = makeFrame({
      width: 1280,
      height: 720,
      sourceWidth: 6016,
      sourceHeight: 3384,
      activeDisplayRect: [0, 0, 6016, 3384],
    });
    const plan = computeRoi512Plan({
      frame: frame6k,
      coarseX: 500,
      coarseY: 500,
      coordinateSpace: "norm1000",
      cropSize: 512,
    });
    const refined = resolveRoiConsistencyRefinement({
      coarseX: 500,
      coarseY: 500,
      roiRectCoord: plan.coordRect,
      actualRect: plan.coordRect,
      roiImageWidth: 512,
      roiImageHeight: 512,
      stage2X: 537,
      stage2Y: 461,
      coordinateSpace: "norm1000",
    });
    expect(refined.accepted).toBe(true);
    // Exact target in 6016x3384 pixel space:
    // x0 = 2752, y0 = 1436, 512x512 crop -> expected px = (3026.944, 1672.032)
    // In norm1000: (503.15, 494.10). Previously Math.round snapped to (503, 494).
    expect(Number.isInteger(refined.x)).toBe(false);
    expect(refined.x).toBeCloseTo(503.15, 1);
    expect(refined.y).toBeCloseTo(494.1, 1);
    expect(Math.abs((refined.x / 1000) * 6016 - 3026.944)).toBeLessThan(0.2);
    expect(Math.abs((refined.y / 1000) * 3384 - 1672.032)).toBeLessThan(0.2);

    // Pixels coordinate space on downscaled 4K -> 1280x720 also keeps 0.01 precision.
    const planPx = computeRoi512Plan({
      frame: frame6k,
      coarseX: 640,
      coarseY: 360,
      coordinateSpace: "pixels",
      cropSize: 512,
    });
    const refinedPx = resolveRoiConsistencyRefinement({
      coarseX: 640,
      coarseY: 360,
      roiRectCoord: planPx.coordRect,
      actualRect: planPx.coordRect,
      roiImageWidth: 512,
      roiImageHeight: 512,
      stage2X: 275,
      stage2Y: 236,
      coordinateSpace: "pixels",
      frameWidth: 1280,
      frameHeight: 720,
    });
    expect(refinedPx.accepted).toBe(true);
    expect(Number.isInteger(refinedPx.x)).toBe(false);
    expect(refinedPx.x).toBeGreaterThan(640);
    expect(refinedPx.y).toBeLessThan(360);

    // Grammar preserves 2-decimal precision on both explicit norm1000 and 0..1 fractional pairs, normalizing -0.
    const parsedClick = parseLiveCommand("click 503.15 494.1");
    expect(parsedClick?.args.x).toBe(503.15);
    expect(parsedClick?.args.y).toBe(494.1);
    const parsedDrag = parseLiveCommand("drag 123.45 234.56 789.01 890.12");
    expect(parsedDrag?.args).toMatchObject({
      x1: 123.45,
      y1: 234.56,
      x2: 789.01,
      y2: 890.12,
    });
    const parsedUnitFrac = parseLiveCommand("click 0.50315 0.4941");
    expect(parsedUnitFrac?.args.x).toBe(503.15);
    expect(parsedUnitFrac?.args.y).toBe(494.1);
    const parsedNegZero = parseLiveCommand("click -0.001 0");
    expect(Object.is(parsedNegZero?.args.x, 0)).toBe(true);

    // CompanionExecutor projects fractional norm1000 click and drag coordinates to sub-pixel global points.
    const sentCmds: Array<{
      verb?: string;
      target?: { x: number; y: number };
      end_target?: { x: number; y: number };
    }> = [];
    const execRef: { current?: CompanionExecutor } = {};
    const executor = new CompanionExecutor({
      transport: {
        isClientConnected: true,
        sendJson(type, data) {
          if (type === "computer.commands") {
            const payload = data as unknown as {
              cmd_id?: string;
              cmds?: Array<{
                verb?: string;
                target?: { x: number; y: number };
                end_target?: { x: number; y: number };
              }>;
            };
            const cmd = payload.cmds?.[0];
            if (cmd) sentCmds.push(cmd);
            queueMicrotask(() => {
              execRef.current?.onCommandResult({
                cmd_id: payload.cmd_id ?? "",
                ok: true,
                status: "succeeded",
                code: "ok",
              });
            });
          }
          return true;
        },
      },
      targetOs: "macos",
      getMode: () => "drive",
      getSessionId: () => "s-whi2054",
      getActiveTurnId: () => "t-whi2054",
      getCoordinateSpace: () => "norm1000",
    });
    execRef.current = executor;
    executor.onFrameMeta({
      seq: 1,
      frame_gen: 1,
      display_id: 1,
      width: 6016,
      height: 3384,
      scale: 1,
      active_display_rect: [0, 0, 6016, 3384],
      cursor: { x: 0, y: 0 },
      displays: [
        {
          display_id: 1,
          rect: [0, 0, 6016, 3384],
          scale: 1,
          is_active: true,
          is_primary: true,
        },
      ],
    });
    const clickRes = await executor.execute(
      parsedClick!,
      frame6k,
      new AbortController().signal,
    );
    expect(clickRes.ok).toBe(true);
    expect(sentCmds[0]?.target?.x).toBeCloseTo(3026.95, 1);
    expect(sentCmds[0]?.target?.y).toBeCloseTo(1672.03, 1);

    const dragRes = await executor.execute(
      parsedDrag!,
      frame6k,
      new AbortController().signal,
    );
    expect(dragRes.ok).toBe(true);
    expect(sentCmds[1]?.target?.x).toBeCloseTo((123.45 / 1000) * 6016, 1);
    expect(sentCmds[1]?.target?.y).toBeCloseTo((234.56 / 1000) * 3384, 1);
    expect(sentCmds[1]?.end_target?.x).toBeCloseTo((789.01 / 1000) * 6016, 1);
    expect(sentCmds[1]?.end_target?.y).toBeCloseTo((890.12 / 1000) * 3384, 1);
  });

  it("distinguishes direct single-target SlowPlans from multi-step prerequisite SlowPlans and restores Turn-2 1:1 ROI zoom", async () => {
    const groundingGoal = "Open contacts of the android machine";

    // Direct single-target SlowPlans MUST allow Stage-2 1:1 ROI zoom when SlowGear did not run roi_zoom.
    for (const plan of [
      "Click the Contacts icon in the Android emulator at 545 634",
      "Click the gear icon at 550 590, then emit done.",
      "1. Click the gear icon at 550 590\n2. Emit done",
      "Click the first chart type at 184 59 and stop",
      "Click the first chart type at 184 59 to open it",
      "Click the 'First' tab at 100 50 to open the first panel",
      "Click the 'Physical' tab at 137 103 to open the physical device panel",
      "Locate and click the Contacts icon at 545 634",
      "Find and click the Export icon at 545 634",
      "Click the Hotkey settings icon at 300 400",
      "Click the 'Scroll Up' button at 900 100",
      "Press the Submit button at 500 500",
      "点击联系人图标 545 634，然后结束",
      // Verbatim real M5 SlowGear milestone plans for single-target grounding (ScreenSpot-Pro & OSWorld-G):
      "Target exists: a context menu is open over the selected columns A-H with a 'Column Width...' entry. Step 1: click that 'Column Width...' menu item at approximately X 170 Y 235 (normalized). Step 2: after the Column Width dialog appears, stop with done. If the menu item is not where expected, first roi_zoom 130 110 120 220 to re-read the menu coordinates.",
      "The target exists: the Git/VCS menu is already open in PyCharm and shows 'Commit...' at normalized X 250 Y 114. Step 1: click 250 114 to open the Commit tool window (or commit dialog). Step 2: inspect the resulting frame — if a commit dialog/tool window appears with a commit message field and a 'Commit' button, that single click satisfies the requested target; stop with done. If instead a confirmation is needed, report and wait rather than committing external changes.",
      "1) Click the emulator's share icon in the Android emulator toolbar at normalized X 628 Y 703 (rightmost of the back/home/share row beneath the displayed photo). 2) Inspect the resulting frame to confirm a share sheet/dialog appeared; if a share target is presented, stop with done. If no share control exists there, probe roi_zoom 560 660 100 80 to verify the toolbar icons before concluding absent.",
      "Click the group collapse (minus) control above the grouped column band H..N at normalized 278 98, then verify the columns collapse.",
      "1) Zoom to confirm the cancel control: roi_zoom 500 425 220 80 (the 'Saving Screen Snapshot' progress dialog with its X close/cancel button sits near X 570 Y 460, X glyph approx X 660 Y 461). 2) Emit exactly one mutating command: click 660 461 (fallback to the dialog's X at the corrected coordinates from the zoom) to cancel snapshot saving. 3) Verify in the next frame that the 'Saving Screen Snapshot' dialog is gone, then done \"cancelled snapshot saving\".",
      "The target exists: VMware Fusion is frontmost with its File menu open and a 'New...' item visible at the top of that menu. Step 1: click the 'New...' menu item at normalized X Y 49 61 to start creating a new VM. Step 2: inspect the resulting frame; if the New Virtual Machine assistant sheet/window appears, the objective is complete — emit done. If a different dialog appears, pivot accordingly.",
      "The Word Design tab is open with the theme gallery visible and a theme labeled 'Crop' exists (second row, thumbnail near X 270 Y 190). Step 1: click the Crop theme thumbnail at X 270 Y 190. Step 2: verify the frame shows the Crop theme applied/selected, then done.",
      "The x-axis label 'Time (radians)' IS visible in the MATLAB Figure 1 window at approximately (480, 607) normalized. Step 1: click that label once (click 480 607) to select/enter edit mode for the x-axis label; then inspect the resulting frame and finish with done if the label edit target was activated.",
      "1) click 945 981 (right portion of the zoom slider in the Calc status bar, just left of the '+' at 960 981) 2) verify the zoom percentage in the status bar changes and finish with done.",
      "1) Click the zoom '+' magnifier in the status bar lower-right at normalized X 972 Y 981 (just left of the '100%' readout). 2) Inspect the next frame to confirm the zoom percentage increased above 100%. 3) Then done.",
      "Step 1: click the A9 cell in LibreOffice Calc at normalized X Y 83 335 (column A header at x~83, row 9 labeled 'No. 9' at y~335). Step 2: verify the Name Box shows A9 and the cell is highlighted, then finish with done.",
      "1) Click the Undo button (curved arrow icon) at 72 970 in the bottom-left toolbar of the GIMP window. 2) Inspect frame: if the open Colors menu intercepted the click, press Escape then click 72 970 again once. 3) done 'clicked undo'.",
      "Target exists: the Properties sidebar 'Lists' section (header at ~810 669) has a bullet-list icon at ~805 709 with its dropdown arrow immediately to the right at ~818 709. Step 1: roi_zoom 785 690 110 40 to pin the exact arrow pixel. Step 2: emit exactly one `click 818 709` (adjusted per zoom) and verify the list-style dropdown menu opens. Step 3: done \"clicked Lists bullet dropdown\".",
      // Quoted UI labels containing step-like tokens & location preambles:
      "Click 'Go to Step 1: Setup' at 200 300",
      'Click the "Section 1. Overview" tab at 200 300',
      "The Export icon is at 500 40. Click 500 40.",
      "The Contacts button is located at (545, 634). Step 1: click 545 634.",
      "Contacts icon is visible at 545 634. Step 1: click 545 634.",
    ]) {
      expect(isSingleTargetSlowGroundingPlan(plan, groundingGoal)).toBe(true);
    }

    // Multi-step prerequisite SlowPlans (including adversarial button names, step-2 traps, & raw DSL) MUST stay blocked.
    for (const plan of [
      "Click the File menu at 30 12, then click Export",
      "Click the Confirm button at 300 400, then click Export at 500 600",
      "1. Click the Done button at 400 500\n2. Click Save at 600 500",
      "Click Settings at 100 200 to verify the toggle, then click Export at 300 400",
      "1. Open the File menu at 30 12\n2. Verify Export is visible and click it",
      "Step 1: Click File menu at 30 12. Step 2: Verify the File menu opened, then click Export.",
      "Step 1: Click File menu at 30 12. Step 2: After the File menu opens, click Export.",
      "Step 1: Click File menu at 30 12. Step 2: If the File menu opens, click Export.",
      "Step 1: Click the File menu at 30 12. Step 2: If the Export submenu opens, click PDF; if not, stop with done.",
      "Step 1: Click Settings at 100 200. Step 2: If Bluetooth is still on, click the Bluetooth toggle at 500 300.",
      "Step 1: Click Settings at 100 200. Step 2: If the checkbox is not checked, click the checkbox at 500 300.",
      "1) 点击文件菜单 30 12。2) 如果导出按钮出现，点击导出 45 90；否则结束。",
      "1) 点击设置 100 200。2) 如果蓝牙开关未关闭，点击蓝牙开关 500 300。",
      "Step 1: Click File menu at 30 12. Step 2: If the File menu opens then click Export at 45 90.",
      "Step 1: Click File menu at 30 12. Step 2: If the File menu opens: click Export at 45 90.",
      "Step 1: Click File menu at 30 12. Step 2: Otherwise click Export at 45 90.",
      "Click the File menu at 30 12, then check the Export checkbox at 45 90",
      "Step 1: Click Settings at 100 200. Step 2: Check the Dark Mode checkbox at 500 300.",
      "Step 1: Click File menu at 30 12. Step 2: After the File menu opens, check the Export checkbox at 45 90.",
      "Step 1: Click the Delete button at 300 400. Step 2: Confirm the deletion dialog at 500 450.",
      "点击文件菜单 30 12，点击导出 45 90",
      "点击文件菜单 30 12；点击导出 45 90",
      "打开设置 100 200，关闭蓝牙 500 300",
      "点击搜索框 200 50，输入天气",
      "1) 点击文件菜单 30 12。2) 确认菜单展开后点击导出 45 90。",
      "1) 点击文件菜单 30 12。2) 观察到导出选项出现再点击导出 45 90。",
      "Click Settings at 100 200, then close the popup at 600 400",
      "Click the Search icon at 100 200 and search for Contacts",
      "Click Settings at 100 200, then uncheck Auto-update",
      "click 30 12; wait 500",
      "Click the File menu at 30 12; next click Export at 45 90",
      "Click the File menu at 30 12; after that click Export at 45 90",
      "Step 1: Click File menu at 30 12. Step 2: Check that the menu opened: click Export at 45 90.",
      "Step 1: Click File menu at 30 12. Step 2: Verify Export appears, next click Export at 45 90.",
      "Step 1: Click File menu at 30 12. Step 2: Confirm the menu opened and immediately click Export at 45 90.",
      "Click the File menu at 30 12. Click Export at 45 90.",
      "1) Open File menu at 30 12 2) Click Export at 45 90",
      "Step 1: roi_zoom 500 500 200 200. Step 2: Click File menu at 30 12. Step 3: Click Export at 45 90.",
      "Click the Stop button at 120 40 and then open_app Safari",
      "click 30 12\nclick 45 90",
      "scroll 500 500 down 240",
      "scroll 500 500 0 300",
      "press cmd+f",
      "Step 1: Open File menu at 30 12\nStep 2: Click Export at 45 90",
      "Open File menu at 30 12.\nClick Export at 45 90.",
      "Click the File menu (30, 12) -> Click Export (45, 90)",
      "Close the dialog at 700 300 before clicking Contacts",
      "First click the File menu at 30 12",
      "Open Settings first, then toggle Bluetooth",
      "1. Open File menu at 30 12\n2. Click Export",
      "First expand the sidebar, then click Extensions",
      "Scroll down to reveal the Contacts button",
      "Use hotkey cmd+f to search for Contacts",
      "先打开设置菜单再点击蓝牙",
    ]) {
      expect(isSingleTargetSlowGroundingPlan(plan, groundingGoal)).toBe(false);
    }

    // Multi-step user goals MUST stay rejected even when activePlan is a single click.
    expect(
      isSingleTargetSlowGroundingPlan(
        "Click Settings at 100 200",
        "计算 12×12",
      ),
    ).toBe(false);
    expect(
      isSingleTargetSlowGroundingPlan(
        "Click Settings at 100 200",
        "Open Settings and disable Bluetooth",
      ),
    ).toBe(false);

    const frame4k = makeFrame({
      width: 1280,
      height: 720,
      sourceWidth: 3840,
      sourceHeight: 2160,
    });

    const runAfterSlowScenario = async (slowPlan: string) => {
      let fastCalls = 0;
      let slowCalls = 0;
      let inspectCalls = 0;
      const dispatched: LiveCommand[] = [];

      const loop = new LiveLoop({
        model: {
          async *streamFast() {
            fastCalls += 1;
            if (fastCalls === 1) {
              // Turn 1 Fast misses on blurry 1280px 4K image -> wakes SlowGear.
              yield 'done "absent"\n';
            } else if (fastCalls === 2) {
              // Turn 2 Fast follows SlowGear's coarse coordinate hint.
              yield 'click 545 634\ndone "clicked"\n';
            } else {
              // Stage-2 ROI crops refine slightly off-center (non-integer norm1000).
              yield "click 562 481\n";
            }
          },
          async completeSlow(): Promise<LiveSlowCompletion> {
            slowCalls += 1;
            if (slowCalls === 1) {
              return {
                content: JSON.stringify({
                  goal_met: false,
                  keep_running: true,
                  next_plan: slowPlan,
                  user_reply: "",
                }),
                elapsedMs: 1,
              };
            }
            return {
              content: JSON.stringify({
                goal_met: true,
                keep_running: false,
                next_plan: "",
                user_reply: "",
              }),
              elapsedMs: 1,
            };
          },
          async prefill() {},
          async detectMaxModelLen() {
            return 131_072;
          },
        },
        executor: {
          beginTask() {},
          async endTask() {},
          async releaseAll() {},
          async execute(cmd): Promise<LiveActionResult> {
            dispatched.push(cmd);
            return { command: cmd, ok: true, startedAt: 1, finishedAt: 2 };
          },
        },
        frames: new StaticFrameSource(frame4k),
        getCoordinateSpace: () => "norm1000",
        hasHighConfidenceAxHit: () => false,
        inspectRoi: async ({ rect }) => {
          inspectCalls += 1;
          return {
            jpeg: makeTestJpeg(512, 512, 60),
            width: 512,
            height: 512,
            source: "companion_inspect",
            actualRect: rect,
          };
        },
        params: {
          postActionSettleMs: 0,
          postActionFreshTimeoutMs: 10,
          reflectMode: "smart",
        },
      });

      await loop.submitTask(groundingGoal);
      return { fastCalls, slowCalls, inspectCalls, dispatched };
    };

    // Direct single-target SlowPlan without roi_zoom -> Stage-2 1:1 ROI zoom fires on Turn 2!
    const directRes = await runAfterSlowScenario(
      "Click the Contacts icon in the Android emulator at 545 634, then stop.",
    );
    expect(directRes.slowCalls).toBeGreaterThanOrEqual(1);
    expect(directRes.inspectCalls).toBe(2); // 768 -> 512 on 4K
    expect(directRes.dispatched).toHaveLength(1);
    expect(directRes.dispatched[0]?.args.x).not.toBe(545);
    expect(Number.isInteger(directRes.dispatched[0]?.args.x)).toBe(false);

    // Multi-step prerequisite SlowPlan -> Stage-2 ROI zoom stays strictly blocked!
    const multiStepRes = await runAfterSlowScenario(
      "Click the Confirm button at 300 400, then click Export at 500 600.",
    );
    expect(multiStepRes.inspectCalls).toBe(0);
    expect(multiStepRes.dispatched).toHaveLength(1);
    expect(multiStepRes.dispatched[0]?.args.x).toBe(545);
    expect(multiStepRes.dispatched[0]?.args.y).toBe(634);
  });

  it("refines single-target drag start points via 1:1 ROI zoom while guarding direction, secureInput, motion, and quadrant rescue", async () => {
    const frame1080 = makeFrame({
      width: 1280,
      height: 720,
      sourceWidth: 1920,
      sourceHeight: 1080,
    });
    const frame4k = makeFrame({
      width: 1280,
      height: 720,
      sourceWidth: 3840,
      sourceHeight: 2160,
    });
    const frameSecure = makeFrame({
      width: 1280,
      height: 720,
      sourceWidth: 1920,
      sourceHeight: 1080,
      secureInput: true,
    });
    const frame720 = makeFrame({
      width: 1280,
      height: 720,
      sourceWidth: 1280,
      sourceHeight: 720,
    });
    const validDrag = parseLiveCommand("drag 500 500 850 500")!;
    const zeroDrag = parseLiveCommand("drag 500 500 501 500")!;

    expect(
      shouldTriggerConditional4KRoiZoom({
        command: validDrag,
        frame: frame1080,
        hasHighConfidenceAxHit: false,
        isMotionTurn: false,
        isTaskKind: true,
        isSpeculative: false,
        hasPriorTaskActions: false,
        hasActivePlan: false,
        targetGoal: "Drag the white right margin marker to the right",
      }),
    ).toBe(true);
    // Free-text drag goals MUST NOT trigger click-oriented 2x2 Quadrant Rescue!
    expect(
      shouldTriggerHighResQuadrantRescue(frame4k, {
        issue: "target_not_found",
        shouldContinue: true,
        mode: "drive",
        taskGoal: "Drag the Saturation slider to the right",
      }),
    ).toBe(false);
    expect(
      shouldTriggerHighResQuadrantRescue(frame4k, {
        issue: "target_not_found",
        shouldContinue: true,
        mode: "drive",
        taskGoal: "拖动滑块到右边",
      }),
    ).toBe(false);
    // Non-downscaled 1280x720, zero-length drags, secureInput, motion, and prior actions stay disabled.
    for (const overrides of [
      { frame: frame720 },
      { frame: frameSecure },
      { command: zeroDrag },
      { isMotionTurn: true },
      { hasPriorTaskActions: true },
      { hasQueuedGuiFollowup: true },
    ]) {
      expect(
        shouldTriggerConditional4KRoiZoom({
          command: validDrag,
          frame: frame1080,
          hasHighConfidenceAxHit: false,
          isMotionTurn: false,
          isTaskKind: true,
          isSpeculative: false,
          targetGoal: "Drag the Saturation slider to the right",
          ...overrides,
        }),
      ).toBe(false);
    }

    const runDragCase = async (dragLine: string, stage2Line: string) => {
      const prompts: ChatMessage[][] = [];
      const dispatched: LiveCommand[] = [];
      let inspectCalls = 0;

      const loop = new LiveLoop({
        model: {
          async *streamFast(msgs) {
            prompts.push(msgs);
            if (prompts.length === 1) {
              yield `${dragLine}\ndone "dragged"\n`;
            } else {
              yield `${stage2Line}\n`;
            }
          },
          async completeSlow(): Promise<LiveSlowCompletion> {
            return {
              content: JSON.stringify({
                goal_met: true,
                keep_running: false,
                next_plan: "",
                user_reply: "",
              }),
              elapsedMs: 1,
            };
          },
          async prefill() {},
          async detectMaxModelLen() {
            return 131_072;
          },
        },
        executor: {
          beginTask() {},
          async endTask() {},
          async releaseAll() {},
          async execute(cmd): Promise<LiveActionResult> {
            dispatched.push(cmd);
            return { command: cmd, ok: true, startedAt: 1, finishedAt: 2 };
          },
        },
        frames: new StaticFrameSource(frame1080),
        getCoordinateSpace: () => "norm1000",
        hasHighConfidenceAxHit: () => false,
        inspectRoi: async ({ rect }) => {
          inspectCalls += 1;
          return {
            jpeg: makeTestJpeg(512, 512, 60),
            width: 512,
            height: 512,
            source: "companion_inspect",
            actualRect: rect,
          };
        },
        params: {
          postActionSettleMs: 0,
          postActionFreshTimeoutMs: 10,
          reflectMode: "smart",
        },
      });

      await loop.submitTask("Drag the white right margin marker to the right");
      return { prompts, dispatched, inspectCalls };
    };

    // Normal drag start refinement: refines (x1, y1), keeps (x2, y2) untouched, asks for grab handle.
    const refinedDrag = await runDragCase(
      "drag 500 500 850 500",
      "click 560 470",
    );
    expect(refinedDrag.inspectCalls).toBe(1);
    expect(JSON.stringify(refinedDrag.prompts[1])).toContain("drag start");
    expect(refinedDrag.dispatched).toHaveLength(1);
    expect(refinedDrag.dispatched[0]?.verb).toBe("drag");
    expect(refinedDrag.dispatched[0]?.args.x1).toBeGreaterThan(500);
    expect(refinedDrag.dispatched[0]?.args.y1).toBeLessThan(500);
    expect(refinedDrag.dispatched[0]?.args.x2).toBe(850);
    expect(refinedDrag.dispatched[0]?.args.y2).toBe(500);

    // Stage-2 replying `drag X1 Y1 X2 Y2` is accepted cleanly as start-point refinement without wasting a zoom-out hop.
    const dragEchoRefined = await runDragCase(
      "drag 500 500 850 500",
      "drag 560 470 900 470",
    );
    expect(dragEchoRefined.inspectCalls).toBe(1);
    expect(dragEchoRefined.dispatched[0]?.args.x1).toBeGreaterThan(500);
    expect(dragEchoRefined.dispatched[0]?.args.x2).toBe(850);

    // Collapse guard: if Stage-2 refinement would move start within <4 units of end (516, 500), keep original drag.
    const collapsedDrag = await runDragCase(
      "drag 500 500 516 500",
      "click 560 500",
    );
    expect(collapsedDrag.inspectCalls).toBe(1);
    expect(collapsedDrag.dispatched[0]?.args.x1).toBe(500);
    expect(collapsedDrag.dispatched[0]?.args.x2).toBe(516);

    // Direction-reversal guard: refining start past destination (500->520 becomes 526->520) MUST fall back to original drag.
    const reversedDrag = await runDragCase(
      "drag 500 500 520 500",
      "click 598 500", // +0.098 * 266.67 = +26.1 -> 526.13, reversing +20 into -6.13!
    );
    expect(reversedDrag.inspectCalls).toBe(1);
    expect(reversedDrag.dispatched[0]?.args.x1).toBe(500);
    expect(reversedDrag.dispatched[0]?.args.x2).toBe(520);
  });

  it("auto-executes Step-1 inline SlowGear roi_zoom, adds downscale-aware pre-absent guidance without leaking px, and preserves Stage-2 snapping after wide SlowGear roi_zoom", async () => {
    // 1) extractLeadingInlineRoiZoomDirective catches Step-1 inline roi_zoom while ignoring post-click / conditional fallbacks.
    expect(
      extractLeadingInlineRoiZoomDirective(
        "1) Zoom to confirm the cancel control: roi_zoom 500 425 220 80 (dialog sits near X 570 Y 460). 2) click 660 461",
      ),
    ).toEqual({
      raw: "roi_zoom 500 425 220 80",
      x: 500,
      y: 425,
      width: 220,
      height: 80,
    });
    expect(
      extractLeadingInlineRoiZoomDirective(
        "Target exists: sidebar has arrow near 818 709. Step 1: roi_zoom 785 690 110 40 to pin the exact arrow pixel. Step 2: click 818 709.",
      ),
    ).toEqual({
      raw: "roi_zoom 785 690 110 40",
      x: 785,
      y: 690,
      width: 110,
      height: 40,
    });
    expect(
      extractLeadingInlineRoiZoomDirective(
        "1) roi_zoom 0.40 0.20 0.10 0.15 to verify icons 2) click 450 275",
      ),
    ).toEqual({
      raw: "roi_zoom 0.40 0.20 0.10 0.15",
      x: 400,
      y: 200,
      width: 100,
      height: 150,
    });
    // Conditional fallbacks, post-click re-zooms, Step-2+, negated, and tool directives MUST NOT trigger inline auto-execution.
    for (const ignored of [
      "Step 1: click 170 235. Step 2: after dialog appears, stop with done. If not where expected, first roi_zoom 130 110 120 220.",
      "1) Click 628 703. 2) Inspect frame; if no share control exists, probe roi_zoom 560 660 100 80.",
      "Click 277 99, then roi_zoom 250 80 80 60 to confirm.",
      "Step 1: open the File menu at 30 12. Step 2: roi_zoom 30 12 200 200 to find Export.",
      "Step 1: close the popup at 600 400. Step 2: roi_zoom 500 500 200 200.",
      "Step 1: select the Advanced tab at 200 100. Step 2: roi_zoom 300 300 200 200.",
      "Do not roi_zoom 100 200 300 400; target is clearly visible.",
      "Wait 500ms, then roi_zoom 100 200 300 400.",
      "After the dialog appears, roi_zoom 100 200 300 400.",
      "Already ran roi_zoom 100 200 300 400 earlier; look elsewhere.",
      "run_shell echo roi_zoom 100 200 300 400",
      "run_bash grep -n roi_zoom 100 200 300 400 app.log",
      "run_code // test roi_zoom 100 200 300 400\nreturn 42;",
      "recall_history roi_zoom 100 200 300 400",
    ]) {
      expect(extractLeadingInlineRoiZoomDirective(ignored)).toBeUndefined();
    }
    // Benign declarative preamble mentioning "is already open" before Step 1 roi_zoom MUST still be accepted.
    expect(
      extractLeadingInlineRoiZoomDirective(
        "Target exists: the Git menu is already open. Step 1: roi_zoom 200 80 120 120.",
      ),
    ).toEqual({
      raw: "roi_zoom 200 80 120 120",
      x: 200,
      y: 80,
      width: 120,
      height: 120,
    });

    // 2) slowReflectTurn emits downscale pre-absent guidance without leaking pixel dims in norm1000 mode, and omits it on native 1280x720.
    const reflect4kNorm = slowReflectTurn({
      ts: 1_700_000_000_000,
      goal: "fire icon",
      step: 1,
      maxSteps: 3,
      executed: [],
      postFrame: {
        seq: 1,
        width: 1280,
        height: 720,
        sourceWidth: 3840,
        sourceHeight: 2160,
      },
      warnings: [],
      coordinateSpace: "norm1000",
    });
    expect(reflect4kNorm).toContain("downscaled (~3.0×)");
    expect(reflect4kNorm).toContain("roi_zoom X Y W H");
    expect(reflect4kNorm).not.toContain("3840");
    expect(reflect4kNorm).not.toContain("1280");
    expect(reflect4kNorm).not.toContain(" px");

    const reflectNative1280 = slowReflectTurn({
      ts: 1_700_000_000_000,
      goal: "fire icon",
      step: 1,
      maxSteps: 3,
      executed: [],
      postFrame: {
        seq: 1,
        width: 1280,
        height: 720,
        sourceWidth: 1280,
        sourceHeight: 720,
      },
      warnings: [],
      coordinateSpace: "norm1000",
    });
    expect(reflectNative1280).not.toContain("downscaled (~");

    // 3) SlowGear auto-executes Step-1 inline roi_zoom, injects quarter-grid linear anchors, deduplicates repeats, and classifies wide vs tight crops.
    const frame4k = makeFrame({
      width: 1280,
      height: 720,
      sourceWidth: 3840,
      sourceHeight: 2160,
    });
    const runSlowInline = async (
      slowReplies: readonly string[],
      cropDims: { width: number; height: number },
    ) => {
      let slowIdx = 0;
      const slowPrompts: string[] = [];
      let roiCalls = 0;
      const ledger = new LiveLedger({ systemPrompt: "sys" });
      const history = new LiveHistory();
      const slow = new SlowGear({
        model: {
          async *streamFast() {},
          async completeSlow(messages): Promise<LiveSlowCompletion> {
            slowPrompts.push(JSON.stringify(messages.at(-1)));
            const content =
              slowReplies[Math.min(slowIdx, slowReplies.length - 1)]!;
            slowIdx += 1;
            return { content, elapsedMs: 1 };
          },
          async prefill() {},
          async detectMaxModelLen() {
            return 131_072;
          },
        },
        ledger,
        history,
        getCoordinateSpace: () => "norm1000",
        inspectRoi: async (params) => {
          roiCalls += 1;
          return {
            jpeg: makeTestJpeg(cropDims.width, cropDims.height, 70),
            width: cropDims.width,
            height: cropDims.height,
            source: "companion_inspect",
            clampedRect: params.rect,
          };
        },
      });
      const out = await slow.reflect({
        goal: "printer icon",
        step: 1,
        maxSteps: 3,
        executed: [],
        postFrame: frame4k,
        warnings: [],
        signal: new AbortController().signal,
      });
      return { out, roiCalls, slowPrompts };
    };

    // Wide inline roi_zoom (300x150 in norm1000 on 4K = 1152x324 src px) -> usedRoiZoom=true.
    const wideInline = await runSlowInline(
      [
        JSON.stringify({
          goal_met: false,
          keep_running: true,
          next_plan:
            "Step 1: roi_zoom 0 0 300 150 to locate the printer icon. Step 2: click 125 30.",
          user_reply: "",
        }),
        JSON.stringify({
          goal_met: false,
          keep_running: true,
          next_plan: "click 125 30",
          user_reply: "",
        }),
      ],
      { width: 640, height: 320 },
    );
    expect(wideInline.roiCalls).toBe(1);
    expect(wideInline.out.usedRoiZoom).toBe(true);
    expect(wideInline.out.decision.nextActionPlan).toBe("click 125 30");
    expect(wideInline.slowPrompts[1]).toContain("x=0..300, y=0..150");
    expect(wideInline.slowPrompts[1]).toContain(
      "anchors X: 25%=75, 50%=150, 75%=225",
    );

    // Repeated identical inline roi_zoom MUST NOT loop (deduped cleanly after 1 call).
    const dedupInline = await runSlowInline(
      [
        JSON.stringify({
          goal_met: false,
          keep_running: true,
          next_plan: "Step 1: roi_zoom 400 280 80 80. Step 2: click 420 310.",
          user_reply: "",
        }),
      ],
      { width: 307, height: 173 },
    );
    expect(dedupInline.roiCalls).toBe(1);
    expect(dedupInline.out.usedRoiZoom).toBe(true);
  });

  it("vetoes Turn-1 double-noop Stage-2 clicks once with negative feedback and wakes SlowGear on downscaled say-only click give-ups without affecting pure Q&A", async () => {
    const frame4k = makeFrame({
      width: 1280,
      height: 720,
      sourceWidth: 3840,
      sourceHeight: 2160,
    });

    // 1) Turn-1 click gets explicit `noop` on BOTH initial crop and wide zoom-out ->
    //    vetoed before dispatch, SlowGear receives negative-feedback warning, and Turn-2 executes corrected click!
    let fastIdx = 0;
    let slowIdx = 0;
    const slowInputs: string[] = [];
    const dispatchedVeto: LiveCommand[] = [];
    const vetoLoop = new LiveLoop({
      model: {
        async *streamFast() {
          fastIdx += 1;
          if (fastIdx === 1) {
            yield 'click 905 925\ndone "clicked"\n';
          } else if (fastIdx === 2 || fastIdx === 3) {
            // Hop 1 (768px) + Hop 2 (1024px zoom-out) both explicitly return `noop`.
            yield "noop\n";
          } else if (fastIdx === 4) {
            // Turn-2 Fast follows SlowGear's corrected region.
            yield 'click 570 500\ndone "clicked"\n';
          } else {
            // Stage-2 confirms target at center of corrected region.
            yield "click 500 500\n";
          }
        },
        async completeSlow(messages): Promise<LiveSlowCompletion> {
          slowIdx += 1;
          slowInputs.push(JSON.stringify(messages.at(-1)));
          if (slowIdx === 1) {
            return {
              content: JSON.stringify({
                goal_met: false,
                keep_running: true,
                next_plan: "click 570 500",
                user_reply: "",
              }),
              elapsedMs: 1,
            };
          }
          return {
            content: JSON.stringify({
              goal_met: true,
              keep_running: false,
              next_plan: "",
              user_reply: "",
            }),
            elapsedMs: 1,
          };
        },
        async prefill() {},
        async detectMaxModelLen() {
          return 131_072;
        },
      },
      executor: {
        beginTask() {},
        async endTask() {},
        async releaseAll() {},
        async execute(cmd): Promise<LiveActionResult> {
          dispatchedVeto.push(cmd);
          return { command: cmd, ok: true, startedAt: 1, finishedAt: 2 };
        },
      },
      frames: new StaticFrameSource(frame4k),
      getCoordinateSpace: () => "norm1000",
      hasHighConfidenceAxHit: () => false,
      inspectRoi: async () => ({
        jpeg: makeTestJpeg(512, 512, 70),
        width: 512,
        height: 512,
        source: "companion_inspect",
      }),
      params: {
        maxStepsPerTask: 3,
        maxConsecutiveStalledBursts: 1,
        postActionSettleMs: 0,
        postActionFreshTimeoutMs: 10,
        reflectMode: "smart",
      },
    });
    const vetoRes = await vetoLoop.submitTask("change python interpreter");
    expect(vetoRes.status).toBe("completed");
    expect(slowInputs[0]).toContain("explicitly returned noop");
    expect(slowInputs[0]).toContain("(905, 925)");
    expect(slowInputs[0]).not.toContain(
      "Fast gear produced no executable commands",
    );
    expect(slowInputs[0]).not.toContain(
      "Fast gear replied without executing any click",
    );
    // Each proposal has two crop checks. A direct correction needs no quadrant scan.
    expect(fastIdx).toBe(6);
    expect(dispatchedVeto).toHaveLength(1);
    expect(dispatchedVeto[0]?.args.x).toBeCloseTo(570, 0);
    expect(dispatchedVeto[0]?.args.y).toBeCloseTo(500, 0);

    // 2) Downscaled drive click goal where Fast emits only `say "..."` + `done "absent"` MUST wake SlowGear (not silently finish).
    let sayOnlySlowCalls = 0;
    const sayOnlyDispatched: LiveCommand[] = [];
    let sayFastIdx = 0;
    const sayLoop = new LiveLoop({
      model: {
        async *streamFast() {
          sayFastIdx += 1;
          if (sayFastIdx === 1) {
            yield 'say "I cannot see AutoSave."\ndone "absent"\n';
          } else {
            yield 'click 120 35\ndone "clicked"\n';
          }
        },
        async completeSlow(): Promise<LiveSlowCompletion> {
          sayOnlySlowCalls += 1;
          if (sayOnlySlowCalls === 1) {
            return {
              content: JSON.stringify({
                goal_met: false,
                keep_running: true,
                next_plan: "click 120 35",
                user_reply: "",
              }),
              elapsedMs: 1,
            };
          }
          return {
            content: JSON.stringify({
              goal_met: true,
              keep_running: false,
              next_plan: "",
              user_reply: "",
            }),
            elapsedMs: 1,
          };
        },
        async prefill() {},
        async detectMaxModelLen() {
          return 131_072;
        },
      },
      executor: {
        beginTask() {},
        async endTask() {},
        async releaseAll() {},
        async execute(cmd): Promise<LiveActionResult> {
          sayOnlyDispatched.push(cmd);
          return { command: cmd, ok: true, startedAt: 1, finishedAt: 2 };
        },
      },
      frames: new StaticFrameSource(frame4k),
      getCoordinateSpace: () => "norm1000",
      hasHighConfidenceAxHit: () => true,
      params: {
        maxStepsPerTask: 3,
        postActionSettleMs: 0,
        postActionFreshTimeoutMs: 10,
        reflectMode: "smart",
      },
    });
    await sayLoop.submitTask("turn on autosave");
    expect(sayOnlySlowCalls).toBeGreaterThanOrEqual(1);
    expect(sayOnlyDispatched.some((c) => c.verb === "click")).toBe(true);

    // 3) Pure Q&A `say + done` on 4K (including prompts starting with "Check"/"Which ... choose") MUST STILL skip SlowGear.
    for (const qaGoal of [
      "What time is it on screen?",
      "Check what time it is on screen",
      "Check if the build passed",
      "Which button should I choose?",
    ]) {
      let qaSlowCalls = 0;
      const qaLoop = new LiveLoop({
        model: {
          async *streamFast() {
            yield 'say "It is 3:00 PM."\ndone "answered"\n';
          },
          async completeSlow(): Promise<LiveSlowCompletion> {
            qaSlowCalls += 1;
            return {
              content: JSON.stringify({
                goal_met: true,
                keep_running: false,
                next_plan: "",
                user_reply: "",
              }),
              elapsedMs: 1,
            };
          },
          async prefill() {},
          async detectMaxModelLen() {
            return 131_072;
          },
        },
        executor: {
          beginTask() {},
          async endTask() {},
          async releaseAll() {},
          async execute(cmd): Promise<LiveActionResult> {
            return { command: cmd, ok: true, startedAt: 1, finishedAt: 2 };
          },
        },
        frames: new StaticFrameSource(frame4k),
        getCoordinateSpace: () => "norm1000",
        params: {
          maxStepsPerTask: 3,
          postActionSettleMs: 0,
          postActionFreshTimeoutMs: 10,
          reflectMode: "smart",
        },
      });
      const qaRes = await qaLoop.submitTask(qaGoal);
      expect(qaRes.status).toBe("completed");
      expect(qaSlowCalls).toBe(0);
    }

    // 4) SlowGear.reflect() tool precedence: run_shell / run_code / recall_history MUST win over embedded `roi_zoom` text.
    let shellRan = 0;
    let roiHijacked = 0;
    let precIdx = 0;
    const precSlow = new SlowGear({
      model: {
        async *streamFast() {},
        async completeSlow(): Promise<LiveSlowCompletion> {
          precIdx += 1;
          if (precIdx === 1) {
            return {
              content: JSON.stringify({
                goal_met: false,
                keep_running: true,
                next_plan: "run_shell echo roi_zoom 100 200 300 400",
                user_reply: "",
              }),
              elapsedMs: 1,
            };
          }
          return {
            content: JSON.stringify({
              goal_met: true,
              keep_running: false,
              next_plan: "",
              user_reply: "done",
            }),
            elapsedMs: 1,
          };
        },
        async prefill() {},
        async detectMaxModelLen() {
          return 131_072;
        },
      },
      ledger: new LiveLedger({ systemPrompt: "sys" }),
      history: new LiveHistory(),
      shellRunner: async () => {
        shellRan += 1;
        return { ok: true, summary: "ok", stdout: "roi_zoom 100 200 300 400" };
      },
      inspectRoi: async () => {
        roiHijacked += 1;
        return undefined;
      },
    });
    await precSlow.reflect({
      goal: "Check shell output",
      step: 1,
      maxSteps: 3,
      executed: [],
      postFrame: frame4k,
      warnings: [],
      signal: new AbortController().signal,
    });
    expect(shellRan).toBe(1);
    expect(roiHijacked).toBe(0);

    // 5) Even after a tight 1080p SlowGear `roi_zoom` (192x54 strip), Stage-2 exact-float
    //    snapping MUST still run on the next Fast click so LLM mental-arithmetic drift
    //    (e.g. snapping to 50% crop midpoint y=975) is corrected to sub-grid precision, AND
    //    a double `noop` after Slow review must still withhold the click.
    const frame1080 = makeFrame({
      width: 1280,
      height: 720,
      sourceWidth: 1920,
      sourceHeight: 1080,
    });
    const runPostSlowSnap = async (stage2Lines: readonly string[]) => {
      let fIdx = 0;
      let sIdx = 0;
      let s2Idx = 0;
      let inspectCount = 0;
      const execCmds: LiveCommand[] = [];
      const loop = new LiveLoop({
        model: {
          async *streamFast() {
            fIdx += 1;
            if (fIdx === 1) {
              yield 'done "absent"\n';
            } else if (fIdx === 2) {
              yield 'click 978 975\ndone "clicked"\n';
            } else {
              const line = stage2Lines[s2Idx] ?? "noop\n";
              s2Idx += 1;
              yield line;
            }
          },
          async completeSlow(): Promise<LiveSlowCompletion> {
            sIdx += 1;
            if (sIdx === 1) {
              return {
                content: JSON.stringify({
                  goal_met: false,
                  keep_running: true,
                  next_plan: "roi_zoom 900 950 100 50",
                  user_reply: "",
                }),
                elapsedMs: 1,
              };
            }
            if (sIdx === 2) {
              return {
                content: JSON.stringify({
                  goal_met: false,
                  keep_running: true,
                  next_plan: "click 978 975",
                  user_reply: "",
                }),
                elapsedMs: 1,
              };
            }
            return {
              content: JSON.stringify({
                goal_met: true,
                keep_running: false,
                next_plan: "",
                user_reply: "clicked",
              }),
              elapsedMs: 1,
            };
          },
          async prefill() {},
          async detectMaxModelLen() {
            return 131_072;
          },
        },
        executor: {
          beginTask() {},
          async endTask() {},
          async releaseAll() {},
          async execute(cmd): Promise<LiveActionResult> {
            execCmds.push(cmd);
            return { command: cmd, ok: true, startedAt: 1, finishedAt: 2 };
          },
        },
        frames: new StaticFrameSource(frame1080),
        getCoordinateSpace: () => "norm1000",
        hasHighConfidenceAxHit: () => false,
        inspectRoi: async ({ rect }) => {
          inspectCount += 1;
          return {
            jpeg: makeTestJpeg(64, 64, 42),
            width: 512,
            height: 512,
            source: "companion_inspect",
            actualRect: rect,
          };
        },
        params: {
          maxStepsPerTask: 3,
          postActionSettleMs: 0,
          postActionFreshTimeoutMs: 10,
          reflectMode: "smart",
        },
      });
      await loop.submitTask("Click on the '+' in the lower right corner");
      return { execCmds, inspectCount, slowRounds: sIdx };
    };

    const snapped = await runPostSlowSnap(["click 880 976\n"]);
    const snappedGui = snapped.execCmds.filter((c) => c.kind === "gui");
    // 1 SlowGear roi_zoom + 1 Stage-2 512px fast_agree hop = 2 inspect calls.
    expect(snapped.inspectCount).toBe(2);
    expect(snappedGui).toHaveLength(1);
    expect(snappedGui[0]?.args.x).toBeCloseTo(968, 2);
    expect(snappedGui[0]?.args.y).toBeCloseTo(988.62, 2);

    // A Slow crop alone cannot override a failed precision check.
    const fallbackPostSlow = await runPostSlowSnap(["noop\n", "noop\n"]);
    const fallbackGui = fallbackPostSlow.execCmds.filter(
      (c) => c.kind === "gui",
    );
    expect(fallbackGui).toHaveLength(0);
    expect(fallbackPostSlow.slowRounds).toBe(3);
  });

  it("enforces PR #89 review invariants: read-only prohibitions, user-confirmation pause, comma-less conditionals, drag reply validation, trailing inline-roi conditions, speech-only quadrant rescue, and post-guard drag logging", async () => {
    const frame4k = makeFrame({
      width: 1280,
      height: 720,
      sourceWidth: 3840,
      sourceHeight: 2160,
    });
    const frame1080 = makeFrame({
      width: 1280,
      height: 720,
      sourceWidth: 1920,
      sourceHeight: 1080,
    });

    // 1) P1 — Read-only Chinese prohibition ("只告诉我删除按钮在哪里，不要点击。") and
    //    negative-answer Q&A ("Check if the build passed") MUST NOT wake Slow, run
    //    quadrant rescue, or emit a rescue click plan.
    expect(
      shouldTriggerHighResQuadrantRescue(frame4k, {
        issue: "target_not_found",
        shouldContinue: true,
        mode: "drive",
        taskGoal: "只告诉我删除按钮在哪里，不要点击。",
      }),
    ).toBe(false);
    expect(
      shouldTriggerHighResQuadrantRescue(frame4k, {
        issue: "target_not_found",
        shouldContinue: true,
        mode: "drive",
        taskGoal: "Check if the build passed",
      }),
    ).toBe(false);

    // 1a) Read-only prohibition with bare `done "没找到"` wakes Slow, Slow concludes,
    //     MUST NOT launch quadrant rescue or dispatch any GUI click.
    let roInspectCalls = 0;
    const roDispatched: LiveCommand[] = [];
    const roLoop = new LiveLoop({
      model: {
        async *streamFast() {
          yield 'done "没找到"\n';
        },
        async completeSlow(): Promise<LiveSlowCompletion> {
          return {
            content: JSON.stringify({
              goal_met: true,
              keep_running: false,
              next_plan: "",
              user_reply: "当前画面中没有找到删除按钮。",
            }),
            elapsedMs: 1,
          };
        },
        async prefill() {},
        async detectMaxModelLen() {
          return 131_072;
        },
      },
      executor: {
        beginTask() {},
        async endTask() {},
        async releaseAll() {},
        async execute(cmd): Promise<LiveActionResult> {
          roDispatched.push(cmd);
          return { command: cmd, ok: true, startedAt: 1, finishedAt: 2 };
        },
      },
      frames: new StaticFrameSource(frame4k),
      getCoordinateSpace: () => "norm1000",
      hasHighConfidenceAxHit: () => false,
      inspectRoi: async ({ rect }) => {
        roInspectCalls += 1;
        return {
          jpeg: makeTestJpeg(64, 64, 55),
          width: 512,
          height: 512,
          source: "companion_inspect",
          actualRect: rect,
        };
      },
      params: {
        maxStepsPerTask: 3,
        postActionSettleMs: 0,
        postActionFreshTimeoutMs: 10,
        reflectMode: "smart",
      },
    });
    await roLoop.submitTask("只告诉我删除按钮在哪里，不要点击。");
    expect(roInspectCalls).toBe(0);
    expect(roDispatched.filter((c) => c.kind === "gui")).toHaveLength(0);
    expect(roDispatched.some((c) => c.kind === "reply")).toBe(true);

    // 1b) Negative-answer Q&A ("Check if the build passed") with Fast `say` + `done`
    //     MUST stay Fast-only (0 Slow calls, 0 GUI dispatches, 0 ROI crops).
    let qaBuildSlowCalls = 0;
    const qaBuildDispatched: LiveCommand[] = [];
    const qaBuildLoop = new LiveLoop({
      model: {
        async *streamFast() {
          yield 'say "I cannot see a build status indicator on screen."\ndone "not found"\n';
        },
        async completeSlow(): Promise<LiveSlowCompletion> {
          qaBuildSlowCalls += 1;
          return {
            content: JSON.stringify({
              goal_met: true,
              keep_running: false,
              next_plan: "",
              user_reply: "",
            }),
            elapsedMs: 1,
          };
        },
        async prefill() {},
        async detectMaxModelLen() {
          return 131_072;
        },
      },
      executor: {
        beginTask() {},
        async endTask() {},
        async releaseAll() {},
        async execute(cmd): Promise<LiveActionResult> {
          qaBuildDispatched.push(cmd);
          return { command: cmd, ok: true, startedAt: 1, finishedAt: 2 };
        },
      },
      frames: new StaticFrameSource(frame4k),
      getCoordinateSpace: () => "norm1000",
      params: {
        maxStepsPerTask: 3,
        postActionSettleMs: 0,
        postActionFreshTimeoutMs: 10,
        reflectMode: "smart",
      },
    });
    await qaBuildLoop.submitTask("Check if the build passed");
    expect(qaBuildSlowCalls).toBe(0);
    expect(qaBuildDispatched.filter((c) => c.kind === "gui")).toHaveLength(0);
    expect(qaBuildDispatched.filter((c) => c.kind === "reply")).toHaveLength(1);

    // 2) P1 — Inline `roi_zoom` MUST NOT run when Slow pauses for user confirmation
    //    (`goal_met: false, keep_running: false, user_reply: "Should I save?"`).
    let confirmSlowCalls = 0;
    let confirmInspectCalls = 0;
    const confirmDispatched: LiveCommand[] = [];
    const confirmLoop = new LiveLoop({
      model: {
        async *streamFast() {
          yield 'escalate "ask user before saving"\n';
        },
        async completeSlow(): Promise<LiveSlowCompletion> {
          confirmSlowCalls += 1;
          if (confirmSlowCalls === 1) {
            return {
              content: JSON.stringify({
                goal_met: false,
                keep_running: false,
                next_plan:
                  "Step 1: roi_zoom 100 200 300 400. Step 2: click Save.",
                user_reply: "Should I save?",
              }),
              elapsedMs: 1,
            };
          }
          return {
            content: JSON.stringify({
              goal_met: false,
              keep_running: true,
              next_plan: "click 150 250",
              user_reply: "",
            }),
            elapsedMs: 1,
          };
        },
        async prefill() {},
        async detectMaxModelLen() {
          return 131_072;
        },
      },
      executor: {
        beginTask() {},
        async endTask() {},
        async releaseAll() {},
        async execute(cmd): Promise<LiveActionResult> {
          confirmDispatched.push(cmd);
          return { command: cmd, ok: true, startedAt: 1, finishedAt: 2 };
        },
      },
      frames: new StaticFrameSource(frame4k),
      getCoordinateSpace: () => "norm1000",
      hasHighConfidenceAxHit: () => false,
      inspectRoi: async ({ rect }) => {
        confirmInspectCalls += 1;
        return {
          jpeg: makeTestJpeg(64, 64, 55),
          width: 512,
          height: 512,
          source: "companion_inspect",
          actualRect: rect,
        };
      },
      params: {
        maxStepsPerTask: 3,
        postActionSettleMs: 0,
        postActionFreshTimeoutMs: 10,
        reflectMode: "smart",
      },
    });
    const confirmRes = await confirmLoop.submitTask("Click Save");
    expect(confirmSlowCalls).toBe(1);
    expect(confirmInspectCalls).toBe(0);
    expect(confirmDispatched.filter((c) => c.kind === "gui")).toHaveLength(0);
    expect(confirmDispatched.map((c) => c.args.text)).toContain(
      "Should I save?",
    );
    expect(confirmRes.status).toBe("paused");

    // 3) P2 — Comma-less conditional follow-up (`Step 1: click File Step 2: if menu opens click Export`)
    //    and single prerequisite (`Open the File menu to reveal Export.`) MUST stay blocked from
    //    Turn-2 single-target ROI refinement against the final goal.
    expect(
      isSingleTargetSlowGroundingPlan(
        "Step 1: click File Step 2: if menu opens click Export",
        "Click Export",
      ),
    ).toBe(false);
    expect(
      isSingleTargetSlowGroundingPlan(
        "Open the File menu to reveal Export.",
        "Click Export",
      ),
    ).toBe(false);

    // 4) P2 — Drag Stage-2 crop validation MUST reject multi-command replies (single-chunk
    //    AND split-chunk) and ambiguous normalized fractions while keeping original grab (500, 500).
    const runMalformedDrag = async (chunks: readonly string[]) => {
      let fIdx = 0;
      const execCmds: LiveCommand[] = [];
      const loop = new LiveLoop({
        model: {
          async *streamFast() {
            fIdx += 1;
            if (fIdx === 1) {
              yield 'drag 500 500 850 500\ndone "dragged"\n';
            } else {
              for (const c of chunks) {
                yield c;
              }
            }
          },
          async completeSlow(): Promise<LiveSlowCompletion> {
            return {
              content: JSON.stringify({
                goal_met: true,
                keep_running: false,
                next_plan: "",
                user_reply: "",
              }),
              elapsedMs: 1,
            };
          },
          async prefill() {},
          async detectMaxModelLen() {
            return 131_072;
          },
        },
        executor: {
          beginTask() {},
          async endTask() {},
          async releaseAll() {},
          async execute(cmd): Promise<LiveActionResult> {
            execCmds.push(cmd);
            return { command: cmd, ok: true, startedAt: 1, finishedAt: 2 };
          },
        },
        frames: new StaticFrameSource(frame1080),
        getCoordinateSpace: () => "norm1000",
        hasHighConfidenceAxHit: () => false,
        inspectRoi: async ({ rect }) => ({
          jpeg: makeTestJpeg(64, 64, 50),
          width: 512,
          height: 512,
          source: "companion_inspect",
          actualRect: rect,
        }),
        params: {
          maxStepsPerTask: 3,
          postActionSettleMs: 0,
          postActionFreshTimeoutMs: 10,
          reflectMode: "smart",
        },
      });
      await loop.submitTask("Drag the slider handle to the right");
      return execCmds.filter((c) => c.kind === "gui");
    };

    const singleChunkMalformed = await runMalformedDrag([
      "drag 560 470 600 500\nclick 10 10\n",
    ]);
    expect(singleChunkMalformed[0]?.args.x1).toBe(500);
    expect(singleChunkMalformed[0]?.args.y1).toBe(500);

    const splitChunkMalformed = await runMalformedDrag([
      "drag 560 470 600 500\n",
      "click 10 10\n",
    ]);
    expect(splitChunkMalformed[0]?.args.x1).toBe(500);
    expect(splitChunkMalformed[0]?.args.y1).toBe(500);

    const fractionalDrag = await runMalformedDrag(["drag 0.56 0.47 600 500\n"]);
    expect(fractionalDrag[0]?.args.x1).toBe(500);
    expect(fractionalDrag[0]?.args.y1).toBe(500);

    // 5) P2 — Trailing conditional, avoidance prefix, and quoted inline `roi_zoom` MUST NOT execute.
    expect(
      extractLeadingInlineRoiZoomDirective(
        "Use roi_zoom 100 200 300 400 only if the click fails.",
      ),
    ).toBeUndefined();
    expect(
      extractLeadingInlineRoiZoomDirective("Avoid roi_zoom 100 200 300 400."),
    ).toBeUndefined();
    expect(
      extractLeadingInlineRoiZoomDirective('Say "roi_zoom 100 200 300 400"'),
    ).toBeUndefined();
    expect(
      extractLeadingInlineRoiZoomDirective(
        "Step 1: roi_zoom 0 0 300 150 to locate the printer icon. Step 2: click 125 30.",
      ),
    ).toMatchObject({ x: 0, y: 0, width: 300, height: 150 });

    // Speech alone cannot trigger a scan. Slow must explicitly continue.
    let speechQuadFast = 0;
    let speechQuadInspect = 0;
    const speechQuadDispatched: LiveCommand[] = [];
    const speechQuadLoop = new LiveLoop({
      model: {
        async *streamFast() {
          speechQuadFast += 1;
          if (speechQuadFast === 1) {
            yield 'say "I cannot see Save."\ndone "answered"\n';
          } else if (speechQuadFast === 2) {
            yield "click 500 500\n";
          } else if (speechQuadFast <= 5) {
            yield "noop\n";
          } else if (speechQuadFast === 6) {
            yield "click 505 500\n";
          } else if (speechQuadFast === 7) {
            yield 'click 277 275\ndone "clicked"\n';
          } else {
            yield "click 500 500\n";
          }
        },
        async completeSlow(): Promise<LiveSlowCompletion> {
          if (speechQuadFast === 1) {
            return {
              content: JSON.stringify({
                goal_met: false,
                keep_running: true,
                reason: "target_not_found",
                next_plan: "Verify the icon",
              }),
              elapsedMs: 1,
            };
          }
          return {
            content: JSON.stringify({
              goal_met: true,
              keep_running: false,
              next_plan: "",
              user_reply: "",
            }),
            elapsedMs: 1,
          };
        },
        async prefill() {},
        async detectMaxModelLen() {
          return 131_072;
        },
      },
      executor: {
        beginTask() {},
        async endTask() {},
        async releaseAll() {},
        async execute(cmd): Promise<LiveActionResult> {
          speechQuadDispatched.push(cmd);
          return { command: cmd, ok: true, startedAt: 1, finishedAt: 2 };
        },
      },
      frames: new StaticFrameSource(frame4k),
      getCoordinateSpace: () => "norm1000",
      hasHighConfidenceAxHit: () => false,
      inspectRoi: async ({ rect }) => {
        speechQuadInspect += 1;
        return {
          jpeg: makeTestJpeg(64, 64, 55),
          width: 512,
          height: 512,
          source: "companion_inspect",
          actualRect: rect,
        };
      },
      params: {
        maxStepsPerTask: 3,
        postActionSettleMs: 0,
        postActionFreshTimeoutMs: 10,
        reflectMode: "smart",
      },
    });
    await speechQuadLoop.submitTask("Click the Save icon");
    expect(speechQuadInspect).toBe(7);
    expect(speechQuadDispatched.filter((c) => c.kind === "gui")).toHaveLength(
      1,
    );

    // 7) P3 — Reversed drag direction rejection MUST emit `skydive.live.roi_refinement`
    //    with `accepted: false`, `reason: "drag_direction_rejected"`, applied `refined: [500, 500]`,
    //    and `rejectedCandidate` matching the rejected point.
    let revIdx = 0;
    const revLogs: Array<{ msg: string; data?: Record<string, unknown> }> = [];
    const revDispatched: LiveCommand[] = [];
    const revLoop = new LiveLoop({
      model: {
        async *streamFast() {
          revIdx += 1;
          if (revIdx === 1) {
            yield 'drag 500 500 520 500\ndone "dragged"\n';
          } else {
            yield "click 598 500\n";
          }
        },
        async completeSlow(): Promise<LiveSlowCompletion> {
          return {
            content: JSON.stringify({
              goal_met: true,
              keep_running: false,
              next_plan: "",
              user_reply: "",
            }),
            elapsedMs: 1,
          };
        },
        async prefill() {},
        async detectMaxModelLen() {
          return 131_072;
        },
      },
      executor: {
        beginTask() {},
        async endTask() {},
        async releaseAll() {},
        async execute(cmd): Promise<LiveActionResult> {
          revDispatched.push(cmd);
          return { command: cmd, ok: true, startedAt: 1, finishedAt: 2 };
        },
      },
      frames: new StaticFrameSource(frame1080),
      getCoordinateSpace: () => "norm1000",
      hasHighConfidenceAxHit: () => false,
      inspectRoi: async ({ rect }) => ({
        jpeg: makeTestJpeg(64, 64, 50),
        width: 512,
        height: 512,
        source: "companion_inspect",
        actualRect: rect,
      }),
      logger: {
        info(msg, data) {
          revLogs.push({ msg, data });
        },
        warn() {},
        error() {},
        debug() {},
      },
      params: {
        maxStepsPerTask: 3,
        postActionSettleMs: 0,
        postActionFreshTimeoutMs: 10,
        reflectMode: "smart",
      },
    });
    await revLoop.submitTask("Drag the slider handle slightly right");
    const revGui = revDispatched.filter((c) => c.kind === "gui");
    expect(revGui[0]?.args.x1).toBe(500);
    expect(revGui[0]?.args.y1).toBe(500);
    const roiLog = revLogs.find((l) => l.msg === "skydive.live.roi_refinement");
    expect(roiLog?.data?.accepted).toBe(false);
    expect(roiLog?.data?.reason).toBe("drag_direction_rejected");
    expect(roiLog?.data?.refined).toEqual([500, 500]);
    expect(Array.isArray(roiLog?.data?.rejectedCandidate)).toBe(true);
    expect((roiLog?.data?.rejectedCandidate as number[])[0]).toBeGreaterThan(
      520,
    );
  });
});
