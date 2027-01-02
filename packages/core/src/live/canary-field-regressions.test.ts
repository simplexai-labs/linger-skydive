import * as jpegCodec from "./jpeg-codec.js";
import { describe, expect, it } from "vitest";
import { detectExplicitBackgroundDelegationIntent } from "../host-bridge/hybrid-protocol.js";
import type { HostDelegateBackgroundTaskEvent } from "../host-bridge/host-ipc.js";
import { DesktopActuatorLeaseManager } from "../protocol/contracts.js";
import {
  BINARY_KIND_JPEG,
  type AxElementsData,
  type HostToCompanionMessage,
  type MediaFrameMetaData,
} from "../protocol/types.js";
import { createInMemoryCompanionTransportPair } from "../transport/companion-transport.js";
import { CompanionExecutor } from "./companion-executor.js";
import { LiveFrameStore, LUMA_GRID_64X36_BYTES } from "./frames.js";
import { parseLiveCommand } from "./grammar.js";
import { LiveSkydiveHost } from "./host.js";
import { LiveLoop } from "./loop.js";
import { buildLiveSystemPrompt } from "./prompts.js";
import type {
  LiveActionResult,
  LiveCommand,
  LiveExecutor,
  LiveFrame,
  LiveFrameSource,
  LiveFreshFrameResult,
  LiveModel,
  LiveSlowCompletion,
} from "./types.js";

function makeSolidJpeg(
  width: number,
  height: number,
  r: number,
  g: number,
  b: number,
): Uint8Array {
  const rgba = Buffer.alloc(width * height * 4);
  for (let i = 0; i < width * height; i += 1) {
    rgba[i * 4] = r;
    rgba[i * 4 + 1] = g;
    rgba[i * 4 + 2] = b;
    rgba[i * 4 + 3] = 255;
  }
  return new Uint8Array(jpegCodec.encode({ width, height, data: rgba }, 70).data);
}

function makeFrameMeta(
  overrides: Partial<MediaFrameMetaData> = {},
): MediaFrameMetaData {
  const width = overrides.width ?? 1344;
  const height = overrides.height ?? 768;
  return {
    seq: 1,
    frame_gen: 1,
    display_id: 1,
    width,
    height,
    scale: 1,
    active_display_rect: [0, 0, width, height],
    displays: [
      {
        display_id: 1,
        rect: [0, 0, width, height],
        scale: 1,
        is_active: true,
        is_primary: true,
      },
    ],
    cursor: { x: 100, y: 100 },
    frontmost_app: "Google Chrome",
    frontmost_bundle_id: "com.google.Chrome",
    capture_monotonic_ms: 1_000,
    ...overrides,
  };
}

function makeLiveFrame(
  seq: number,
  ts: number,
  jpeg: Uint8Array,
  overrides: Partial<LiveFrame> = {},
): LiveFrame {
  return {
    seq,
    ts,
    jpeg,
    width: 1280,
    height: 800,
    sourceWidth: 2560,
    sourceHeight: 1600,
    companionSeq: seq,
    frameGen: 1,
    captureMonotonicMs: ts,
    frontmostApp: "Google Chrome",
    ...overrides,
  };
}

describe("Canary live-testing field regressions (WHI-2039)", () => {
  it("Bug 1: promotes bare circle/ellipse in guide mode to coral HUD ink instead of rejecting guide_mode_readonly", async () => {
    const sent: Array<{ type: string; data: unknown }> = [];
    const executor = new CompanionExecutor({
      transport: {
        isClientConnected: true,
        sendJson(type, data) {
          sent.push({ type, data });
          return true;
        },
      },
      getMode: () => "guide",
      getSessionId: () => "guide-circle-test",
      leaseManager: new DesktopActuatorLeaseManager({
        enableExpiryTimer: false,
      }),
      clock: () => 2_000,
    });
    const meta = makeFrameMeta({ width: 1280, height: 800 });
    executor.onFrameMeta(meta);
    const cmd = parseLiveCommand("circle 320 480 95")!;
    expect(cmd.kind).toBe("gui");

    const res = await executor.execute(
      cmd,
      makeLiveFrame(1, 2_000, makeSolidJpeg(64, 40, 20, 30, 40)),
      new AbortController().signal,
    );
    expect(res.ok).toBe(true);
    expect(res.error).toBeUndefined();
    const inkMsg = sent.find((m) => m.type === "ink.draw");
    expect(inkMsg).toBeDefined();
    expect(JSON.stringify(inkMsg?.data)).toContain("#ff6b6b");
  });

  it("Bug 1: LiveLoop promotes bare circle to coral HUD overlay on Chrome screen-annotation goals but keeps canvas sketching in Freeform as gui", async () => {
    const runSingleTurn = async (frontmostApp: string, goal: string) => {
      const executed: LiveCommand[] = [];
      let now = 5_000;
      const frame = makeLiveFrame(
        1,
        now,
        makeSolidJpeg(160, 90, 40, 50, 60),
        { frontmostApp },
      );
      const frames: LiveFrameSource = {
        latest: () => frame,
        waitFresh: async (): Promise<LiveFreshFrameResult> => ({
          frame,
          fresh: true,
        }),
        capture: async () => frame,
      };
      const executor: LiveExecutor = {
        beginTask() {},
        async endTask() {},
        async releaseAll() {},
        async execute(cmd: LiveCommand): Promise<LiveActionResult> {
          executed.push(cmd);
          return {
            command: cmd,
            ok: true,
            startedAt: now,
            finishedAt: (now += 10),
          };
        },
      };
      const model: LiveModel = {
        async *streamFast() {
          yield "circle 320 480 95\n";
          yield 'done "circled"\n';
        },
        async completeSlow(): Promise<LiveSlowCompletion> {
          return {
            content: JSON.stringify({
              goal_met: true,
              keep_running: false,
              progress_made: true,
              next_plan: "",
              user_reply: "",
            }),
            elapsedMs: 1,
          };
        },
        async prefill() {},
        async detectMaxModelLen() {
          return 32_768;
        },
      };
      const loop = new LiveLoop({
        model,
        executor,
        frames,
        getMode: () => "drive",
        clock: () => now,
        sleep: async () => {},
      });
      await loop.submitTask(goal, "voice");
      return executed;
    };

    const chromeExecuted = await runSingleTurn(
      "Google Chrome",
      "圈出来最大的那种头像",
    );
    expect(chromeExecuted[0]?.verb).toBe("circle");
    expect(chromeExecuted[0]?.kind).toBe("overlay");
    expect(chromeExecuted[0]?.args.color).toBe("coral");
    expect(chromeExecuted[0]?.args.width).toBe(5);

    const canvasExecuted = await runSingleTurn(
      "Freeform",
      "draw a circle in Freeform",
    );
    expect(canvasExecuted[0]?.verb).toBe("circle");
    expect(canvasExecuted[0]?.kind).toBe("gui");
  });

  it("Bug 2: hasHighConfidenceAxHit rejects semantic mismatch (All Bookmarks vs VPN) so 4K ROI zoom fires on Attempt #1", () => {
    const executor = new CompanionExecutor({
      transport: {
        isClientConnected: true,
        sendJson: () => true,
      },
      getMode: () => "drive",
      getSessionId: () => "ax-semantic-test",
      leaseManager: new DesktopActuatorLeaseManager({
        enableExpiryTimer: false,
      }),
      clock: () => 3_000,
    });
    const meta = makeFrameMeta({ width: 1280, height: 800 });
    executor.onFrameMeta(meta);
    const ax: AxElementsData = {
      frame_seq: 1,
      table_id: "tbl-1",
      target_bundle_id: "com.google.Chrome",
      target_pid: 4321,
      truncated: false,
      elements: [
        {
          n: 1,
          role: "AXButton",
          name: "All Bookmarks",
          bounds: [900, 90, 95, 22],
          enabled: true,
          actions: ["AXPress"],
        },
        {
          n: 2,
          role: "AXButton",
          name: "vpn",
          bounds: [835, 90, 50, 22],
          enabled: true,
          actions: ["AXPress"],
        },
        {
          n: 3,
          role: "AXButton",
          name: "Settings",
          bounds: [700, 90, 70, 22],
          enabled: true,
          actions: ["AXPress"],
        },
      ],
    };
    executor.onAxElements(ax);
    const frame = makeLiveFrame(1, 3_000, makeSolidJpeg(64, 40, 10, 10, 10));

    const missCmd = parseLiveCommand("click 940 100")!;
    expect(
      executor.hasHighConfidenceAxHit(missCmd, frame, "点开VPN内了"),
    ).toBe(false);

    const hitCmd = parseLiveCommand("click 855 100")!;
    expect(executor.hasHighConfidenceAxHit(hitCmd, frame, "点开VPN内了")).toBe(
      true,
    );

    // Cross-script Chinese goal targeting English AX label must not false-mismatch.
    const crossScriptCmd = parseLiveCommand("click 725 100")!;
    expect(
      executor.hasHighConfidenceAxHit(crossScriptCmd, frame, "点开设置按钮"),
    ).toBe(true);
  });

  it("Bug 3: recognizes explicit background mode requests, ignores meta questions, and documents background architecture in prompt", () => {
    const bgReq1 = detectExplicitBackgroundDelegationIntent(
      "你帮我打开后台模式去搜索一下黄仁君的资料",
    );
    expect(bgReq1?.tier).toBe("browser");

    const bgReq2 = detectExplicitBackgroundDelegationIntent(
      "切换到后台帮我搜一下 OpenAI 最新进展",
    );
    expect(bgReq2?.tier).toBe("browser");

    const bgReqEn = detectExplicitBackgroundDelegationIntent(
      "switch to background mode and search the web for Nvidia earnings",
    );
    expect(bgReqEn?.tier).toBe("browser");

    // Meta / diagnostic questions & admin-backend ("后台管理系统") foreground goals must NEVER auto-delegate!
    expect(
      detectExplicitBackgroundDelegationIntent("为什么你会转交给后台任务"),
    ).toBeUndefined();
    expect(
      detectExplicitBackgroundDelegationIntent("你理解后台任务是什么吗"),
    ).toBeUndefined();
    expect(
      detectExplicitBackgroundDelegationIntent("你没有用browser use是吗"),
    ).toBeUndefined();
    expect(
      detectExplicitBackgroundDelegationIntent(
        "do you understand background mode",
      ),
    ).toBeUndefined();
    expect(
      detectExplicitBackgroundDelegationIntent("帮我打开后台管理系统"),
    ).toBeUndefined();
    expect(
      detectExplicitBackgroundDelegationIntent("打开后台管理页面查一下今天订单"),
    ).toBeUndefined();

    const sysPrompt = buildLiveSystemPrompt({ os: "macos" });
    expect(sysPrompt).toContain("Linger Foreground vs. Background Architecture");
    expect(sysPrompt).toContain("color=coral");
  });

  it("Bug 3: SlowGear planned wait with progressMade=true (e.g. Cloudflare page load) does not false-trigger stall_budget_exhausted", async () => {
    let now = 10_000;
    let seq = 1;
    let fastCalls = 0;
    let slowCalls = 0;
    const jpeg = makeSolidJpeg(160, 90, 90, 90, 90);
    const frameSource: LiveFrameSource = {
      latest: () => makeLiveFrame(seq, now, jpeg),
      waitFresh: async (): Promise<LiveFreshFrameResult> => {
        now += 50;
        seq += 1;
        return { frame: makeLiveFrame(seq, now, jpeg), fresh: true };
      },
      capture: async () => makeLiveFrame(seq, now, jpeg),
    };
    const executor: LiveExecutor = {
      beginTask() {},
      async endTask() {},
      async releaseAll() {},
      async execute(cmd: LiveCommand): Promise<LiveActionResult> {
        now += 20;
        return { command: cmd, ok: true, startedAt: now - 20, finishedAt: now };
      },
    };
    const model: LiveModel = {
      async *streamFast() {
        fastCalls += 1;
        if (fastCalls === 1) {
          yield "click 500 300\n";
          return;
        }
        if (fastCalls <= 4) {
          yield "noop\n";
          return;
        }
        yield 'done "Page loaded"\n';
      },
      async completeSlow(): Promise<LiveSlowCompletion> {
        slowCalls += 1;
        if (slowCalls <= 3) {
          return {
            content: JSON.stringify({
              goal_met: false,
              keep_running: true,
              progress_made: true,
              stuck: false,
              next_plan:
                '1) wait 2500 ms for Cloudflare "Verifying..." check to finish loading.',
              user_reply: "",
            }),
            elapsedMs: 1,
          };
        }
        return {
          content: JSON.stringify({
            goal_met: true,
            keep_running: false,
            progress_made: true,
            next_plan: "",
            user_reply: "",
          }),
          elapsedMs: 1,
        };
      },
      async prefill() {},
      async detectMaxModelLen() {
        return 32_768;
      },
    };
    const loop = new LiveLoop({
      model,
      executor,
      frames: frameSource,
      getMode: () => "drive",
      clock: () => now,
      sleep: async () => {},
    });

    const outcome = await loop.submitTask("点开CNIX", "voice");
    expect(outcome.status).toBe("completed");
    expect(slowCalls).toBeGreaterThanOrEqual(4);
  });

  it("Bug 3b: Chinese planned wait after a state-transition click resets stall budget, while a no-progress click + wait still stalls", async () => {
    const runScenario = async (simulateVisualProgress: boolean) => {
      let now = 20_000;
      let seq = 1;
      let fastCalls = 0;
      let slowCalls = 0;
      let startClicked = false;
      const frameBefore = makeSolidJpeg(160, 90, 40, 40, 40);
      const frameAfterStart = makeSolidJpeg(160, 90, 210, 210, 210);
      const makeUnscaledFrame = (s: number, t: number): LiveFrame => ({
        seq: s,
        ts: t,
        jpeg:
          simulateVisualProgress && startClicked
            ? frameAfterStart
            : frameBefore,
        width: 1280,
        height: 720,
        sourceWidth: 1280,
        sourceHeight: 720,
        companionSeq: s,
        frameGen: 1,
      });
      const frameSource: LiveFrameSource = {
        latest: () => makeUnscaledFrame(seq, now),
        waitFresh: async (): Promise<LiveFreshFrameResult> => {
          now += 50;
          seq += 1;
          return { frame: makeUnscaledFrame(seq, now), fresh: true };
        },
        capture: async () => makeUnscaledFrame(seq, now),
      };
      const executor: LiveExecutor = {
        beginTask() {},
        async endTask() {},
        async releaseAll() {},
        async execute(cmd: LiveCommand): Promise<LiveActionResult> {
          now += 20;
          if (cmd.verb === "click" && cmd.args.y === 688) {
            startClicked = true;
          }
          return { command: cmd, ok: true, startedAt: now - 20, finishedAt: now };
        },
      };
      const model: LiveModel = {
        async *streamFast() {
          fastCalls += 1;
          // Burst 1: initial miss click on identical frames -> consumes 1 stall burst.
          if (fastCalls <= 2) {
            yield "click 500 565\n";
            return;
          }
          // Burst 2: clicks Start (causes visual transition when simulateVisualProgress=true),
          // then yields `noop` (setting gaveUpWithNoop=true so `burstStalled` WOULD fire
          // unless `slowPlannedWaitWithProgress` protects it).
          if (fastCalls === 3) {
            yield "click 500 688\n";
            return;
          }
          if (fastCalls === 4) {
            yield "noop\n";
            return;
          }
          yield 'done "Memorization complete"\n';
        },
        async completeSlow(): Promise<LiveSlowCompletion> {
          slowCalls += 1;
          if (slowCalls === 1) {
            return {
              content: JSON.stringify({
                goal_met: false,
                keep_running: true,
                progress_made: false,
                stuck: false,
                next_plan: "点击开始按钮（中心约 X 500 Y 688）",
                user_reply: "",
              }),
              elapsedMs: 1,
            };
          }
          if (slowCalls === 2) {
            return {
              content: JSON.stringify({
                goal_met: false,
                keep_running: true,
                progress_made: true,
                stuck: false,
                next_plan:
                  "1. 等待记忆阶段结束进入包裹分拣阶段，记录当前订单：小猫-面包。",
                user_reply: "正在记忆顾客订单...",
              }),
              elapsedMs: 1,
            };
          }
          return {
            content: JSON.stringify({
              goal_met: true,
              keep_running: false,
              progress_made: true,
              next_plan: "",
              user_reply: "",
            }),
            elapsedMs: 1,
          };
        },
        async prefill() {},
        async detectMaxModelLen() {
          return 32_768;
        },
      };
      const loop = new LiveLoop({
        model,
        executor,
        frames: frameSource,
        getMode: () => "drive",
        clock: () => now,
        sleep: async () => {},
        params: { fastBurstMaxSteps: 2 },
      });
      const outcome = await loop.submitTask("点击开始按钮一次并记住顾客订单", "voice");
      return { outcome, slowCalls };
    };

    // Positive: Start click caused real visual transition (!hostNoProgress) + Chinese wait plan
    // with progressMade=true -> resets stall counter and completes.
    const progressed = await runScenario(true);
    expect(progressed.outcome.status).toBe("completed");
    expect(progressed.slowCalls).toBeGreaterThanOrEqual(3);

    // Negative control: Start click produced zero visual change (hostNoProgress=true) ->
    // Burst 2 still counts as stalled and trips stall_budget_exhausted.
    const noProgress = await runScenario(false);
    expect(noProgress.outcome.status).toBe("stuck");
  });

  it("Bug 3: LiveSkydiveHost never auto-delegates Cloudflare/CAPTCHA human verification challenges to background CUA", async () => {
    const pair = createInMemoryCompanionTransportPair();
    const delegated: HostDelegateBackgroundTaskEvent[] = [];
    const spokenNotices: string[] = [];
    const errorBanners: string[] = [];
    const jpeg = makeSolidJpeg(160, 90, 90, 90, 90);
    let frameSeq = 1;

    const model: LiveModel = {
      async *streamFast() {
        yield "click 80 45\n";
      },
      async completeSlow(): Promise<LiveSlowCompletion> {
        return {
          content: JSON.stringify({
            goal_met: false,
            keep_running: true,
            progress_made: false,
            stuck: true,
            next_plan: "Wait for Cloudflare human verification captcha",
            user_reply: "页面触发了 Cloudflare 人机验证，请手动勾选确认。",
          }),
          elapsedMs: 1,
        };
      },
      async prefill() {},
      async detectMaxModelLen() {
        return 131_072;
      },
    };

    const host = new LiveSkydiveHost({
      dbPath: ":memory:",
      transport: pair.hostTransport,
      liveModel: model,
      settings: { mode: "drive", provider: "fake", modelName: "fake-v1" },
      params: {
        postActionSettleMs: 0,
        postActionFreshTimeoutMs: 40,
        fastBurstMaxSteps: 2,
        staticNoProgressSlowSteps: 2,
        maxConsecutiveStalledBursts: 2,
      },
      backgroundDelegationBridge: async (evt) => {
        delegated.push(evt);
        return {
          requestId: evt.requestId,
          ok: true,
          accepted: true,
          handoffId: evt.packet.handoffId,
        };
      },
      isBackgroundDelegationReady: () => true,
      enableHostDirectOpen: false,
      enableLocalScreenCaptureFallback: false,
      voiceIntent: false,
    });

    await host.start();
    const companion = pair.createCompanionClient();
    companion.on("message", (msg: HostToCompanionMessage) => {
      if (msg.type === "say") {
        spokenNotices.push(msg.data.text);
      } else if (
        msg.type === "computer.label.updated" &&
        msg.data.state === "error"
      ) {
        errorBanners.push(msg.data.label);
      } else if (msg.type === "computer.commands") {
        companion.sendEnvelope("computer.command.results", {
          cmd_id: msg.data.cmd_id,
          ok: true,
          status: "executed",
          lease_epoch: msg.data.lease_epoch,
          completed_monotonic_ms: Date.now(),
        });
        frameSeq += 1;
        companion.sendEnvelope("media.frame.meta", {
          seq: frameSeq,
          frame_gen: 1,
          display_id: 1,
          width: 160,
          height: 90,
          scale: 1,
          active_display_rect: [0, 0, 160, 90],
          displays: [
            {
              display_id: 1,
              rect: [0, 0, 160, 90],
              scale: 1,
              is_active: true,
              is_primary: true,
            },
          ],
          cursor: { x: 80, y: 45 },
          frontmost_app: "Google Chrome",
          frontmost_bundle_id: "com.google.Chrome",
          capture_monotonic_ms: Date.now(),
        });
        companion.sendBinary(BINARY_KIND_JPEG, frameSeq, 1, jpeg);
      }
    });
    try {
      companion.connect();
      companion.sendEnvelope("auth", {
        token: host.authToken,
        protocol_version: 1,
        protocol_minor: 1,
        app_version: "0.3.6",
        pid: 4322,
        capabilities: ["capture", "input"],
      });
      companion.sendEnvelope("media.frame.meta", {
        seq: frameSeq,
        frame_gen: 1,
        display_id: 1,
        width: 160,
        height: 90,
        scale: 1,
        active_display_rect: [0, 0, 160, 90],
        displays: [
          {
            display_id: 1,
            rect: [0, 0, 160, 90],
            scale: 1,
            is_active: true,
            is_primary: true,
          },
        ],
        cursor: { x: 80, y: 45 },
        frontmost_app: "Google Chrome",
        frontmost_bundle_id: "com.google.Chrome",
        capture_monotonic_ms: Date.now(),
      });
      companion.sendBinary(BINARY_KIND_JPEG, frameSeq, 1, jpeg);

      const res = await host.runTurn("点开CNIX", {
        mode: "drive",
        fromSpeech: true,
      });
      expect(delegated).toHaveLength(0);
      expect(res.delegated).toBeUndefined();
      expect(res.status).toBe("paused");
      expect(errorBanners).toHaveLength(0);
      expect(spokenNotices.some((s) => s.includes("Cloudflare"))).toBe(true);
    } finally {
      companion.close();
      await host.stop();
    }
  });

  it("Bug 3: clears human-verification flag once interstitial passes so later unrelated stalls still delegate cleanly", async () => {
    const pair = createInMemoryCompanionTransportPair();
    const delegated: HostDelegateBackgroundTaskEvent[] = [];
    const jpegInterstitial = makeSolidJpeg(160, 90, 90, 90, 90);
    const jpegLoadedPage = makeSolidJpeg(160, 90, 210, 220, 230);
    let frameSeq = 1;
    let slowCount = 0;

    const model: LiveModel = {
      async *streamFast() {
        if (slowCount === 0) {
          yield "click 80 45\n";
          return;
        }
        yield "click 100 50\n";
      },
      async completeSlow(): Promise<LiveSlowCompletion> {
        slowCount += 1;
        if (slowCount === 1) {
          return {
            content: JSON.stringify({
              goal_met: false,
              keep_running: true,
              progress_made: true,
              stuck: false,
              next_plan:
                '1) wait 2500 ms for Cloudflare "Verifying..." interstitial',
              user_reply: "正在等待 Cloudflare 验证",
            }),
            elapsedMs: 1,
          };
        }
        if (slowCount === 2) {
          return {
            content: JSON.stringify({
              goal_met: false,
              keep_running: true,
              progress_made: true,
              stuck: false,
              next_plan: "click 100 50 on the loaded dashboard",
              user_reply: "",
            }),
            elapsedMs: 1,
          };
        }
        return {
          content: JSON.stringify({
            goal_met: false,
            keep_running: true,
            progress_made: false,
            stuck: true,
            next_plan: "Cannot locate export button",
            user_reply: "",
          }),
          elapsedMs: 1,
        };
      },
      async prefill() {},
      async detectMaxModelLen() {
        return 131_072;
      },
    };

    const host = new LiveSkydiveHost({
      dbPath: ":memory:",
      transport: pair.hostTransport,
      liveModel: model,
      settings: { mode: "drive", provider: "fake", modelName: "fake-v1" },
      params: {
        postActionSettleMs: 0,
        postActionFreshTimeoutMs: 40,
        fastBurstMaxSteps: 1,
        staticNoProgressSlowSteps: 2,
        maxConsecutiveStalledBursts: 2,
      },
      backgroundDelegationBridge: async (evt) => {
        delegated.push(evt);
        return {
          requestId: evt.requestId,
          ok: true,
          accepted: true,
          handoffId: evt.packet.handoffId,
        };
      },
      isBackgroundDelegationReady: () => true,
      enableHostDirectOpen: false,
      enableLocalScreenCaptureFallback: false,
      voiceIntent: false,
    });

    await host.start();
    const companion = pair.createCompanionClient();
    companion.on("message", (msg: HostToCompanionMessage) => {
      if (msg.type === "computer.commands") {
        companion.sendEnvelope("computer.command.results", {
          cmd_id: msg.data.cmd_id,
          ok: true,
          status: "executed",
          lease_epoch: msg.data.lease_epoch,
          completed_monotonic_ms: Date.now(),
        });
        frameSeq += 1;
        companion.sendEnvelope("media.frame.meta", {
          seq: frameSeq,
          frame_gen: 1,
          display_id: 1,
          width: 160,
          height: 90,
          scale: 1,
          active_display_rect: [0, 0, 160, 90],
          displays: [
            {
              display_id: 1,
              rect: [0, 0, 160, 90],
              scale: 1,
              is_active: true,
              is_primary: true,
            },
          ],
          cursor: { x: 80, y: 45 },
          frontmost_app: "Google Chrome",
          frontmost_bundle_id: "com.google.Chrome",
          capture_monotonic_ms: Date.now(),
        });
        const frameJpeg =
          frameSeq <= 2 ? jpegInterstitial : jpegLoadedPage;
        companion.sendBinary(BINARY_KIND_JPEG, frameSeq, 1, frameJpeg);
      }
    });
    try {
      companion.connect();
      companion.sendEnvelope("auth", {
        token: host.authToken,
        protocol_version: 1,
        protocol_minor: 1,
        app_version: "0.3.6",
        pid: 4322,
        capabilities: ["capture", "input"],
      });
      companion.sendEnvelope("media.frame.meta", {
        seq: frameSeq,
        frame_gen: 1,
        display_id: 1,
        width: 160,
        height: 90,
        scale: 1,
        active_display_rect: [0, 0, 160, 90],
        displays: [
          {
            display_id: 1,
            rect: [0, 0, 160, 90],
            scale: 1,
            is_active: true,
            is_primary: true,
          },
        ],
        cursor: { x: 80, y: 45 },
        frontmost_app: "Google Chrome",
        frontmost_bundle_id: "com.google.Chrome",
        capture_monotonic_ms: Date.now(),
      });
      companion.sendBinary(BINARY_KIND_JPEG, frameSeq, 1, jpegInterstitial);

      const res = await host.runTurn("打开CNIX并导出报表", {
        mode: "drive",
        fromSpeech: true,
      });
      expect(delegated).toHaveLength(1);
      expect(res.delegated?.reason).toBe("stuck_fallback");
    } finally {
      companion.close();
      await host.stop();
    }
  });

  it("Bug 4: 16:9 (1344x768) and 21:9 (1536x672) tile-budgeted frames stay on the zero-decode hot path", () => {
    const store = new LiveFrameStore({ clock: () => 9_000 });
    const gridA = Buffer.alloc(LUMA_GRID_64X36_BYTES, 42).toString("base64");
    const gridB = Buffer.alloc(LUMA_GRID_64X36_BYTES, 99).toString("base64");
    // Distinct tiny valid JPEG payloads so byte-dedup doesn't short-circuit seq 2.
    const jpegStubA = makeSolidJpeg(32, 32, 12, 34, 56);
    const jpegStubB = makeSolidJpeg(32, 32, 98, 76, 54);

    const res16x9 = store.ingestCompanionFrame(
      makeFrameMeta({
        seq: 1,
        width: 1344,
        height: 768,
        luma_grid_64x36_b64: gridA,
      }),
      jpegStubA,
    );
    expect(res16x9.frame.width).toBe(1344);
    expect(res16x9.frame.height).toBe(768);
    expect(store.zeroDecodeIngests).toBe(1);
    expect(store.jpegDecodeIngests).toBe(0);

    const res21x9 = store.ingestCompanionFrame(
      makeFrameMeta({
        seq: 2,
        width: 1536,
        height: 672,
        luma_grid_64x36_b64: gridB,
      }),
      jpegStubB,
    );
    expect(res21x9.frame.width).toBe(1536);
    expect(res21x9.frame.height).toBe(672);
    expect(store.zeroDecodeIngests).toBe(2);
    expect(store.jpegDecodeIngests).toBe(0);

    // Oversized frame exceeding both maxEdge and 1280-tile budget must NOT take zero-decode.
    const bigJpeg = makeSolidJpeg(160, 90, 50, 60, 70);
    store.ingestCompanionFrame(
      makeFrameMeta({
        seq: 3,
        width: 2560,
        height: 1440,
        luma_grid_64x36_b64: gridA,
      }),
      bigJpeg,
    );
    expect(store.zeroDecodeIngests).toBe(2);
    expect(store.jpegDecodeIngests).toBe(1);
  });
});
