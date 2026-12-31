import * as jpegCodec from "./jpeg-codec.js";
import { describe, expect, it, vi } from "vitest";
import {
  BINARY_KIND_JPEG,
  type HostToCompanionMessage,
  type MediaFrameMetaData,
} from "../protocol/types.js";
import { createInMemoryCompanionTransportPair } from "../transport/companion-transport.js";
import { isExplicitRepeatRequest } from "./cycle.js";
import { LiveSkydiveHost } from "./host.js";
import { LEDGER_SUMMARY_TAG, LiveLedger } from "./ledger.js";
import { LIVE_PARAMS, resolveLiveParams } from "./params.js";
import { buildLiveSystemPrompt, fastContinuationTurn } from "./prompts.js";
import { isAmbientAudioCueFiller } from "./triggers.js";
import type { LiveSlowCompletion } from "./types.js";

function makeSolidJpeg(
  width: number,
  height: number,
  r: number,
  g: number,
  b: number,
): Uint8Array {
  const rgba = new Uint8Array(width * height * 4);
  for (let i = 0; i < width * height * 4; i += 4) {
    rgba[i] = r;
    rgba[i + 1] = g;
    rgba[i + 2] = b;
    rgba[i + 3] = 255;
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
  width = 160,
  height = 90,
): MediaFrameMetaData {
  return {
    seq,
    frame_gen: 1,
    exclusion_epoch: 0,
    display_id: 1,
    width,
    height,
    scale: 1,
    active_display_rect: [0, 0, width, height],
    displays: [
      {
        display_id: 1,
        rect: [0, 0, width, height],
        x: 0,
        y: 0,
        width,
        height,
        scale: 1,
        is_active: true,
        is_primary: true,
      },
    ],
    cursor: { x: Math.round(width / 2), y: Math.round(height / 2) },
    capture_monotonic_ms: 1000 + seq * 100,
    frontmost_app: "Chromium",
    frontmost_bundle_id: "org.chromium.Chromium",
  };
}

describe("Round 7 RSI regressions — multi-action chunking, ambient filler suppression & wait-loop breaker", () => {
  it("filters standalone ambient audio-cue interjections without dropping actionable short replies", () => {
    for (const filler of [
      "Yeah",
      "yeah",
      "Yep",
      "嗯",
      "啊",
      "呃",
      "额",
      "哦",
      "uh",
      "um",
      "hm",
      "hmm",
      "mhm",
      "huh",
      "ah",
      "oh",
      "ha",
      "haha",
      "哈哈",
    ]) {
      expect(isAmbientAudioCueFiller(filler)).toBe(true);
    }

    for (const actionable of [
      "yes",
      "no",
      "ok",
      "okay",
      "stop",
      "停",
      "好",
      "这张把它留下来",
    ]) {
      expect(isAmbientAudioCueFiller(actionable)).toBe(false);
    }
  });

  it("filters fillers and never interprets a speech prefix as channel metadata", async () => {
    const { hostTransport } = createInMemoryCompanionTransportPair();
    const seenTexts: string[] = [];
    let lockedAnchors = 0;
    let fastCalls = 0;

    const host = new LiveSkydiveHost({
      transport: hostTransport,
      settings: {
        mode: "drive",
        provider: "openai-compatible",
        modelName: "test",
        baseUrl: "http://127.0.0.1:1/v1",
        supportsVision: true,
        spokenRepliesEnabled: false,
      },
      params: {
        maxStepsPerTask: 3,
        waitMinMs: 40,
        waitStreamingObserveMs: 40,
      },
      liveModel: {
        async *streamFast(messages): AsyncIterable<string> {
          fastCalls += 1;
          const last = messages[messages.length - 1];
          const text =
            typeof last?.content === "string"
              ? last.content
              : (last?.content
                  .filter((p) => p.type === "text")
                  .map((p) => p.text)
                  .join("\n") ?? "");
          seenTexts.push(text);
          if (fastCalls === 1) {
            yield "wait 120\n";
          } else {
            yield 'done "ok"\n';
          }
        },
        completeSlow(): Promise<LiveSlowCompletion> {
          return Promise.resolve({
            content:
              '{"goal_met":true,"keep_running":false,"next_plan":"","user_reply":""}',
            elapsedMs: 1,
          });
        },
        prefill: async () => {},
        detectMaxModelLen: async () => undefined,
      },
    });
    host.on("event", (ev) => {
      if (ev.type === "task.completed") {
        lockedAnchors = host.getFullDuplexRuntimeSnapshot().onsetAnchorsLocked;
      }
    });

    await host.start();
    host.frameStore.ingestCompanionFrame(
      makeFrameMeta(1),
      makeSolidJpeg(160, 90, 20, 20, 20),
    );
    const pushed = vi.spyOn(host.loop, "pushLive");
    const audio = { anchorCompanionSeq: 1 };
    host.pushLiveSpeech("嗯。", audio);
    host.pushLiveSpeech("um...", audio);
    expect(host.pushLiveSpeech("Yeah.", { ...audio, channel: "ambient" })).toBe(
      false,
    );
    expect(pushed).not.toHaveBeenCalled();
    const res = await host.runTurn("Wait for penguin cue");
    expect(res.ok).toBe(true);
    expect(seenTexts.join("\n")).not.toContain("嗯。");
    expect(lockedAnchors).toBe(0);
    pushed.mockClear();
    host.pushLiveSpeech("Yeah.");
    host.pushLiveSpeech("[Arena spoken audio cue]: Yeah.");
    host.pushLiveSpeech("停", audio);
    expect(pushed.mock.calls.map(([item]) => item.speech)).toEqual([
      "Yeah.",
      "[Arena spoken audio cue]: Yeah.",
      "停",
    ]);
    expect(pushed.mock.calls.at(-1)?.[0].anchorCompanionSeq).toBe(1);
    pushed.mockRestore();
    await host.stop("shutdown");
  });

  it("allows up to 6 pure safe control/movement keys in one turn and blocks unsafe keys or mixed clicks", async () => {
    const executed: string[] = [];
    let fastCalls = 0;

    const runScenario = async (lines: readonly string[]): Promise<string[]> => {
      executed.length = 0;
      fastCalls = 0;
      const { hostTransport } = createInMemoryCompanionTransportPair();
      const host = new LiveSkydiveHost({
        transport: hostTransport,
        settings: {
          mode: "drive",
          provider: "openai-compatible",
          modelName: "test",
          baseUrl: "http://127.0.0.1:1/v1",
          supportsVision: true,
          spokenRepliesEnabled: false,
        },
        params: {
          fastTurnMaxActions: 1,
          postActionSettleMs: 5,
          postActionFreshTimeoutMs: 25,
        },
        liveExecutor: {
          beginTask() {},
          async endTask() {},
          async releaseAll() {},
          async execute(cmd) {
            executed.push(cmd.raw);
            const now = Date.now();
            return { command: cmd, ok: true, startedAt: now, finishedAt: now };
          },
        },
        liveModel: {
          async *streamFast(): AsyncIterable<string> {
            fastCalls += 1;
            if (fastCalls === 1) {
              for (const l of lines) yield `${l}\n`;
            } else {
              yield 'done "finished"\n';
            }
          },
          completeSlow(): Promise<LiveSlowCompletion> {
            return Promise.resolve({
              content:
                '{"goal_met":true,"keep_running":false,"next_plan":"","user_reply":""}',
              elapsedMs: 1,
            });
          },
          prefill: async () => {},
          detectMaxModelLen: async () => undefined,
        },
      });
      await host.start();
      const res = await host.runTurn("Operate arm controls");
      expect(res.ok).toBe(true);
      await host.stop("shutdown");
      return [...executed];
    };

    // 7 safe movement keys -> execute 6, cap #7.
    const safeOut = await runScenario([
      "hold_key w 400",
      "hold_key a 800",
      "hold_key s 400",
      "press space",
      "press arrowright",
      "press arrowleft",
      "press d",
    ]);
    expect(safeOut).toEqual([
      "hold_key w 400",
      "hold_key a 800",
      "hold_key s 400",
      "press space",
      "press arrowright",
      "press arrowleft",
    ]);

    // Unsafe commit key `Enter` stops chunking at 1.
    const enterOut = await runScenario(["press w", "press Enter"]);
    expect(enterOut).toEqual(["press w"]);

    // `tab` is excluded from pure movement/control chunks (stops at 1).
    const tabOut = await runScenario(["press w", "press tab"]);
    expect(tabOut).toEqual(["press w"]);

    // Over-long hold (>1500ms) stops chunking at 1; exact 1500ms is allowed.
    const longHoldOut = await runScenario(["press w", "hold_key a 2000"]);
    expect(longHoldOut).toEqual(["press w"]);
    const exactHoldOut = await runScenario([
      "hold_key w 1500",
      "hold_key a 1500",
    ]);
    expect(exactHoldOut).toEqual(["hold_key w 1500", "hold_key a 1500"]);

    // Modifier shortcut stops chunking at 1.
    const modOut = await runScenario(["press w", "hotkey cmd+q"]);
    expect(modOut).toEqual(["press w"]);

    // Mixing pointer click stops chunking at 1.
    const mixedOut = await runScenario(["press w", "click 300 300"]);
    expect(mixedOut).toEqual(["press w"]);
  });

  it("enforces fail-closed fresh-frame, visual-diff, modal/AX, guide-mode, held-modifier, and secureInput safety boundaries on drag and key chunks", async () => {
    const runCompanionChunkScenario = async (
      lines: readonly string[],
      opts: {
        readonly mode?: "drive" | "guide";
        readonly asyncFrameMode?: "unchanged" | "changed_12pct" | "none";
        readonly axElements?: Array<{
          readonly role: string;
          readonly name: string;
          readonly bounds: readonly [number, number, number, number];
          readonly in_dialog?: boolean;
          readonly is_focused_editable?: boolean;
        }>;
        readonly axFrameSeq?: number;
        readonly secureInput?: boolean;
        readonly expectOk?: boolean;
        readonly secondTurnLines?: readonly string[];
      } = {},
    ): Promise<string[]> => {
      const dispatched: string[] = [];
      let fastCalls = 0;
      let frameSeq = 1;
      const hostRef: { current?: LiveSkydiveHost } = {};
      const { hostTransport, createCompanionClient } =
        createInMemoryCompanionTransportPair();
      const companion = createCompanionClient();
      let resolveSession!: () => void;
      const sessionReady = new Promise<void>((resolve) => {
        resolveSession = resolve;
      });
      companion.on("message", (msg: HostToCompanionMessage) => {
        if (msg.type === "session.created") {
          resolveSession();
          return;
        }
        if (msg.type === "computer.commands") {
          for (const c of msg.data.cmds) {
            if (c.verb === "release" && c.args[0] === "all") continue;
            dispatched.push(
              `${c.verb}:${c.target ? `${Math.round(c.target.x)},${Math.round(c.target.y)}` : c.args.join(",")}`,
            );
          }
          // Production/Arena order: send receipt FIRST, then deliver fresh frame async.
          companion.sendEnvelope("computer.command.results", {
            cmd_id: msg.data.cmd_id,
            ok: true,
            status: "succeeded",
            code: "ok",
          });
          const frameMode = opts.asyncFrameMode ?? "unchanged";
          if (frameMode !== "none") {
            setTimeout(() => {
              if (!hostRef.current) return;
              frameSeq += 1;
              const rgb = frameMode === "changed_12pct" ? 240 : 15;
              companion.sendEnvelope(
                "media.frame.meta",
                makeFrameMeta(frameSeq),
              );
              companion.sendBinary(
                BINARY_KIND_JPEG,
                1100 + frameSeq * 100,
                frameSeq,
                makeSolidJpeg(160, 90, rgb, rgb, rgb),
              );
            }, 25);
          }
        }
      });

      const host = new LiveSkydiveHost({
        transport: hostTransport,
        settings: {
          mode: opts.mode ?? "drive",
          provider: "openai-compatible",
          modelName: "test",
          baseUrl: "http://127.0.0.1:1/v1",
          supportsVision: true,
          spokenRepliesEnabled: false,
        },
        params: {
          fastTurnMaxActions: 1,
          postActionSettleMs: 5,
          postActionFreshTimeoutMs: 120,
        },
        liveModel: {
          async *streamFast(): AsyncIterable<string> {
            fastCalls += 1;
            if (fastCalls === 1) {
              for (const l of lines) yield `${l}\n`;
            } else if (fastCalls === 2 && opts.secondTurnLines) {
              for (const l of opts.secondTurnLines) yield `${l}\n`;
            } else {
              yield 'done "done"\n';
            }
          },
          completeSlow(): Promise<LiveSlowCompletion> {
            return Promise.resolve({
              content:
                '{"goal_met":true,"keep_running":false,"next_plan":"","user_reply":""}',
              elapsedMs: 1,
            });
          },
          prefill: async () => {},
          detectMaxModelLen: async () => undefined,
        },
      });
      hostRef.current = host;
      await host.start();
      companion.connect();
      companion.sendEnvelope("auth", {
        token: host.authToken,
        protocol_version: 1,
        protocol_minor: 1,
        app_version: "1.0.0-test",
        pid: 9393,
        capabilities: ["protocol.v1.1", "lease.actuator_epoch"],
      });
      await Promise.race([
        sessionReady,
        new Promise<void>((r) => setTimeout(r, 300)),
      ]);
      companion.sendEnvelope("permissions.status", {
        screen_recording: "granted",
        accessibility: "granted",
        microphone: "not_determined",
        relaunch_required: false,
      });
      const frameReady = new Promise<void>((resolve) => {
        host.once("frame", () => resolve());
      });
      companion.sendEnvelope("media.frame.meta", {
        ...makeFrameMeta(1),
        ...(opts.secureInput ? { secure_input: true } : {}),
      });
      companion.sendBinary(
        BINARY_KIND_JPEG,
        1100,
        1,
        makeSolidJpeg(160, 90, 15, 15, 15),
      );
      await Promise.race([
        frameReady,
        new Promise<void>((r) => setTimeout(r, 300)),
      ]);
      if (opts.axElements) {
        companion.sendEnvelope("ax.elements", {
          table_id: "ax-1",
          frame_seq: opts.axFrameSeq ?? 1,
          target_pid: 9393,
          target_bundle_id: "org.chromium.Chromium",
          truncated: false,
          elements: opts.axElements.map((e, idx) => ({
            n: idx + 1,
            role: e.role,
            name: e.name,
            bounds: e.bounds,
            actions: [],
            enabled: true,
            ...(e.in_dialog ? { in_dialog: true } : {}),
            ...(e.is_focused_editable ? { is_focused_editable: true } : {}),
          })),
        });
        await new Promise((r) => setTimeout(r, 15));
      }

      const res = await host.runTurn("Operate stage controls");
      expect(res.ok).toBe(opts.expectOk ?? true);
      await host.stop("shutdown");
      return dispatched;
    };

    // Non-AX left clicks strictly stay capped at 1 per K2 contract.
    expect(
      await runCompanionChunkScenario(["click 20 40", "click 80 40"]),
    ).toHaveLength(1);

    // 4 distinct-start drags with async unchanged post-action frames -> execute 3, cap #4.
    expect(
      await runCompanionChunkScenario([
        "drag 15 20 30 70",
        "drag 50 20 65 70",
        "drag 85 20 100 70",
        "drag 120 20 135 70",
      ]),
    ).toHaveLength(3);

    // Same-start, clamped-duplicate-start, and zero-length drags -> strictly cap at 1.
    expect(
      await runCompanionChunkScenario([
        "drag 20 20 40 70",
        "drag 25 25 100 70",
      ]),
    ).toHaveLength(1);
    expect(
      await runCompanionChunkScenario(["drag -30 20 50 70", "drag 0 20 50 70"]),
    ).toHaveLength(1);
    expect(
      await runCompanionChunkScenario([
        "drag 20 20 21 21",
        "drag 80 20 100 70",
      ]),
    ).toHaveLength(1);

    // Async receipt-before-frame race: 90% diff arriving 25ms AFTER receipt aborts drag #2+.
    expect(
      await runCompanionChunkScenario(
        ["drag 15 20 30 70", "drag 60 20 80 70", "drag 110 20 130 70"],
        { asyncFrameMode: "changed_12pct" },
      ),
    ).toHaveLength(1);

    // No post-action frame (stale_frame_timeout) fails closed at drag #1.
    expect(
      await runCompanionChunkScenario(
        ["drag 15 20 30 70", "drag 60 20 80 70"],
        { asyncFrameMode: "none" },
      ),
    ).toHaveLength(1);

    // Modal AXDialog or 1-frame lagging AX elements fail closed to 1 drag/turn.
    expect(
      await runCompanionChunkScenario(
        ["drag 15 20 30 70", "drag 60 20 80 70"],
        {
          axElements: [
            {
              role: "AXDialog",
              name: "Confirm",
              bounds: [10, 10, 80, 60],
              in_dialog: true,
            },
          ],
        },
      ),
    ).toHaveLength(1);
    expect(
      await runCompanionChunkScenario(
        ["drag 15 20 30 70", "drag 60 20 80 70"],
        {
          axFrameSeq: 0,
          axElements: [
            { role: "AXButton", name: "OK", bounds: [10, 10, 30, 20] },
          ],
        },
      ),
    ).toHaveLength(1);

    // Modal AXDialog or focused editable text field blocks key chunking.
    expect(
      await runCompanionChunkScenario(["press w", "press a", "press s"], {
        axElements: [
          {
            role: "AXDialog",
            name: "Confirm",
            bounds: [10, 10, 80, 60],
            in_dialog: true,
          },
        ],
      }),
    ).toHaveLength(1);
    expect(
      await runCompanionChunkScenario(["press w", "press a", "press s"], {
        axElements: [
          {
            role: "AXTextField",
            name: "Message",
            bounds: [10, 10, 80, 24],
            is_focused_editable: true,
          },
        ],
      }),
    ).toHaveLength(1);

    // secureInput blocks both drag and key chunks (0 dispatched via SafetyGate).
    expect(
      await runCompanionChunkScenario(
        ["drag 15 20 30 70", "drag 60 20 80 70"],
        { secureInput: true, expectOk: false },
      ),
    ).toHaveLength(0);
    expect(
      await runCompanionChunkScenario(["press w", "press a", "press s"], {
        secureInput: true,
        expectOk: false,
      }),
    ).toHaveLength(0);

    // Async visual diff (>=12%) mid-key-chunk aborts key #2+.
    expect(
      await runCompanionChunkScenario(["press space", "press w", "press a"], {
        asyncFrameMode: "changed_12pct",
      }),
    ).toHaveLength(1);

    // Real CompanionExecutor hold_key must release active held state so subsequent
    // hold_key/press commands in the SAME and NEXT turn continue chunking.
    expect(
      await runCompanionChunkScenario(
        ["hold_key w 60", "hold_key a 60", "press space"],
        { secondTurnLines: ["press d", "press e"] },
      ),
    ).toEqual([
      "hold:w",
      "release:w",
      "hold:a",
      "release:a",
      "press:space",
      "press:d",
      "press:e",
    ]);

    // Real CompanionExecutor key_down cmd keeps hasActiveHeldInput=true until key_up,
    // blocking subsequent key chunking across turns.
    expect(
      await runCompanionChunkScenario(["key_down cmd"], {
        secondTurnLines: ["press w", "press q"],
      }),
    ).toEqual(["hold:cmd", "press:w"]);

    // Guide mode blocks key chunking even with liveExecutor.
    const guideExec: string[] = [];
    const { hostTransport: guideTransport } =
      createInMemoryCompanionTransportPair();
    let guideCalls = 0;
    const guideHost = new LiveSkydiveHost({
      transport: guideTransport,
      settings: {
        mode: "guide",
        provider: "openai-compatible",
        modelName: "test",
        baseUrl: "http://127.0.0.1:1/v1",
        supportsVision: true,
        spokenRepliesEnabled: false,
      },
      params: { fastTurnMaxActions: 1 },
      liveExecutor: {
        beginTask() {},
        async endTask() {},
        async releaseAll() {},
        async execute(cmd) {
          guideExec.push(cmd.raw);
          const now = Date.now();
          return { command: cmd, ok: true, startedAt: now, finishedAt: now };
        },
      },
      liveModel: {
        async *streamFast(): AsyncIterable<string> {
          guideCalls += 1;
          if (guideCalls === 1) {
            yield "press w\npress a\npress s\n";
          } else {
            yield 'done "ok"\n';
          }
        },
        completeSlow: async () => ({
          content:
            '{"goal_met":true,"keep_running":false,"next_plan":"","user_reply":""}',
          elapsedMs: 1,
        }),
        prefill: async () => {},
        detectMaxModelLen: async () => undefined,
      },
    });
    await guideHost.start();
    await guideHost.runTurn("Annotate only");
    await guideHost.stop("shutdown");
    expect(guideExec.length).toBeLessThanOrEqual(1);

    // Held modifier (hasHeldInput: true) blocks key chunking (prevents Cmd+W / Cmd+Q burst).
    const heldExec: string[] = [];
    const { hostTransport: heldTransport } =
      createInMemoryCompanionTransportPair();
    let heldCalls = 0;
    const heldExecutor: NonNullable<
      NonNullable<
        ConstructorParameters<typeof LiveSkydiveHost>[0]
      >["liveExecutor"]
    > & { readonly hasHeldInput: boolean } = {
      hasHeldInput: true,
      beginTask() {},
      async endTask() {},
      async releaseAll() {},
      async execute(cmd) {
        heldExec.push(cmd.raw);
        const now = Date.now();
        return { command: cmd, ok: true, startedAt: now, finishedAt: now };
      },
    };
    const heldHost = new LiveSkydiveHost({
      transport: heldTransport,
      settings: {
        mode: "drive",
        provider: "openai-compatible",
        modelName: "test",
        baseUrl: "http://127.0.0.1:1/v1",
        supportsVision: true,
        spokenRepliesEnabled: false,
      },
      params: { fastTurnMaxActions: 1 },
      liveExecutor: heldExecutor,
      liveModel: {
        async *streamFast(): AsyncIterable<string> {
          heldCalls += 1;
          if (heldCalls === 1) {
            yield "press w\npress q\n";
          } else {
            yield 'done "ok"\n';
          }
        },
        completeSlow: async () => ({
          content:
            '{"goal_met":true,"keep_running":false,"next_plan":"","user_reply":""}',
          elapsedMs: 1,
        }),
        prefill: async () => {},
        detectMaxModelLen: async () => undefined,
      },
    });
    await heldHost.start();
    await heldHost.runTurn("Check held modifier");
    await heldHost.stop("shutdown");
    expect(heldExec).toEqual(["press w"]);
  });

  it("caps consecutive motion wait steps at 8 and aligns prompts + ledger stripping with multi-action rules", () => {
    expect(LIVE_PARAMS.maxConsecutiveWaitStepsWithMotion).toBe(8);

    const sysPrompt = buildLiveSystemPrompt({
      os: "macos",
      coordinateSpace: "norm1000",
    });
    expect(sysPrompt).toContain("Single-Action Closed-Loop GUI Rule");
    expect(sysPrompt).toContain("deterministic form sequence");

    const cont = fastContinuationTurn({
      ts: 1700000000000,
      goal: "Test chunking contract",
      frame: { seq: 1, width: 1280, height: 720 },
      step: 2,
      maxSteps: 24,
      burst: 2,
      maxBurst: 12,
      previous: [],
      coordinateSpace: "norm1000",
    });
    expect(cont).toContain("Emit EXACTLY ONE mutating GUI command");
    expect(cont).toContain("Output raw DSL lines only");
    expect(isExplicitRepeatRequest("进阶 · 连续测试 · L1")).toBe(false);
    expect(isExplicitRepeatRequest("连续播放的视频")).toBe(false);
    expect(isExplicitRepeatRequest("连续点击")).toBe(true);
    expect(isExplicitRepeatRequest("连续按三次")).toBe(true);

    const ledger = new LiveLedger({
      systemPrompt: "sys",
      params: resolveLiveParams({
        contextWindowTokens: 1200,
        slowMaxTokens: 200,
        evictHighRatio: 0.7,
        evictTargetRatio: 0.3,
        rolloverIdleRatio: 0.5,
      }),
    });
    for (let i = 1; i <= 30; i += 1) {
      ledger.appendUser(
        `Emit EXACTLY ONE mutating GUI command without done\nGoal: step_${String(i)}`,
        [],
      );
      ledger.appendAssistant("noop");
    }
    expect(ledger.rolloverIfIdle()).toBe(true);
    const summary =
      ledger.turns.find((t) => t.tag === LEDGER_SUMMARY_TAG)?.text ?? "";
    expect(summary).not.toContain("Emit EXACTLY ONE mutating GUI command");
    expect(summary).toContain("Goal: step_1");
  });

  it("extends sparse streaming wait while waking in 0ms on speech onset", async () => {
    const { hostTransport } = createInMemoryCompanionTransportPair();
    let fastCalls = 0;
    let firstWaitStartedAt = 0;
    let secondCallAt = 0;
    const hostRef: { current?: LiveSkydiveHost } = {};
    const host = new LiveSkydiveHost({
      transport: hostTransport,
      settings: {
        mode: "drive",
        provider: "openai-compatible",
        modelName: "test",
        baseUrl: "http://127.0.0.1:1/v1",
        supportsVision: true,
        spokenRepliesEnabled: false,
      },
      params: {
        maxStepsPerTask: 3,
        waitStreamingObserveMs: 550,
      },
      liveModel: {
        async *streamFast(): AsyncIterable<string> {
          fastCalls += 1;
          if (fastCalls === 1) {
            firstWaitStartedAt = Date.now();
            setTimeout(() => {
              hostRef.current?.pushLiveSpeech("这张把它留下来。", {
                anchorCompanionSeq: 1,
              });
            }, 90);
            yield "wait 2500\n";
          } else {
            secondCallAt = Date.now();
            yield 'done "reacted"\n';
          }
        },
        completeSlow(): Promise<LiveSlowCompletion> {
          return Promise.resolve({
            content:
              '{"goal_met":true,"keep_running":false,"next_plan":"","user_reply":""}',
            elapsedMs: 1,
          });
        },
        prefill: async () => {},
        detectMaxModelLen: async () => undefined,
      },
    });
    hostRef.current = host;
    await host.start();
    host.frameStore.ingestCompanionFrame(
      makeFrameMeta(1),
      makeSolidJpeg(160, 90, 20, 20, 20),
    );
    const res = await host.runTurn("Wait for spoken cue");
    expect(res.ok).toBe(true);
    expect(secondCallAt - firstWaitStartedAt).toBeLessThan(400);
    await host.stop("shutdown");
  });
});
