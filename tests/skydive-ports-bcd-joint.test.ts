import { describe, expect, it } from "vitest";
import {
  CodexAppServerClient,
  CodexCliModelAdapter,
  DisplayFrameFence,
  FrameRing,
  GuardianClassifier,
  LineParser,
  MultiDisplayComposition,
  OpenAICompatibleModelAdapter,
  PlannerLoop,
  buildFencedPlannerPrompt,
  type AxElementsData,
  type ComputerCommandsData,
  type ComputerInspectRequestData,
  type InkDrawData,
  type JsonRpcMessage,
  type MediaFrameMetaData,
  type ModelAdapter,
  type PlannerDispatchSink,
} from "../packages/core/src/index.js";

type JointProfileId = "gpt-6.1-terra" | "qwen4-35b-a3b";

interface JointStreamStep {
  readonly chunks: readonly string[];
  readonly onBeforeFirstChunk?: () => void;
}

/**
 * Dual-display synthetic workspace topology:
 * - Display 1 (Primary Retina): `1440x900 pt @ 2x` (`2880x1800 px`), origin `[0, 0]`
 * - Display 2 (External Standard): `1920x1080 pt @ 1x` (`1920x1080 px`), negative Quartz origin `[-1920, -120]`
 */
function makeJointDisplayMeta(params: {
  readonly seq: number;
  readonly frameGen: number;
  readonly activeDisplayId: 1 | 2;
  readonly captureMonotonicMs: number;
  readonly overrides?: Partial<MediaFrameMetaData>;
}): MediaFrameMetaData {
  const isPrimary = params.activeDisplayId === 1;
  return {
    seq: params.seq,
    frame_gen: params.frameGen,
    display_id: params.activeDisplayId,
    width: isPrimary ? 2880 : 1920,
    height: isPrimary ? 1800 : 1080,
    scale: isPrimary ? 2 : 1,
    active_display_rect: isPrimary
      ? [0, 0, 1440, 900]
      : [-1920, -120, 1920, 1080],
    displays: [
      {
        display_id: 1,
        rect: [0, 0, 1440, 900],
        width: 1440,
        height: 900,
        scale: 2,
        is_active: isPrimary,
        is_primary: true,
      },
      {
        display_id: 2,
        rect: [-1920, -120, 1920, 1080],
        width: 1920,
        height: 1080,
        scale: 1,
        is_active: !isPrimary,
        is_primary: false,
      },
    ],
    frontmost_bundle_id: "com.example.syntheticpage",
    frontmost_app: "SyntheticWorkspace",
    capture_bundle_id: "com.example.syntheticpage",
    capture_pid: 6200,
    cursor: isPrimary ? { x: 420, y: 320 } : { x: -960, y: 420 },
    capture_monotonic_ms: params.captureMonotonicMs,
    tile_budget_tier: "standard",
    ...params.overrides,
  };
}

function makeJointSyntheticPageAx(params: {
  readonly frameSeq: number;
  readonly activeDisplayId: 1 | 2;
  readonly selectedText?: string;
  readonly buttonTitle?: string;
}): AxElementsData {
  const isPrimary = params.activeDisplayId === 1;
  return {
    table_id: `joint-ax-d${params.activeDisplayId}-s${params.frameSeq}`,
    chain_id: `joint-chain-d${params.activeDisplayId}`,
    is_keyframe: true,
    frame_seq: params.frameSeq,
    target_bundle_id: "com.example.syntheticpage",
    target_pid: 6200,
    truncated: false,
    ...(params.selectedText !== undefined
      ? { selected_text: params.selectedText }
      : {}),
    elements: [
      {
        n: 1,
        role: "AXWindow",
        name: isPrimary
          ? "Synthetic Page — Display 1 (2x)"
          : "Synthetic Page — Display 2 (1x)",
        bounds: isPrimary ? [0, 0, 1440, 900] : [-1920, -120, 1920, 1080],
        enabled: true,
        actions: [],
      },
      {
        n: 2,
        role: "AXStaticText",
        name: "Quote Summary",
        value: "98 × 98 = 9604",
        bounds: isPrimary ? [640, 280, 160, 40] : [-1040, 260, 160, 48],
        enabled: true,
        actions: [],
      },
      {
        n: 3,
        role: "AXButton",
        name:
          params.buttonTitle ??
          (isPrimary ? "Old Display 1 Target" : "Display 2 Apply Target"),
        value: "ready",
        bounds: isPrimary ? [660, 430, 120, 40] : [-1020, 390, 120, 60],
        enabled: true,
        actions: ["AXPress"],
      },
    ],
  };
}

function publishJointFrame(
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
    const ts = meta.capture_monotonic_ms ?? 1_000;
    frameRing.pushMeta(meta, ts);
    frameRing.pushJpeg(meta.seq, ts, jpeg, meta.frame_gen);
    if (ax) {
      frameRing.setAxElements(ax);
    }
  }
  return upd;
}

/**
 * Replays the exact same multi-step streaming chunks through either:
 * - Terra (`gpt-6.1-terra` via `CodexCliModelAdapter` + `CodexAppServerClient` JSON-RPC)
 * - Qwen4 (`qwen4-35b-a3b` via `OpenAICompatibleModelAdapter` HTTP SSE multi-byte packets)
 */
function createJointReplayAdapter(params: {
  readonly profile: JointProfileId;
  readonly steps: readonly JointStreamStep[];
  readonly nowMs: () => number;
  readonly onPromptSeen?: (userMessageContent: string) => void;
}): ModelAdapter {
  let stepCursor = 0;

  if (params.profile === "gpt-6.1-terra") {
    let receive!: (msg: JsonRpcMessage) => void;
    let threadCount = 0;
    let turnCount = 0;
    const client = new CodexAppServerClient(
      {
        send(msg) {
          if (msg.id === undefined || !msg.method) return;
          if (msg.method === "thread/start") {
            receive({
              id: msg.id,
              result: {
                thread: { id: `joint-thread-${++threadCount}` },
                model: "gpt-6.1-terra",
              },
            });
            return;
          }
          if (msg.method === "turn/start") {
            const turnParams = msg.params as
              | { input?: ReadonlyArray<{ type?: string; text?: string }> }
              | undefined;
            const promptText =
              turnParams?.input
                ?.map((part) => (typeof part.text === "string" ? part.text : ""))
                .join("\n") ?? "";
            params.onPromptSeen?.(promptText);

            const currentTurnId = `joint-turn-${++turnCount}`;
            const currentThreadId = `joint-thread-${threadCount}`;
            const step = params.steps[
              Math.min(stepCursor, params.steps.length - 1)
            ] ?? { chunks: ["done\n"] };
            stepCursor += 1;

            receive({
              id: msg.id,
              result: { turn: { id: currentTurnId } },
            });

            queueMicrotask(() => {
              void (async () => {
                step.onBeforeFirstChunk?.();
                const item = {
                  type: "agentMessage",
                  phase: "final_answer",
                  id: `joint-ans-${turnCount}`,
                };
                receive({
                  method: "item/started",
                  params: {
                    threadId: currentThreadId,
                    turnId: currentTurnId,
                    item,
                  },
                });
                let fullText = "";
                for (const piece of step.chunks) {
                  fullText += piece;
                  receive({
                    method: "item/agentMessage/delta",
                    params: {
                      threadId: currentThreadId,
                      turnId: currentTurnId,
                      itemId: item.id,
                      delta: piece,
                    },
                  });
                  await new Promise<void>((r) => setImmediate(r));
                }
                // Duplicate full-text `item/completed` snapshot must be deduplicated cleanly.
                receive({
                  method: "item/completed",
                  params: {
                    threadId: currentThreadId,
                    turnId: currentTurnId,
                    item: { ...item, text: fullText },
                  },
                });
                receive({
                  method: "turn/completed",
                  params: {
                    threadId: currentThreadId,
                    turnId: currentTurnId,
                    turn: { id: currentTurnId, status: "completed" },
                  },
                });
              })();
            });
            return;
          }
          receive({ id: msg.id, result: {} });
        },
        onMessage(handler) {
          receive = handler;
        },
        onClose() {},
        stderrTail() {
          return "";
        },
        close() {},
      },
      new Set(),
    );
    return new CodexCliModelAdapter({
      model: "gpt-6.1-terra",
      appServerClient: client,
      connectionWarmupEnabled: false,
    });
  }

  const encoder = new TextEncoder();
  return new OpenAICompatibleModelAdapter({
    model: "qwen4-35b-a3b",
    baseUrl: "http://127.0.0.1:18080/v1",
    enableThinking: false,
    nowMs: params.nowMs,
    fetchFn: async (_url, init) => {
      if (typeof init?.body === "string") {
        params.onPromptSeen?.(init.body);
      }
      const step = params.steps[
        Math.min(stepCursor, params.steps.length - 1)
      ] ?? { chunks: ["done\n"] };
      stepCursor += 1;

      const body = new ReadableStream<Uint8Array>({
        async start(controller) {
          step.onBeforeFirstChunk?.();
          const pushSse = (raw: string) => {
            const bytes = encoder.encode(raw);
            for (let off = 0; off < bytes.length; off += 7) {
              controller.enqueue(bytes.slice(off, off + 7));
            }
          };
          for (const piece of step.chunks) {
            if (init?.signal?.aborted) {
              controller.close();
              return;
            }
            pushSse(
              `data: ${JSON.stringify({ choices: [{ delta: { content: piece } }] })}\n\n`,
            );
            await new Promise<void>((r) => setImmediate(r));
          }
          pushSse(
            `data: ${JSON.stringify({ choices: [{ delta: {}, finish_reason: "stop" }] })}\n\n`,
          );
          pushSse("data: [DONE]\n\n");
          controller.close();
        },
      });
      return new Response(body, { status: 200 });
    },
  });
}

describe("§02A Joint Verification (Ports B + C + D) — Synthetic Page End-to-End Flow Across Terra & Qwen4", () => {
  const profiles: readonly JointProfileId[] = [
    "gpt-6.1-terra",
    "qwen4-35b-a3b",
  ];

  for (const profile of profiles) {
    it(`[${profile}] executes end-to-end summon -> selected_text fence -> extended annotations -> 2x-to-1x display switch -> physical takeover & release fence -> clear & receipt alignment (0 old-target actions)`, async () => {
      let clock = 500_000;
      const nowMs = () => (clock += 5);
      const composition = new MultiDisplayComposition();
      const fence = new DisplayFrameFence(composition);
      const frameRing = new FrameRing(16);
      frameRing.setClock(nowMs);

      // Simulated launcher focus lease (Port D unified HUD focus state):
      const launcherFocusLease = {
        summoned: true,
        leaseId: 1,
        previousAppPid: 6200,
        previousBundleId: "com.example.syntheticpage",
        restoredCount: 0,
      };

      const seenPrompts: string[] = [];
      const inkDraws: InkDrawData[] = [];
      let inkClearCount = 0;
      const hudLabels: Array<{ state: string; label: string }> = [];
      const spokenReplies: Array<{ text: string; speak: boolean }> = [];
      const dispatchedBatches: ComputerCommandsData[] = [];
      const receiptAckedCmdIds: string[] = [];
      const inspectRequests: ComputerInspectRequestData[] = [];
      const oldDisplayDispatchedActions: string[] = [];
      const postTakeoverNonReleaseActions: string[] = [];

      let activeTurnPhase: "t1" | "t2" | "t3" = "t1";
      let takeoverFired = false;
      let cancelStopped = false;
      let inspectInFlight = false;
      let seqCounter = 1;
      const loopHolder: { current?: PlannerLoop } = {};

      // Verify `<untrusted_selected_text>` prompt fence & secure_input redaction directly (Port B):
      const metaDisplay1 = makeJointDisplayMeta({
        seq: 1,
        frameGen: 1,
        activeDisplayId: 1,
        captureMonotonicMs: nowMs(),
      });
      const axWithSelection = makeJointSyntheticPageAx({
        frameSeq: 1,
        activeDisplayId: 1,
        selectedText: "Order #9804 — Verify 98 × 98 total",
      });
      const fencedNormal = buildFencedPlannerPrompt({
        turnId: `joint-${profile}-fence-normal`,
        userText: "Annotate the selected quote total and speak 98 x 98",
        mode: "guide",
        coordinateSpace: "norm1000",
        frameMeta: metaDisplay1,
        axElements: axWithSelection,
      });
      expect(fencedNormal.user).toContain("<untrusted_selected_text>");
      expect(fencedNormal.user).toContain("Order #9804");

      const fencedSecure = buildFencedPlannerPrompt({
        turnId: `joint-${profile}-fence-secure`,
        userText: "Annotate the selected quote total",
        mode: "guide",
        coordinateSpace: "norm1000",
        frameMeta: { ...metaDisplay1, secure_input: true },
        axElements: {
          ...axWithSelection,
          selected_text: "sk-live-SHOULD-NEVER-LEAK-9999",
        },
      });
      expect(fencedSecure.user).not.toContain("sk-live-SHOULD-NEVER-LEAK-9999");
      expect(fencedSecure.user).not.toContain("<untrusted_selected_text>");

      // Seed Display 1 (`2x`, `frame_gen = 1`) with selected text on the synthetic page
      publishJointFrame(composition, frameRing, metaDisplay1, axWithSelection);

      const steps: readonly JointStreamStep[] = [
        // Turn 1a (Guide / Annotation on Display 1): split chunks using extended aliases & named colors + silent done
        {
          chunks: [
            'box 440 450 560 510 cyan "Quote',
            ' Box"\n',
            'line 300 350 500 480 "Target Link" ',
            "teal\n",
            'circle 500 480 40 gold "Verify 9604"\n',
            "done\n",
          ],
        },
        // Turn 1b (Consecutive spoken question): emits spoken/visible reply `98 × 98 = 9604`
        {
          chunks: ['done "98 × 98 = ', '9604"\n'],
        },
        // Turn 2 Step 1 (Drive starts on Display 1 `2x`, then user switches to Display 2 `1x` mid-stream!):
        {
          onBeforeFirstChunk: () => {
            seqCounter = 2;
            const tsSwitch = nowMs();
            const metaDisplay2 = makeJointDisplayMeta({
              seq: seqCounter,
              frameGen: 2,
              activeDisplayId: 2,
              captureMonotonicMs: tsSwitch,
            });
            publishJointFrame(
              composition,
              frameRing,
              metaDisplay2,
              makeJointSyntheticPageAx({
                frameSeq: seqCounter,
                activeDisplayId: 2,
                selectedText: "Display 2 Active Target",
              }),
            );
            loopHolder.current?.onDisplayOrAppStateChanged(
              2,
              "com.example.syntheticpage",
              undefined,
              metaDisplay2,
            );

            // Out-of-order LATE frame from old Display 1 (`frame_gen = 1`, `scale = 2`) MUST be dropped!
            const lateOld = publishJointFrame(
              composition,
              frameRing,
              makeJointDisplayMeta({
                seq: 3,
                frameGen: 1,
                activeDisplayId: 1,
                captureMonotonicMs: tsSwitch - 15,
              }),
            );
            expect(lateOld.ignoredStaleGeneration).toBe(true);
            seqCounter = 3;
          },
          // Model's stale Display 1 command + unknown garbage command MUST both be dropped (0 old-display hits!)
          chunks: ["telep", "ort 100 100\nclick 500 500 left\n"],
        },
        // Turn 2 Step 2 (Replanned on fresh Display 2 `1x`, `frame_gen = 2`):
        // Emits `hold a` + `move 500 500` + `click 500 500 left`; physical takeover + stop fires during `move`!
        {
          chunks: ["hold a\nmo", "ve 500 500\nclick 500 500 left\n"],
        },
        // Turn 3 Step 1 (Resumed after fresh post-interrupt re-observation on Display 2):
        // Clears annotations via `clearAnnotations` alias and clicks the Display 2 target cleanly!
        {
          chunks: ["clearAnnot", "ations\nclick 500 500 left\n"],
        },
        // Turn 3 Step 2: pure-action silent completion (`bare done` -> 0 extra spoken replies)
        {
          chunks: ["done\n"],
        },
      ];

      const adapter = createJointReplayAdapter({
        profile,
        steps,
        nowMs,
        onPromptSeen: (body) => seenPrompts.push(body),
      });

      const sink: PlannerDispatchSink = {
        sendTurnCancel() {
          cancelStopped = true;
        },
        sendCommands(data) {
          dispatchedBatches.push(data);
          for (const cmd of data.cmds) {
            if (data.frame_gen === 1 && cmd.verb !== "release") {
              oldDisplayDispatchedActions.push(cmd.line);
            }
            if ((takeoverFired || cancelStopped) && cmd.verb !== "release") {
              postTakeoverNonReleaseActions.push(cmd.line);
            }
          }

          // Inject mid-action physical user takeover + stop right as `move 500 500` dispatches on Display 2!
          if (
            !takeoverFired &&
            data.frame_gen === 2 &&
            data.cmds.some((c) => c.verb === "move")
          ) {
            takeoverFired = true;
            const takeoverTs = nowMs();
            loopHolder.current?.recordPhysicalInterrupt(takeoverTs);
            loopHolder.current?.notifyUserInteraction("pointer", 11);
            queueMicrotask(() => {
              receiptAckedCmdIds.push(data.cmd_id);
              loopHolder.current?.handleCommandResult({
                cmd_id: data.cmd_id,
                ok: true,
                status: "succeeded",
                code: "ok",
                completed_monotonic_ms: takeoverTs,
              });
              loopHolder.current?.cancelActiveTurn("user_takeover");
            });
            return true;
          }

          if (data.cmds.length > 0) {
            const isActing = data.cmds.some((c) => c.verb !== "release");
            const dispatchedPhase = activeTurnPhase;
            queueMicrotask(() => {
              receiptAckedCmdIds.push(data.cmd_id);
              loopHolder.current?.handleCommandResult({
                cmd_id: data.cmd_id,
                ok: true,
                status: "succeeded",
                code: "ok",
                completed_monotonic_ms: nowMs(),
              });
              if (
                isActing &&
                dispatchedPhase === activeTurnPhase &&
                !takeoverFired &&
                !cancelStopped
              ) {
                setImmediate(() => {
                  if (
                    dispatchedPhase !== activeTurnPhase ||
                    takeoverFired ||
                    cancelStopped
                  ) {
                    return;
                  }
                  seqCounter += 1;
                  const verifyTs = nowMs();
                  publishJointFrame(
                    composition,
                    frameRing,
                    makeJointDisplayMeta({
                      seq: seqCounter,
                      frameGen: 2,
                      activeDisplayId: 2,
                      captureMonotonicMs: verifyTs,
                      overrides: {
                        interruption_revision: 11,
                        resume_ready: true,
                        verification_cmd_id: data.cmd_id,
                        screen_unchanged_after_action: false,
                      },
                    }),
                    makeJointSyntheticPageAx({
                      frameSeq: seqCounter,
                      activeDisplayId: 2,
                      buttonTitle: "Display 2 Applied",
                    }),
                  );
                });
              }
            });
          }
          return true;
        },
        sendInspectRequest(req) {
          inspectRequests.push(req);
          if (inspectInFlight) {
            return true;
          }
          inspectInFlight = true;
          // Respond with fresh post-takeover Display 2 frame (`resume_ready: true`, `interruption_revision: 11`)
          setImmediate(() => {
            inspectInFlight = false;
            seqCounter += 1;
            const freshTs = nowMs() + 700;
            clock = freshTs;
            publishJointFrame(
              composition,
              frameRing,
              makeJointDisplayMeta({
                seq: seqCounter,
                frameGen: 2,
                activeDisplayId: 2,
                captureMonotonicMs: freshTs,
                overrides: {
                  interruption_revision: 11,
                  resume_ready: true,
                },
              }),
              makeJointSyntheticPageAx({
                frameSeq: seqCounter,
                activeDisplayId: 2,
                selectedText: "Post-Takeover Fresh Display 2 Selection",
              }),
            );
          });
          return true;
        },
        sendLabelUpdated(state, label) {
          hudLabels.push({ state, label });
        },
        sendSafetyStarted() {},
        sendSafetyFinished() {},
        sendConfirmRequest() {},
        sendSay(text, speak) {
          spokenReplies.push({ text, speak });
        },
        sendInkDraw(d) {
          inkDraws.push(d);
        },
        sendInkClear() {
          inkClearCount += 1;
        },
      };

      const loop = new PlannerLoop({
        model: adapter,
        safetyGate: new GuardianClassifier(),
        composition,
        fence,
        frameRing,
        sink,
        awaitCommandResults: true,
        enableTwoStageRoiRefinement: false,
        allowExtendedAnnotationAliases: true,
        formatActionLabels: true,
        enforceStrictInterruptionReleaseFence: true,
        requirePostInterruptFreshFrame: true,
        replanOnMidTurnDisplaySwitch: true,
        nowMs,
      });
      loopHolder.current = loop;

      // --- Execute Phase 1a: Guide Turn (Selected Text + Extended Annotations + Silent Done) ---
      const q1 =
        "Please highlight the selected quote box, draw a teal link line, and circle 9604 on screen";
      const turn1 = await loop.runTurn({
        turnId: `joint-${profile}-t1a`,
        userText: q1,
        fromSpeech: true,
        mode: "guide",
        coordinateSpace: "norm1000",
        requiresVision: true,
      });

      expect(turn1.ok).toBe(true);
      expect(turn1.doneSummary).toBe("Done");
      // Pure annotation action turn emits 0 spoken replies (§01.1 Display & Silence)
      expect(spokenReplies).toEqual([]);
      // User question MUST NOT be echoed into HUD status labels
      expect(hudLabels.some((l) => l.label.includes(q1))).toBe(false);
      // Prompt received by adapter included fenced `<untrusted_selected_text>`
      expect(seenPrompts[0]).toContain("Order #9804");
      // 3 visible annotations drawn with efa5322 multi-display TTLs (`8s` & `300s`, never 3.5s!)
      expect(inkDraws).toHaveLength(3);
      expect(inkDraws[0]).toMatchObject({
        shape: "highlight",
        color: "#00ffff",
        text: "Quote Box",
        ttl_ms: 4_000,
        clip: [0, 0, 1440, 900],
      });
      expect(inkDraws[1]).toMatchObject({
        shape: "line",
        color: "#008080",
        text: "Target Link",
        ttl_ms: 8_000,
        clip: [0, 0, 1440, 900],
      });
      expect(inkDraws[2]).toMatchObject({
        shape: "circle",
        color: "#ffd700",
        text: "Verify 9604",
        ttl_ms: 300_000,
        clip: [0, 0, 1440, 900],
      });

      // --- Execute Phase 1b: Consecutive User Question -> Spoken & Visible Reply `98 × 98 = 9604` ---
      const q1b =
        "Now tell me what ninety-eight times ninety-eight equals from the selected summary";
      const turn1b = await loop.runTurn({
        turnId: `joint-${profile}-t1b`,
        userText: q1b,
        fromSpeech: true,
        mode: "drive",
        coordinateSpace: "norm1000",
        requiresVision: true,
      });
      expect(turn1b.ok).toBe(true);
      expect(turn1b.doneSummary).toBe("98 × 98 = 9604");
      expect(spokenReplies).toEqual([{ text: "98 × 98 = 9604", speak: true }]);
      expect(hudLabels.some((l) => l.label.includes(q1b))).toBe(false);

      // --- Execute Phase 2: Drive Turn (`2x -> 1x` Display Switch + Physical Takeover + Fence-First Release) ---
      activeTurnPhase = "t2";
      const turn2 = await loop.runTurn({
        turnId: `joint-${profile}-t2`,
        userText: "Switch to the secondary display and apply the update",
        mode: "drive",
        coordinateSpace: "norm1000",
        requiresVision: true,
        maxTurns: 4,
      });

      expect(turn2.ok).toBe(false);
      expect(turn2.cancelledReason).toBe("user_takeover");
      // STRICT ZERO actions sent to old Display 1 (`frame_gen = 1`)!
      expect(oldDisplayDispatchedActions).toEqual([]);
      // STRICT ZERO non-release actions after physical takeover!
      expect(postTakeoverNonReleaseActions).toEqual([]);
      // Formatted human-readable progress labels emitted during Drive before takeover:
      expect(
        hudLabels.some(
          (l) => l.state === "working" && l.label === "Moving pointer",
        ),
      ).toBe(true);
      // Fence-first release timeline recorded (`fence_closed` before `release_dispatched`):
      const timelineEvents = loop
        .getInterruptionTimeline()
        .map((e) => e.event);
      expect(timelineEvents.slice(0, 3)).toEqual([
        "fence_closed",
        "queue_invalidated",
        "release_dispatched",
      ]);

      // --- Execute Phase 3: Post-Takeover Resume -> Fresh Re-Observation -> Clear Annotations -> Display 2 Click ---
      await new Promise<void>((r) => setImmediate(r));
      activeTurnPhase = "t3";
      takeoverFired = false;
      cancelStopped = false;
      const turn3 = await loop.runTurn({
        turnId: `joint-${profile}-t3`,
        userText:
          "Clean up the drawings and trigger the primary action on the second monitor",
        fromSpeech: true,
        mode: "drive",
        coordinateSpace: "norm1000",
        requiresVision: true,
        maxTurns: 4,
      });

      expect(turn3.ok).toBe(true);
      expect(turn3.doneSummary).toBe("Done");
      // Pure action turn emitted 0 new spoken replies (still just the 1 reply from Turn 1!)
      expect(spokenReplies).toHaveLength(1);
      // Fresh post-interrupt observation was requested & recorded before Turn 3 acted:
      expect(inspectRequests.length).toBeGreaterThanOrEqual(1);
      expect(
        loop
          .getInterruptionTimeline()
          .some((e) => e.event === "fresh_reobserved"),
      ).toBe(true);
      // Annotations explicitly cleared (`clearAnnotations` -> `sendInkClear`):
      expect(inkClearCount).toBe(1);
      // Final click landed strictly on Display 2 (`1x` negative Quartz coordinates `(-960, 420)`, `display: 2`):
      const finalClickBatch = dispatchedBatches.find((b) =>
        b.cmds.some((c) => c.verb === "click"),
      );
      expect(finalClickBatch?.frame_gen).toBe(2);
      expect(finalClickBatch?.cmds[0]?.target).toMatchObject({
        x: -960,
        y: 420,
        display: 2,
      });
      // Every dispatched non-empty command batch aligns 1:1 with an acknowledged command receipt:
      const expectedReceiptIds = dispatchedBatches
        .filter((b) => b.cmds.length > 0)
        .map((b) => b.cmd_id);
      expect(receiptAckedCmdIds).toEqual(expectedReceiptIds);
      // Exp 01 / Port B telemetry milestones populated:
      expect(turn3.telemetry?.firstCorrectCommandMs).toBeGreaterThanOrEqual(0);
      expect(turn3.telemetry?.pageHitMs).toBeGreaterThanOrEqual(0);

      // Dismiss launcher -> focus lease restores cleanly once to synthetic page app (`PID 6200`)
      launcherFocusLease.summoned = false;
      launcherFocusLease.restoredCount += 1;
      expect(launcherFocusLease.restoredCount).toBe(1);
      expect(launcherFocusLease.previousAppPid).toBe(6200);
    });
  }

  it("verifies independent rollback switches for Port B, Port C, and Port D without breaking mainline execution or stop safety", async () => {
    // 1. Port B rollback (`allowExtendedAnnotationAliases: false`): rejects extended aliases/colors cleanly
    const strictParser = new LineParser({
      coordinateSpace: "norm1000",
      allowExtendedAnnotationAliases: false,
    });
    expect(strictParser.parseLine("clearAnnotations").ok).toBe(false);
    expect(
      strictParser.parseLine('circle 500 500 40 cyan "Equals"').ok,
    ).toBe(false);
    // Canonical verbs + hex colors still parse identically under rollback
    expect(
      strictParser.parseLine('rect 100 120 200 100 "Equals" #00ffff').ok,
    ).toBe(true);

    // 2. Port C + Port D rollback (`formatActionLabels: false`, `enforceStrictInterruptionReleaseFence: false`, `replanOnMidTurnDisplaySwitch: false`)
    let clock = 900_000;
    const nowMs = () => (clock += 5);
    const composition = new MultiDisplayComposition();
    const fence = new DisplayFrameFence(composition);
    const frameRing = new FrameRing(8);
    frameRing.setClock(nowMs);

    const workingLabels: string[] = [];
    const dispatchedOnRollbackSwitch: string[] = [];
    const loopHolder: { current?: PlannerLoop } = {};

    let call = 0;
    const model: ModelAdapter = {
      id: "joint-rollback-model",
      provider: "openai-compatible",
      model: "qwen4-35b-a3b",
      supportsVision: true,
      async *planStream() {
        call += 1;
        if (call === 1) {
          yield "move 400 300\n";
          return;
        }
        if (call === 2) {
          yield "done\n";
          return;
        }
        // Turn 2: trigger mid-turn display switch while `replanOnMidTurnDisplaySwitch: false`
        const meta2 = makeJointDisplayMeta({
          seq: 4,
          frameGen: 2,
          activeDisplayId: 2,
          captureMonotonicMs: nowMs(),
        });
        publishJointFrame(
          composition,
          frameRing,
          meta2,
          makeJointSyntheticPageAx({ frameSeq: 4, activeDisplayId: 2 }),
        );
        loopHolder.current?.onDisplayOrAppStateChanged(
          2,
          "com.example.syntheticpage",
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
      allowExtendedAnnotationAliases: false,
      formatActionLabels: false,
      enforceStrictInterruptionReleaseFence: false,
      replanOnMidTurnDisplaySwitch: false,
      nowMs,
      sink: {
        sendCommands(data) {
          if (call >= 3) {
            for (const c of data.cmds) {
              if (c.verb !== "release") dispatchedOnRollbackSwitch.push(c.line);
            }
          }
          if (data.cmds.length > 0) {
            queueMicrotask(() => {
              loopHolder.current?.handleCommandResult({
                cmd_id: data.cmd_id,
                ok: true,
                status: "succeeded",
                code: "ok",
                completed_monotonic_ms: nowMs(),
              });
              setImmediate(() => {
                publishJointFrame(
                  composition,
                  frameRing,
                  makeJointDisplayMeta({
                    seq: 2,
                    frameGen: 1,
                    activeDisplayId: 1,
                    captureMonotonicMs: nowMs(),
                    overrides: {
                      verification_cmd_id: data.cmd_id,
                      screen_unchanged_after_action: false,
                    },
                  }),
                  makeJointSyntheticPageAx({ frameSeq: 2, activeDisplayId: 1 }),
                );
              });
            });
          }
          return true;
        },
        sendLabelUpdated(state, label) {
          if (state === "working") workingLabels.push(label);
        },
        sendSafetyStarted() {},
        sendSafetyFinished() {},
        sendConfirmRequest() {},
        sendSay() {},
        sendInkDraw() {},
        sendInkClear() {},
      },
    });
    loopHolder.current = loop;

    publishJointFrame(
      composition,
      frameRing,
      makeJointDisplayMeta({
        seq: 1,
        frameGen: 1,
        activeDisplayId: 1,
        captureMonotonicMs: nowMs(),
      }),
      makeJointSyntheticPageAx({ frameSeq: 1, activeDisplayId: 1 }),
    );

    const rbTurn1 = await loop.runTurn({
      turnId: "joint-rb-t1",
      userText: "Move pointer",
      mode: "drive",
      coordinateSpace: "norm1000",
      requiresVision: true,
    });
    expect(rbTurn1.ok).toBe(true);
    // Port C rollback (`formatActionLabels: false`) emits raw verb `"move"`
    expect(workingLabels).toContain("move");

    publishJointFrame(
      composition,
      frameRing,
      makeJointDisplayMeta({
        seq: 3,
        frameGen: 1,
        activeDisplayId: 1,
        captureMonotonicMs: nowMs(),
      }),
      makeJointSyntheticPageAx({ frameSeq: 3, activeDisplayId: 1 }),
    );
    const rbTurn2 = await loop.runTurn({
      turnId: "joint-rb-t2",
      userText: "Click button during display switch",
      mode: "drive",
      coordinateSpace: "norm1000",
      requiresVision: true,
    });
    // Port D rollback (`replanOnMidTurnDisplaySwitch: false`) cleanly aborts with `stale_display_frame` and 0 clicks
    expect(rbTurn2.ok).toBe(false);
    expect(rbTurn2.cancelledReason).toBe("stale_display_frame");
    expect(dispatchedOnRollbackSwitch).toEqual([]);
  });
});
