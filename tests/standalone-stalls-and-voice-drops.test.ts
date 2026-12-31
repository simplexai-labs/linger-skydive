import { afterEach, describe, expect, it, vi } from "vitest";
import { CompanionExecutor } from "../packages/core/src/live/companion-executor.js";
import { RejectedClickMemory } from "../packages/core/src/live/cycle.js";
import {
  conditionalRoiSkipReason,
  isContextDependentGoal,
} from "../packages/core/src/live/frames.js";
import { parseLiveCommand } from "../packages/core/src/live/grammar.js";
import { LiveSkydiveHost } from "../packages/core/src/live/host.js";
import * as jpegCodec from "../packages/core/src/live/jpeg-codec.js";
import { LiveLoop } from "../packages/core/src/live/loop.js";
import type {
  ChatMessage,
  LiveCommand,
  LiveFrame,
  LiveFrameSource,
  LiveFreshFrameResult,
  LiveModel,
} from "../packages/core/src/live/types.js";
import {
  BINARY_KIND_JPEG,
  BINARY_KIND_MIC_PCM16,
  type HostToCompanionMessage,
  type MediaFrameMetaData,
} from "../packages/core/src/protocol/types.js";
import { createInMemoryCompanionTransportPair } from "../packages/core/src/transport/companion-transport.js";
import {
  isAwaitingUserAnswer,
  triageUtterance,
} from "../packages/core/src/voice/utterance-triage.js";

function createTestJpeg(width: number, height: number, seed = 19): Uint8Array {
  const rgba = new Uint8Array(width * height * 4);
  for (let i = 0; i < width * height; i += 1) {
    rgba[i * 4] = (i + seed) & 0xff;
    rgba[i * 4 + 1] = ((i >> 2) + seed * 3) & 0xff;
    rgba[i * 4 + 2] = ((i >> 5) + seed * 7) & 0xff;
    rgba[i * 4 + 3] = 255;
  }
  const encoded = jpegCodec.encode({ width, height, data: rgba }, 75);
  return new Uint8Array(
    encoded.data.buffer,
    encoded.data.byteOffset,
    encoded.data.byteLength,
  );
}

function makeFrame(opts?: {
  readonly seq?: number;
  readonly ts?: number;
  readonly width?: number;
  readonly height?: number;
  readonly sourceWidth?: number;
  readonly sourceHeight?: number;
  readonly frontmostApp?: string;
  readonly activeDisplayId?: number;
  readonly seed?: number;
}): LiveFrame {
  const seq = opts?.seq ?? 1;
  return {
    seq,
    ts: opts?.ts ?? 1_000,
    jpeg: createTestJpeg(160, 90, opts?.seed ?? seq * 29),
    width: opts?.width ?? 1280,
    height: opts?.height ?? 720,
    companionSeq: seq,
    frameGen: 1,
    sourceWidth: opts?.sourceWidth ?? 3840,
    sourceHeight: opts?.sourceHeight ?? 2160,
    ...(opts?.frontmostApp !== undefined
      ? { frontmostApp: opts.frontmostApp }
      : {}),
    ...(opts?.activeDisplayId !== undefined
      ? { activeDisplayId: opts.activeDisplayId }
      : {}),
  };
}

class MutableFrameSource implements LiveFrameSource {
  #frame: LiveFrame;
  #fresh: boolean;
  constructor(initial: LiveFrame, fresh = true) {
    this.#frame = initial;
    this.#fresh = fresh;
  }
  setFrame(frame: LiveFrame): void {
    this.#frame = frame;
  }
  setFresh(fresh: boolean): void {
    this.#fresh = fresh;
  }
  latest(): LiveFrame {
    return this.#frame;
  }
  async waitFresh(): Promise<LiveFreshFrameResult> {
    return { frame: this.#frame, fresh: this.#fresh };
  }
  async capture(): Promise<LiveFrame> {
    return this.#frame;
  }
}

function extractLastUserText(messages: readonly ChatMessage[]): string {
  const lastUser = [...messages].reverse().find((m) => m.role === "user");
  if (!lastUser) return "";
  if (typeof lastUser.content === "string") return lastUser.content;
  return lastUser.content
    .filter((p) => p.type === "text")
    .map((p) => (p.type === "text" ? p.text : ""))
    .join("\n");
}

let activeHost: LiveSkydiveHost | undefined;
afterEach(async () => {
  await activeHost?.stop();
  activeHost = undefined;
  vi.restoreAllMocks();
});

async function startHostFixture(opts: {
  liveModel: LiveModel;
  modelConfigResolver?: ConstructorParameters<
    typeof LiveSkydiveHost
  >[0]["modelConfigResolver"];
  spokenRepliesEnabled?: boolean;
  params?: ConstructorParameters<typeof LiveSkydiveHost>[0]["params"];
  extraHostOptions?: Partial<ConstructorParameters<typeof LiveSkydiveHost>[0]>;
}) {
  const pair = createInMemoryCompanionTransportPair();
  const host = (activeHost = new LiveSkydiveHost({
    transport: pair.hostTransport,
    dbPath: ":memory:",
    enableLocalScreenCaptureFallback: false,
    enableHostDirectOpen: false,
    enableHybridHostBridge: false,
    settings: {
      mode: "drive",
      voiceMode: "local-live",
      spokenRepliesEnabled: opts.spokenRepliesEnabled ?? false,
    },
    params: opts.params,
    modelConfigResolver: opts.modelConfigResolver,
    liveModel: opts.liveModel,
    sttAdapter: {
      id: "fixture",
      async transcribe() {
        throw new Error("unexpected STT");
      },
    },
    ...opts.extraHostOptions,
  }));
  await host.start();
  const client = pair.createCompanionClient();
  const says: Array<{ text: string; speak?: boolean }> = [];
  const labels: string[] = [];
  client.on("message", (msg: HostToCompanionMessage) => {
    if (msg.type === "say") says.push(msg.data);
    if (msg.type === "computer.label.updated") labels.push(msg.data.state);
  });
  client.connect();
  client.sendEnvelope("auth", {
    token: host.authToken,
    protocol_version: 1,
    protocol_minor: 1,
    app_version: "test",
    pid: 1234,
    capabilities: [
      "protocol.v1.1",
      "lease.actuator_epoch",
      "mic_control",
      "audio_pcm16_24k",
    ],
  });
  client.sendEnvelope("permissions.status", {
    screen_recording: "granted",
    accessibility: "granted",
    microphone: "granted",
    relaunch_required: false,
  });
  return { host, client, says, labels };
}

describe("standalone stalls, voice drops, ROI veto, and display stickiness regressions", () => {
  it("emits a natural-language user notice without error pills on silent stuck / max_steps / stale_context / type_effect_unknown turns", async () => {
    const cases = [
      {
        name: "stuck",
        goal: "点击目标按钮",
        event: {
          taskId: "t1",
          goal: "点击目标按钮",
          status: "stuck" as const,
          reason: "stall_budget_exhausted",
          steps: 2,
          totalMs: 1200,
        },
        expectPattern: /没能准确定位|再试/,
      },
      {
        name: "type_effect_unknown",
        goal: "输入黄润君",
        event: {
          taskId: "t2",
          goal: "输入黄润君",
          status: "failed" as const,
          reason: "type_effect_unknown",
          steps: 1,
          totalMs: 800,
        },
        expectPattern: /未能确认文字|输入框/,
      },
      {
        name: "stale_context",
        goal: "点击第一个链接",
        event: {
          taskId: "t3",
          goal: "点击第一个链接",
          status: "paused" as const,
          reason: "stale_context",
          steps: 1,
          totalMs: 600,
        },
        expectPattern: /画面状态|已暂停/,
      },
      {
        name: "max_steps",
        goal: "Click the submit button",
        event: {
          taskId: "t4",
          goal: "Click the submit button",
          status: "max_steps" as const,
          steps: 8,
          totalMs: 4000,
        },
        expectPattern: /step limit/i,
      },
    ];

    for (const c of cases) {
      const { host, says, labels } = await startHostFixture({
        liveModel: {
          async *streamFast() {
            yield 'done "unused"\n';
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
            return 8192;
          },
        },
      });
      vi.spyOn(host.loop, "submitTask").mockResolvedValue(c.event);
      const res = await host.runTurn(c.goal, { maxTurns: 2 });
      expect(res.ok, c.name).toBe(false);
      expect(labels, c.name).not.toContain("error");
      expect(says, c.name).toHaveLength(1);
      expect(says[0]?.text, c.name).toMatch(c.expectPattern);
      expect(says[0]?.text, c.name).not.toMatch(
        /stall_budget_exhausted|type_effect_unknown|stale_context|max_steps/,
      );
      await host.stop();
      activeHost = undefined;
    }
  });

  it("treats a turn that cleanly completes after an effect_unknown receipt as ok: true", async () => {
    const { host, client } = await startHostFixture({
      params: {
        postActionSettleMs: 0,
        postActionFreshTimeoutMs: 50,
      },
      liveModel: {
        async *streamFast() {
          yield 'type "黄润君"\n';
        },
        async completeSlow() {
          return {
            content: JSON.stringify({
              goal_met: true,
              keep_running: false,
              progress_made: true,
              next_plan: "",
              user_reply: "已经输入黄润君。",
            }),
            elapsedMs: 1,
          };
        },
        async prefill() {},
        async detectMaxModelLen() {
          return 8192;
        },
      },
    });
    let frameSeq = 1;
    const pushFrame = () => {
      const seq = frameSeq++;
      const now = Date.now();
      client.sendEnvelope("media.frame.meta", {
        seq,
        frame_gen: 1,
        display_id: 1,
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
        frontmost_app: "Feishu",
        frontmost_bundle_id: "com.bytedance.macos.feishu",
        capture_monotonic_ms: now,
      });
      client.sendBinary(
        BINARY_KIND_JPEG,
        now,
        seq,
        createTestJpeg(160, 90, seq * 31),
      );
    };
    pushFrame();
    client.on("message", (msg: HostToCompanionMessage) => {
      if (msg.type === "computer.commands") {
        const payload = msg.data;
        queueMicrotask(() => {
          client.sendEnvelope("computer.command.results", {
            cmd_id: payload.cmd_id,
            ok: false,
            status: "error",
            error: "effect_unknown",
          });
          setTimeout(() => pushFrame(), 15);
        });
      }
    });

    const result = await host.runTurn("在飞书搜索框输入黄润君");
    expect(result).toMatchObject({ ok: true, status: "completed" });
    expect(result.errorCode).toBeUndefined();
  });

  it("skips stateless Stage-2 ROI for context-dependent bare confirmations / deictics while preserving self-contained targets", () => {
    for (const ambiguous of [
      "是的。",
      "对，点击。",
      "点击。",
      "第一个。",
      "打开刚刚那个。",
      "对的，点一下这个",
      "click it",
      "open that one",
      "Right-click",
      "Right-click it",
    ]) {
      expect(isContextDependentGoal(ambiguous), ambiguous).toBe(true);
      expect(
        conditionalRoiSkipReason({
          isTaskKind: true,
          isSpeculative: false,
          hasQueuedGuiFollowup: false,
          hasPriorTaskActions: false,
          hasActivePlan: false,
          command: parseLiveCommand("click 500 500")!,
          frame: makeFrame({ seq: 1, frontmostApp: "Chrome" }),
          targetGoal: ambiguous,
          hasHighConfidenceAxHit: false,
          isMotionTurn: false,
        }),
        ambiguous,
      ).toBe("context_dependent_goal");
    }
    expect(isContextDependentGoal("yes, click it")).toBe(true);

    for (const selfContained of [
      "点击news",
      "Click working folder",
      "点击第三个链接",
      "打开飞书搜索框",
      "click the Submit button",
    ]) {
      expect(isContextDependentGoal(selfContained), selfContained).toBe(false);
    }
  });

  it("scopes roi_veto rejected clicks by goalKey so unrelated tasks are never polluted while same-goal vetos still block", () => {
    const mem = new RejectedClickMemory();
    mem.record(
      {
        x: 500,
        y: 300,
        verb: "click",
        coordSpace: "norm1000",
        app: "Chrome",
        displayId: 1,
        goalKey: "点击新闻",
      },
      "roi_veto",
      1_000,
    );

    expect(
      mem.findMatch(
        {
          x: 502,
          y: 301,
          verb: "click",
          coordSpace: "norm1000",
          app: "Chrome",
          displayId: 1,
          goalKey: "点击新闻",
        },
        1_500,
      ),
    ).toBeDefined();

    expect(
      mem.findMatch(
        {
          x: 502,
          y: 301,
          verb: "click",
          coordSpace: "norm1000",
          app: "Chrome",
          displayId: 1,
          goalKey: "点击设置",
        },
        1_500,
      ),
    ).toBeUndefined();
    expect(
      mem.formatWarning(
        {
          coordSpace: "norm1000",
          app: "Chrome",
          displayId: 1,
          goalKey: "点击设置",
        },
        1_500,
      ),
    ).toBeUndefined();

    // Non-roi_veto entries (e.g. escape_rollback) still apply across goals.
    mem.record(
      {
        x: 200,
        y: 200,
        verb: "click",
        coordSpace: "norm1000",
        app: "Chrome",
        displayId: 1,
        goalKey: "任意目标",
      },
      "escape_rollback",
      1_600,
    );
    expect(
      mem.findMatch(
        {
          x: 201,
          y: 200,
          verb: "click",
          coordSpace: "norm1000",
          app: "Chrome",
          displayId: 1,
          goalKey: "完全不同的目标",
        },
        1_800,
      ),
    ).toBeDefined();
  });

  it("disables Stage-2 noop veto after SlowGear roi_zoom so the recovery click executes instead of stalling", async () => {
    let now = 1_000;
    const clock = () => now;
    const frames = new MutableFrameSource(
      makeFrame({ seq: 1, ts: now, frontmostApp: "Chrome" }),
    );
    const dispatched: LiveCommand[] = [];
    // Turn 1: Fast proposes coarse (220, 340) -> Stage-2 Hop 1 returns noop ->
    // Stage-2 Hop 2 returns noop -> VETOED (never clicks 220,340).
    // SlowGear 1 inspects and sets roi_zoom + plan to click (640, 420).
    // Turn 2: Fast proposes (640, 420) -> Stage-2 crop returns noop, but because
    // allowStage2NoopVeto is false post-SlowGear roi_zoom, the click MUST execute!
    const scriptedFast = [
      "click 220 340\n",
      "noop\n",
      "noop\n",
      "click 640 420\n",
      "noop\n",
      "noop\n",
    ];
    let fastIdx = 0;
    let slowCalls = 0;

    const loop = new LiveLoop({
      model: {
        async *streamFast() {
          yield scriptedFast[fastIdx++] ?? 'done "已点击目标"\n';
        },
        async completeSlow() {
          slowCalls += 1;
          if (slowCalls === 1) {
            return {
              content: JSON.stringify({
                goal_met: false,
                keep_running: true,
                progress_made: false,
                next_plan: "Click the News tab at (640, 420)",
                roi_zoom: [520, 360, 240, 120],
                user_reply: "",
              }),
              elapsedMs: 15,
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
            elapsedMs: 10,
          };
        },
      },
      executor: {
        beginTask() {},
        async execute(cmd) {
          dispatched.push(cmd);
          now += 50;
          frames.setFrame(
            makeFrame({
              seq: dispatched.length + 1,
              ts: now,
              frontmostApp: "Chrome",
              seed: (dispatched.length + 1) * 41,
            }),
          );
          return {
            command: cmd,
            ok: true,
            startedAt: now - 10,
            finishedAt: now,
          };
        },
      },
      frames,
      clock,
      sleep: async () => {},
      getCoordinateSpace: () => "norm1000",
      params: {
        postActionSettleMs: 0,
        postActionFreshTimeoutMs: 20,
        maxConsecutiveStalledBursts: 2,
      },
    });
    try {
      const task = await loop.submitTask("点击 News 标签");
      expect(task.status).toBe("completed");
      expect(
        dispatched
          .filter((c) => c.verb === "click")
          .map((c) => [c.args.x, c.args.y]),
      ).toEqual([[640, 420]]);
    } finally {
      await loop.close();
    }
  });

  it("allows one controlled retry of uncertainText after SlowGear confirms absence and a recovery click succeeds, then stops if retry still fails", async () => {
    const runRetryScenario = async (secondTypeOk: boolean) => {
      let now = 1_000;
      const frames = new MutableFrameSource(
        makeFrame({ seq: 1, ts: now, frontmostApp: "Feishu" }),
      );
      const dispatched: LiveCommand[] = [];
      let typeAttempts = 0;
      let fastTurn = 0;
      const loop = new LiveLoop({
        model: {
          async *streamFast() {
            fastTurn += 1;
            if (fastTurn === 1) {
              yield 'click 300 120\ntype "黄润君"\n';
              return;
            }
            if (fastTurn === 2) {
              yield "click 300 120\n";
              return;
            }
            if (fastTurn === 3) {
              yield 'type "黄润君"\n';
              return;
            }
            if (fastTurn === 4) {
              yield "click 300 120\n";
              return;
            }
            yield 'type "黄润君"\n';
          },
          async completeSlow() {
            if (secondTypeOk && typeAttempts >= 2) {
              return {
                content: JSON.stringify({
                  goal_met: true,
                  keep_running: false,
                  progress_made: true,
                  next_plan: "",
                  user_reply: "",
                }),
                elapsedMs: 10,
              };
            }
            return {
              content: JSON.stringify({
                goal_met: false,
                keep_running: true,
                progress_made: false,
                next_plan: "Refocus the search box and retype 黄润君",
                user_reply: "",
              }),
              elapsedMs: 10,
            };
          },
        },
        executor: {
          beginTask() {},
          async execute(cmd) {
            dispatched.push(cmd);
            now += 50;
            frames.setFrame(
              makeFrame({
                seq: dispatched.length + 1,
                ts: now,
                frontmostApp: "Feishu",
                seed: (dispatched.length + 1) * 37,
              }),
            );
            if (cmd.verb === "type") {
              typeAttempts += 1;
              if (typeAttempts === 1 || !secondTypeOk) {
                return {
                  command: cmd,
                  ok: false,
                  error: "effect_unknown",
                  startedAt: now - 10,
                  finishedAt: now,
                };
              }
            }
            return {
              command: cmd,
              ok: true,
              startedAt: now - 10,
              finishedAt: now,
            };
          },
        },
        frames,
        clock: () => now,
        sleep: async () => {},
        getCoordinateSpace: () => "norm1000",
        params: {
          postActionSettleMs: 0,
          fastBurstMaxSteps: 1,
          maxConsecutiveStalledBursts: 5,
        },
      });
      try {
        const res = await loop.submitTask("在飞书搜索黄润君");
        return { res, typeAttempts };
      } finally {
        await loop.close();
      }
    };

    const recovered = await runRetryScenario(true);
    expect(recovered.res.status).toBe("completed");
    expect(recovered.typeAttempts).toBe(2);

    const capped = await runRetryScenario(false);
    expect(capped.res.status).toBe("failed");
    expect(capped.res.reason).toBe("type_effect_unknown");
    expect(capped.typeAttempts).toBe(2);
  });

  it("escalates screen_edge failures to SlowGear after 1 attempt instead of burning a full FastGear burst", async () => {
    let now = 1_000;
    const frames = new MutableFrameSource(
      makeFrame({
        seq: 1,
        ts: now,
        frontmostApp: "Chrome",
        sourceWidth: 1280,
        sourceHeight: 720,
      }),
    );
    const slowTexts: string[] = [];
    let clickAttemptsBeforeSlow1 = 0;
    let fastCalls = 0;
    let slowCalls = 0;

    const loop = new LiveLoop({
      model: {
        async *streamFast() {
          fastCalls += 1;
          if (slowCalls === 0) {
            yield "click 18 12\n";
            return;
          }
          yield 'hotkey cmd+,\ndone "已打开设置"\n';
        },
        async completeSlow(messages) {
          slowCalls += 1;
          slowTexts.push(extractLastUserText(messages));
          return {
            content: JSON.stringify({
              goal_met: slowCalls >= 2,
              keep_running: slowCalls < 2,
              progress_made: slowCalls >= 2,
              next_plan: slowCalls < 2 ? "Press hotkey cmd+," : "",
              user_reply: "",
            }),
            elapsedMs: 10,
          };
        },
      },
      executor: {
        beginTask() {},
        async execute(cmd) {
          now += 30;
          frames.setFrame(
            makeFrame({
              seq: fastCalls + 1,
              ts: now,
              frontmostApp: "Chrome",
              sourceWidth: 1280,
              sourceHeight: 720,
              seed: (fastCalls + 1) * 23,
            }),
          );
          if (cmd.verb === "click") {
            if (slowCalls === 0) clickAttemptsBeforeSlow1 += 1;
            return {
              command: cmd,
              ok: false,
              error: "screen_edge",
              startedAt: now - 5,
              finishedAt: now,
            };
          }
          return {
            command: cmd,
            ok: true,
            startedAt: now - 5,
            finishedAt: now,
          };
        },
      },
      frames,
      clock: () => now,
      sleep: async () => {},
      getCoordinateSpace: () => "norm1000",
      params: {
        fastBurstMaxSteps: 4,
        postActionSettleMs: 0,
      },
    });
    try {
      const task = await loop.submitTask("打开 Chrome 设置");
      expect(task.status).toBe("completed");
      expect(clickAttemptsBeforeSlow1).toBe(1);
      expect(fastCalls).toBe(2);
      expect(slowCalls).toBe(2);
      expect(slowTexts[0]).toContain("screen_edge");
      expect(slowTexts[0]).toContain("hotkey");
    } finally {
      await loop.close();
    }
  });

  it("deduplicates repeated identical ask replies within one task and pauses cleanly", async () => {
    let now = 1_000;
    const frames = new MutableFrameSource(
      makeFrame({
        seq: 1,
        ts: now,
        frontmostApp: "Chrome",
        sourceWidth: 1280,
        sourceHeight: 720,
      }),
    );
    const executedAsks: string[] = [];
    let fastCalls = 0;

    const loop = new LiveLoop({
      model: {
        async *streamFast() {
          fastCalls += 1;
          if (fastCalls === 1) {
            yield "click 18 12\n";
            return;
          }
          yield 'ask "需要你手动点击一下顶部设置按钮。"\n';
        },
        async completeSlow() {
          return {
            content: JSON.stringify({
              goal_met: false,
              keep_running: true,
              progress_made: false,
              next_plan: "Ask user again",
              user_reply: "",
            }),
            elapsedMs: 10,
          };
        },
      },
      executor: {
        beginTask() {},
        async execute(cmd) {
          now += 30;
          if (cmd.verb === "ask" && typeof cmd.args.text === "string") {
            executedAsks.push(cmd.args.text);
            return {
              command: cmd,
              ok: true,
              startedAt: now - 5,
              finishedAt: now,
            };
          }
          return {
            command: cmd,
            ok: false,
            error: "screen_edge",
            startedAt: now - 5,
            finishedAt: now,
          };
        },
      },
      frames,
      clock: () => now,
      sleep: async () => {},
      getCoordinateSpace: () => "norm1000",
      params: {
        postActionSettleMs: 0,
        maxStepsPerTask: 6,
        maxConsecutiveStalledBursts: 5,
      },
    });
    try {
      const task = await loop.submitTask("打开 Chrome 设置");
      expect(task.status).toBe("paused");
      expect(executedAsks).toEqual(["需要你手动点击一下顶部设置按钮。"]);
      expect(fastCalls).toBe(3);
    } finally {
      await loop.close();
    }
  });

  it("does not run idle rollover or AOT compaction on mid-utterance speculative probes", async () => {
    const now = 1_000;
    const frames = new MutableFrameSource(
      makeFrame({ seq: 1, ts: now, frontmostApp: "Chrome" }),
    );
    let aotCompactionCalls = 0;
    let evictions = 0;
    const loop = new LiveLoop({
      model: {
        async *streamFast() {
          yield "noop\n";
        },
        async completeSlow() {
          aotCompactionCalls += 1;
          return {
            content:
              '{"goal_met":true,"keep_running":false,"next_plan":"","user_reply":""}',
            elapsedMs: 5,
          };
        },
      },
      executor: {
        beginTask() {},
        async execute(cmd) {
          return {
            command: cmd,
            ok: true,
            startedAt: now,
            finishedAt: now + 5,
          };
        },
      },
      frames,
      clock: () => now,
      sleep: async () => {},
      metrics: {
        increment(name) {
          if (name === "evictions") evictions += 1;
        },
      },
      params: {
        inputBudgetTokens: 600,
        rolloverIdleRatio: 0.01,
        aotIdleCompaction: true,
      },
    });
    try {
      await loop.submitPartial("打开飞书");
      await new Promise((resolve) => setTimeout(resolve, 20));
      expect(evictions).toBe(0);
      expect(aotCompactionCalls).toBe(0);
    } finally {
      await loop.close();
    }
  });

  it("keeps short confirmations after explicit non-question clarification prompts instead of dropping them as ambient backchannel", () => {
    expect(
      isAwaitingUserAnswer({
        lastSayText: "请告诉我你要打开哪一个，我就点。",
        lastSayAtMs: 1_000,
        nowMs: 3_000,
      }),
    ).toBe(true);
    expect(
      isAwaitingUserAnswer({
        lastSayText: "Please tell me which link to open.",
        lastSayAtMs: 1_000,
        nowMs: 3_000,
      }),
    ).toBe(true);
    expect(
      triageUtterance("好的。", {
        activeTaskRunning: false,
        lastSayText: "请告诉我你要打开哪一个，我就点。",
        lastSayAtMs: 1_000,
        nowMs: 3_000,
      }),
    ).toMatchObject({ decision: "new_task" });
    // Idle filler without an awaiting prompt still drops cleanly, including polite closings.
    for (const closing of [
      "已经打开了。",
      "已完成，有需要请告诉我。",
      "Done! Please let me know if you need anything else.",
    ]) {
      expect(
        isAwaitingUserAnswer({
          lastSayText: closing,
          lastSayAtMs: 1_000,
          nowMs: 3_000,
        }),
        closing,
      ).toBe(false);
      expect(
        triageUtterance("好的。", {
          activeTaskRunning: false,
          lastSayText: closing,
          lastSayAtMs: 1_000,
          nowMs: 3_000,
        }),
        closing,
      ).toMatchObject({ decision: "drop", reason: "ambient_backchannel" });
    }
  });

  it("promotes active_chat SUPPLEMENT/CORRECT to new_task when the previous task finishes right before classification resolves", async () => {
    let releaseTask!: () => void;
    const taskPending = new Promise<void>((r) => {
      releaseTask = r;
    });
    let releaseClassify!: (resp: Response) => void;
    const classifyPending = new Promise<Response>((r) => {
      releaseClassify = r;
    });
    let fastRuns = 0;
    const fetchFn = vi.fn<typeof fetch>(async (url) =>
      typeof url === "string" && url.endsWith("/classifier")
        ? new Response(null, { status: 404 })
        : classifyPending,
    );

    const { host, client } = await startHostFixture({
      modelConfigResolver: () => ({
        provider: "openai-compatible",
        baseUrl: "http://127.0.0.1:8080/v1",
        model: "fixture",
        apiKey: "fixture",
        supportsVision: true,
        fetchFn,
      }),
      liveModel: {
        async *streamFast() {
          fastRuns += 1;
          if (fastRuns === 1) await taskPending;
          yield 'done "结束"\n';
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
          return 8192;
        },
      },
    });

    const submit = vi.spyOn(host.loop, "submitTask");
    const firstTurn = host.runTurn("点击搜索框");
    await vi.waitFor(() => expect(fastRuns).toBe(1));

    client.sendEnvelope("input.text", {
      source: "voice",
      text: "输入黄润君三个字",
    });
    await vi.waitFor(() =>
      expect(
        fetchFn.mock.calls.some(
          ([url]) =>
            typeof url === "string" && url.endsWith("/chat/completions"),
        ),
      ).toBe(true),
    );

    // First task finishes cleanly while active_chat classification is still in flight.
    releaseTask();
    await firstTurn;

    releaseClassify(
      Response.json({ choices: [{ message: { content: "SUPPLEMENT" } }] }),
    );
    await vi.waitFor(() =>
      expect(submit).toHaveBeenCalledWith("输入黄润君三个字", "voice"),
    );
    expect(host.getFullDuplexRuntimeSnapshot().voiceTriage.new_task).toBe(1);
  });

  it("does not abort an already-finalized utterance's in-flight classification when raw vad_start arrives", async () => {
    let releaseTask!: () => void;
    const taskPending = new Promise<void>((r) => {
      releaseTask = r;
    });
    let releaseClassify!: (resp: Response) => void;
    const classifyPending = new Promise<Response>((r) => {
      releaseClassify = r;
    });
    let fastRuns = 0;
    const fetchFn = vi.fn<typeof fetch>(async (url) =>
      typeof url === "string" && url.endsWith("/classifier")
        ? new Response(null, { status: 404 })
        : classifyPending,
    );

    const { host, client } = await startHostFixture({
      modelConfigResolver: () => ({
        provider: "openai-compatible",
        baseUrl: "http://127.0.0.1:8080/v1",
        model: "fixture",
        apiKey: "fixture",
        supportsVision: true,
        fetchFn,
      }),
      liveModel: {
        async *streamFast() {
          fastRuns += 1;
          if (fastRuns === 1) await taskPending;
          yield 'done "结束"\n';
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
          return 8192;
        },
      },
    });

    const amend = vi.spyOn(host.loop, "amendActiveTask");
    const firstTurn = host.runTurn("打开浏览器页面");
    await vi.waitFor(() => expect(fastRuns).toBe(1));

    client.sendEnvelope("input.text", {
      source: "voice",
      text: "改点右边蓝色按钮",
    });
    await vi.waitFor(() =>
      expect(
        fetchFn.mock.calls.some(
          ([url]) =>
            typeof url === "string" && url.endsWith("/chat/completions"),
        ),
      ).toBe(true),
    );
    const classifySignal = fetchFn.mock.calls.at(-1)?.[1]?.signal;

    // A transient acoustic onset (raw vad_start) must not cancel the finalized utterance.
    client.sendEnvelope("voice.speech_onset", { seq: 1, monotonic_ms: 2000 });
    expect(classifySignal?.aborted).toBe(false);

    releaseClassify(
      Response.json({ choices: [{ message: { content: "CORRECT" } }] }),
    );
    await vi.waitFor(() => expect(amend).toHaveBeenCalledOnce());

    releaseTask();
    await firstTurn;
  });

  it("preserves a recent explicit switch_display for 5s so alignToFrontmostAppDisplayIfNeeded does not yank capture back", async () => {
    let now = 10_000;
    const sentSwitches: number[] = [];
    const makeMultiMeta = (
      activeDisplayId: number,
      seq: number,
    ): MediaFrameMetaData => ({
      seq,
      frame_gen: seq,
      display_id: activeDisplayId,
      width: 1280,
      height: 800,
      scale: 1,
      active_display_rect:
        activeDisplayId === 1 ? [0, 0, 1280, 800] : [1280, 0, 1280, 800],
      displays: [
        {
          display_id: 1,
          rect: [0, 0, 1280, 800],
          scale: 1,
          is_active: activeDisplayId === 1,
          is_primary: true,
        },
        {
          display_id: 2,
          rect: [1280, 0, 1280, 800],
          scale: 1,
          is_active: activeDisplayId === 2,
          is_primary: false,
        },
      ],
      other_display_windows:
        activeDisplayId === 2
          ? [{ display_id: 1, app: "Google Chrome", title: "Chrome" }]
          : [{ display_id: 2, app: "Feishu", title: "Feishu" }],
      cursor: { x: 100, y: 100 },
      frontmost_app: "Google Chrome",
      frontmost_bundle_id: "com.google.Chrome",
      capture_monotonic_ms: now,
    });

    const executor = new CompanionExecutor({
      transport: {
        isClientConnected: true,
        sendJson(type, data) {
          if (type === "computer.inspect.request") {
            const targetId = (data as { peek_display_id?: number })
              .peek_display_id;
            if (targetId !== undefined) {
              sentSwitches.push(targetId);
              queueMicrotask(() => {
                now += 10;
                executor.onFrameMeta(
                  makeMultiMeta(targetId, sentSwitches.length + 1),
                );
              });
            }
          }
          return true;
        },
      },
      getMode: () => "drive",
      getSessionId: () => "display-stickiness",
      clock: () => now,
    });

    executor.onFrameMeta(makeMultiMeta(1, 1));
    executor.beginTask();
    try {
      const switchRes = await executor.execute(
        parseLiveCommand("switch_display 2")!,
        makeFrame({ seq: 1, ts: now, activeDisplayId: 1 }),
        new AbortController().signal,
      );
      expect(switchRes.ok).toBe(true);
      expect(sentSwitches).toEqual([2]);

      // Within 5s, alignToFrontmostAppDisplayIfNeeded must NOT yank back to display 1.
      now += 2_000;
      const alignedSoon = await executor.alignToFrontmostAppDisplayIfNeeded(
        makeFrame({ seq: 2, ts: now, activeDisplayId: 2 }),
        new AbortController().signal,
      );
      expect(alignedSoon).toBe(false);
      expect(sentSwitches).toEqual([2]);

      // After 5s, auto-alignment to frontmost app's display works normally again.
      now += 4_000;
      const alignedLater = await executor.alignToFrontmostAppDisplayIfNeeded(
        makeFrame({ seq: 2, ts: now, activeDisplayId: 2 }),
        new AbortController().signal,
      );
      expect(alignedLater).toBe(true);
      expect(sentSwitches).toEqual([2, 1]);

      // Disconnecting clears sticky switch state even within 5s.
      const switchAgain = await executor.execute(
        parseLiveCommand("switch_display 2")!,
        makeFrame({ seq: 3, ts: now, activeDisplayId: 1 }),
        new AbortController().signal,
      );
      expect(switchAgain.ok).toBe(true);
      executor.onDisconnected();
      executor.onFrameMeta(makeMultiMeta(2, 10));
      now += 1_000;
      const alignedAfterReconnect =
        await executor.alignToFrontmostAppDisplayIfNeeded(
          makeFrame({ seq: 10, ts: now, activeDisplayId: 2 }),
          new AbortController().signal,
        );
      expect(alignedAfterReconnect).toBe(true);
    } finally {
      await executor.endTask();
    }
  });

  it("supports same-step click+type recovery for uncertainText and never unlocks text already confirmed present in an earlier burst", async () => {
    // 1. Same-step recovery: Turn 1 `type "黄润君"` returns effect_unknown ->
    // SlowGear sees progressMade: false -> Turn 2 emits `click + type` in ONE step.
    {
      let now = 1_000;
      const frames = new MutableFrameSource(
        makeFrame({ seq: 1, ts: now, frontmostApp: "Feishu" }),
      );
      let fastTurn = 0;
      let typeCount = 0;
      const loop = new LiveLoop({
        model: {
          async *streamFast() {
            fastTurn += 1;
            if (fastTurn === 1) {
              yield 'click 300 120\ntype "黄润君"\n';
              return;
            }
            yield 'click 300 120\ntype "黄润君"\ndone "已输入"\n';
          },
          async completeSlow() {
            if (typeCount >= 2) {
              return {
                content: JSON.stringify({
                  goal_met: true,
                  keep_running: false,
                  progress_made: true,
                  next_plan: "",
                  user_reply: "",
                }),
                elapsedMs: 5,
              };
            }
            return {
              content: JSON.stringify({
                goal_met: false,
                keep_running: true,
                progress_made: false,
                next_plan: "Click search input and type 黄润君",
                user_reply: "",
              }),
              elapsedMs: 5,
            };
          },
        },
        executor: {
          beginTask() {},
          async execute(cmd) {
            now += 40;
            frames.setFrame(
              makeFrame({
                seq: fastTurn * 10 + typeCount + 2,
                ts: now,
                frontmostApp: "Feishu",
                seed: now,
              }),
            );
            if (cmd.verb === "type") {
              typeCount += 1;
              if (typeCount === 1) {
                return {
                  command: cmd,
                  ok: false,
                  error: "effect_unknown",
                  startedAt: now - 5,
                  finishedAt: now,
                };
              }
            }
            return {
              command: cmd,
              ok: true,
              startedAt: now - 5,
              finishedAt: now,
            };
          },
        },
        frames,
        clock: () => now,
        sleep: async () => {},
        getCoordinateSpace: () => "norm1000",
        params: { postActionSettleMs: 0, maxConsecutiveStalledBursts: 4 },
      });
      try {
        const res = await loop.submitTask("搜索黄润君");
        expect(res.status).toBe("completed");
        expect(typeCount).toBe(2);
      } finally {
        await loop.close();
      }
    }

    // 2. Cross-burst safety: Burst 1 `type "黄润君"` returns effect_unknown ->
    // SlowGear 1 visually confirms progressMade: true -> Burst 2 misses click
    // -> SlowGear 2 returns progressMade: false -> Burst 3 click+type MUST STILL
    // block retyping "黄润君" with `type_effect_unknown`.
    {
      let now = 2_000;
      const frames = new MutableFrameSource(
        makeFrame({ seq: 1, ts: now, frontmostApp: "Feishu" }),
      );
      let fastTurn = 0;
      let slowTurn = 0;
      let typeCount = 0;
      const loop = new LiveLoop({
        model: {
          async *streamFast() {
            fastTurn += 1;
            if (fastTurn === 1) {
              yield 'click 300 120\ntype "黄润君"\n';
              return;
            }
            if (fastTurn === 2) {
              yield "click 300 120\n";
              return;
            }
            yield 'click 300 120\ntype "黄润君"\n';
          },
          async completeSlow() {
            slowTurn += 1;
            return {
              content: JSON.stringify({
                goal_met: false,
                keep_running: true,
                progress_made: slowTurn === 1,
                next_plan:
                  slowTurn === 1 ? "Click Search button" : "Retry search",
                user_reply: "",
              }),
              elapsedMs: 5,
            };
          },
        },
        executor: {
          beginTask() {},
          async execute(cmd) {
            now += 40;
            frames.setFrame(
              makeFrame({
                seq: fastTurn * 10 + 2,
                ts: now,
                frontmostApp: "Feishu",
                seed: now,
              }),
            );
            if (cmd.verb === "type") {
              typeCount += 1;
              return {
                command: cmd,
                ok: false,
                error: "effect_unknown",
                startedAt: now - 5,
                finishedAt: now,
              };
            }
            return {
              command: cmd,
              ok: true,
              startedAt: now - 5,
              finishedAt: now,
            };
          },
        },
        frames,
        clock: () => now,
        sleep: async () => {},
        getCoordinateSpace: () => "norm1000",
        params: {
          postActionSettleMs: 0,
          fastBurstMaxSteps: 1,
          maxConsecutiveStalledBursts: 5,
        },
      });
      try {
        const res = await loop.submitTask("搜索黄润君");
        expect(res.status).toBe("failed");
        expect(res.reason).toBe("type_effect_unknown");
        expect(typeCount).toBe(1);
      } finally {
        await loop.close();
      }
    }
  });

  it("does not launch a blind new_task when active_chat classification fails with 503 right as the active task finishes", async () => {
    let releaseTask!: () => void;
    const taskPending = new Promise<void>((r) => {
      releaseTask = r;
    });
    let releaseClassify!: (resp: Response) => void;
    const classifyPending = new Promise<Response>((r) => {
      releaseClassify = r;
    });
    let fastRuns = 0;
    const fetchFn = vi.fn<typeof fetch>(async (url) =>
      typeof url === "string" && url.endsWith("/classifier")
        ? new Response(null, { status: 404 })
        : classifyPending,
    );

    const { host, client } = await startHostFixture({
      modelConfigResolver: () => ({
        provider: "openai-compatible",
        baseUrl: "http://127.0.0.1:8080/v1",
        model: "fixture",
        apiKey: "fixture",
        supportsVision: true,
        fetchFn,
      }),
      liveModel: {
        async *streamFast() {
          fastRuns += 1;
          if (fastRuns === 1) await taskPending;
          yield 'done "结束"\n';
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
          return 8192;
        },
      },
    });

    const submit = vi.spyOn(host.loop, "submitTask");
    const firstTurn = host.runTurn("打开飞书");
    await vi.waitFor(() => expect(fastRuns).toBe(1));

    client.sendEnvelope("input.text", {
      source: "voice",
      text: "现在进度怎么样？",
    });
    await vi.waitFor(() =>
      expect(
        fetchFn.mock.calls.some(
          ([url]) =>
            typeof url === "string" && url.endsWith("/chat/completions"),
        ),
      ).toBe(true),
    );

    releaseTask();
    await firstTurn;

    // Classifier returns 503 -> catch sets unresolved_follow_up -> must be discarded, NOT promoted to new_task!
    releaseClassify(new Response(null, { status: 503 }));
    await new Promise((resolve) => setTimeout(resolve, 40));
    expect(submit).toHaveBeenCalledOnce();
    expect(host.getFullDuplexRuntimeSnapshot().voiceTriage.new_task).toBe(0);
  });

  it("does not exempt non-type effect_unknown receipts as ok: true in LiveSkydiveHost", async () => {
    const { host, client } = await startHostFixture({
      params: {
        postActionSettleMs: 0,
        postActionFreshTimeoutMs: 50,
      },
      liveModel: {
        async *streamFast() {
          yield "click 400 300\n";
        },
        async completeSlow() {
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
          return 8192;
        },
      },
    });
    let frameSeq = 1;
    const pushFrame = () => {
      const seq = frameSeq++;
      const now = Date.now();
      client.sendEnvelope("media.frame.meta", {
        seq,
        frame_gen: 1,
        display_id: 1,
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
        frontmost_app: "Chrome",
        frontmost_bundle_id: "com.google.Chrome",
        capture_monotonic_ms: now,
      });
      client.sendBinary(
        BINARY_KIND_JPEG,
        now,
        seq,
        createTestJpeg(160, 90, seq * 31),
      );
    };
    pushFrame();
    client.on("message", (msg: HostToCompanionMessage) => {
      if (msg.type === "computer.commands") {
        const payload = msg.data;
        queueMicrotask(() => {
          client.sendEnvelope("computer.command.results", {
            cmd_id: payload.cmd_id,
            ok: false,
            status: "error",
            error: "effect_unknown",
          });
          setTimeout(() => pushFrame(), 15);
        });
      }
    });

    const result = await host.runTurn("点击确认按钮");
    expect(result.ok).toBe(false);
    expect(result.errorCode).toBe("command_failed");
  });

  it("preserves Utterance 2 active VAD speech hold when Utterance 1 classification resolves late", async () => {
    let releaseTask!: () => void;
    const taskPending = new Promise<void>((r) => {
      releaseTask = r;
    });
    let releaseClassify!: (resp: Response) => void;
    const classifyPending = new Promise<Response>((r) => {
      releaseClassify = r;
    });
    let fastRuns = 0;
    const fetchFn = vi.fn<typeof fetch>(async (url) =>
      typeof url === "string" && url.endsWith("/classifier")
        ? new Response(null, { status: 404 })
        : classifyPending,
    );

    const { host, client } = await startHostFixture({
      extraHostOptions: {
        settings: {
          mode: "drive",
          voiceMode: "local-live",
          voiceSttEnabled: true,
          spokenRepliesEnabled: false,
        },
        useNeuralVad: false,
        neuralVadFactory: false,
        voiceConfigResolver: () => ({
          voiceMode: "local-live",
          handsFree: true,
          useNeuralVad: false,
          neuralVadFactory: false,
          minVoicedMs: 80,
          vadOptions: { startMs: 40, hangoverMs: 600, minDb: -45 },
          sttAdapter: {
            id: "fixture",
            async transcribe() {
              return { text: "停一下", durationMs: 400 };
            },
          },
        }),
      },
      modelConfigResolver: () => ({
        provider: "openai-compatible",
        baseUrl: "http://127.0.0.1:8080/v1",
        model: "fixture",
        apiKey: "fixture",
        supportsVision: true,
        fetchFn,
      }),
      liveModel: {
        async *streamFast() {
          fastRuns += 1;
          if (fastRuns === 1) await taskPending;
          yield 'done "结束"\n';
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
          return 8192;
        },
      },
    });

    const setUserSpeakingSpy = vi.spyOn(host.triggerRouter, "setUserSpeaking");
    const firstTurn = host.runTurn("打开浏览器页面");
    await vi.waitFor(() => expect(fastRuns).toBe(1));

    // Utterance 1 enters in-flight classification.
    client.sendEnvelope("input.text", {
      source: "voice",
      text: "顺便帮我看一下右边",
    });
    await vi.waitFor(() =>
      expect(
        fetchFn.mock.calls.some(
          ([url]) =>
            typeof url === "string" && url.endsWith("/chat/completions"),
        ),
      ).toBe(true),
    );

    // User begins speaking Utterance 2 (active voiced audio >= 300ms -> VAD active).
    setUserSpeakingSpy.mockClear();
    client.sendEnvelope("mic.state", { state: "listening" });
    const samplesPerChunk = 960;
    for (let c = 0; c < 12; c += 1) {
      const buf = new Int16Array(samplesPerChunk);
      for (let i = 0; i < samplesPerChunk; i += 1) {
        buf[i] = Math.round(
          12_000 * Math.sin((2 * Math.PI * 440 * i) / 24_000),
        );
      }
      client.sendBinary(
        BINARY_KIND_MIC_PCM16,
        1000 + c * 40,
        c + 1,
        new Uint8Array(buf.buffer, buf.byteOffset, buf.byteLength),
      );
    }

    await vi.waitFor(() =>
      expect(setUserSpeakingSpy).toHaveBeenCalledWith(true),
    );
    setUserSpeakingSpy.mockClear();

    // Utterance 1 resolves to SUPPLEMENT (`soft_steer`) while Utterance 2 is still speaking.
    releaseClassify(
      Response.json({ choices: [{ message: { content: "SUPPLEMENT" } }] }),
    );
    await vi.waitFor(() =>
      expect(host.getFullDuplexRuntimeSnapshot().voiceTriage.soft_steer).toBe(
        1,
      ),
    );

    // Utterance 2's active speech hold MUST NOT be released (`setUserSpeaking(false)` never called)!
    expect(setUserSpeakingSpy).not.toHaveBeenCalledWith(false);

    releaseTask();
    await firstTurn;
  });
});
