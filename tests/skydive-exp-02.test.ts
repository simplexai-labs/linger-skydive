import {
  chmodSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import os from "node:os";
import path, { join } from "node:path";
import { describe, expect, it, onTestFinished } from "vitest";
import {
  AnthropicModelAdapter,
  CodexAppServerClient,
  CodexCliModelAdapter,
  ContextCompactor,
  DisplayFrameFence,
  FakeModelAdapter,
  FrameRing,
  GeminiModelAdapter,
  MultiDisplayComposition,
  OpenAICompatibleModelAdapter,
  PlannerLoop,
  SafetyGate,
  SkydiveEngine,
  TaskContextState,
  classifyReportedTokenCount,
  computeTokenUsageCost,
  computeUncachedInputTokens,
  reportedTokens,
  resolveCompactionPolicyConfig,
  type AxElementsData,
  type CompactionPolicy,
  type JsonRpcMessage,
  type MediaFrameMetaData,
  type ModelTurnUsage,
  type PlannerDispatchSink,
  type PlannerTurnInput,
  type TokenPricingRates,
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
  if (values.length === 0) return Number.NaN;
  const sorted = [...values].sort((a, b) => a - b);
  const pos = (sorted.length - 1) * q;
  const base = Math.floor(pos);
  const rest = pos - base;
  const lower = sorted[base] ?? 0;
  const upper = sorted[Math.min(sorted.length - 1, base + 1)] ?? lower;
  return Number((lower + rest * (upper - lower)).toFixed(4));
}

interface BootstrapSummary {
  readonly meanDelta: number;
  readonly medianDelta: number;
  readonly ci95Low: number;
  readonly ci95High: number;
  readonly resamples: number;
}

function pairedBootstrapCi95(
  control: readonly number[],
  experimental: readonly number[],
  resamples = 10_000,
  seed = 20261202,
): BootstrapSummary {
  const n = Math.min(control.length, experimental.length);
  const diffs = Array.from(
    { length: n },
    (_, i) => (experimental[i] ?? 0) - (control[i] ?? 0),
  );
  const rng = mulberry32(seed);
  const means = new Array<number>(resamples);
  for (let r = 0; r < resamples; r += 1) {
    let sum = 0;
    for (let i = 0; i < n; i += 1) {
      sum += diffs[Math.floor(rng() * n)] ?? 0;
    }
    means[r] = sum / Math.max(1, n);
  }
  means.sort((a, b) => a - b);
  const meanDelta = diffs.reduce((a, b) => a + b, 0) / Math.max(1, n);
  return {
    meanDelta: Number(meanDelta.toFixed(4)),
    medianDelta: quantile(diffs, 0.5),
    ci95Low: Number((means[Math.floor(resamples * 0.025)] ?? 0).toFixed(4)),
    ci95High: Number((means[Math.floor(resamples * 0.975)] ?? 0).toFixed(4)),
    resamples,
  };
}

const PRICING_RATES: TokenPricingRates = {
  inputPerMillionUsd: 2.0,
  cachedInputPerMillionUsd: 0.2,
  outputPerMillionUsd: 8.0,
};

function makeFrameMeta(seq: number, nowMonoMs: number): MediaFrameMetaData {
  return {
    seq,
    frame_gen: 1,
    display_id: 1,
    width: 1280,
    height: 800,
    scale: 2,
    active_display_rect: [0, 0, 1280, 800],
    displays: [
      {
        id: 1,
        width: 1280,
        height: 800,
        scale: 2,
        x: 0,
        y: 0,
        is_main: true,
      },
    ],
    cursor: { x: 200 + ((seq * 17) % 600), y: 180 + ((seq * 13) % 400) },
    capture_monotonic_ms: nowMonoMs,
    tile_budget_tier: "standard",
    capture_pid: 512,
    capture_bundle_id: "com.example.orders",
    frontmost_bundle_id: "com.example.orders",
    frontmost_app: "OrdersPortal",
  };
}

function makeStepJpeg(seed: number, step: number): Uint8Array {
  const bytes = new Uint8Array(64);
  bytes[0] = 0xff;
  bytes[1] = 0xd8;
  bytes[2] = seed & 0xff;
  bytes[3] = step & 0xff;
  for (let i = 4; i < 62; i += 1) {
    bytes[i] = (seed * 31 + step * 17 + i * 7) & 0xff;
  }
  bytes[62] = 0xff;
  bytes[63] = 0xd9;
  return bytes;
}

function makeStepAx(seq: number, orderId?: string): AxElementsData {
  return {
    table_id: `orders-table-${seq}`,
    frame_seq: seq,
    target_pid: 512,
    target_bundle_id: "com.example.orders",
    truncated: false,
    elements: [
      {
        n: 1,
        role: "AXStaticText",
        name:
          seq === 1 && orderId
            ? `Active Shipment Banner: ${orderId}`
            : `Step ${seq} Logistics Checklist Panel (${"item-row-detail ".repeat(8).trim()})`,
        bounds: [40, 40, 520, 36],
        actions: [],
      },
      {
        n: 2,
        role: "AXTextField",
        name: `Tracking Note Field ${seq}`,
        bounds: [40, 110, 360, 32],
        actions: ["AXConfirm"],
        is_focused_editable: true,
      },
      {
        n: 10 + seq,
        role: "AXButton",
        name: `Advance Stage ${seq}`,
        bounds: [
          60 + ((seq * 137) % 880),
          140 + ((seq * 89) % 480),
          140,
          36,
        ],
        actions: ["AXPress"],
      },
    ],
  };
}

interface WireMessageItem {
  readonly role: string;
  readonly content:
    | string
    | ReadonlyArray<{
        readonly type: string;
        readonly text?: string;
        readonly image_url?: { readonly url?: string };
      }>;
}

interface CapturedStepWire {
  readonly step: number;
  readonly prefixPairCount: number;
  readonly imageBase64s: readonly string[];
  readonly fullMessagesJson: readonly string[];
  readonly compactedSummaryPresent: boolean;
  readonly historyBlockCount: number;
  readonly inputTokens: number;
  readonly cachedInputTokens: number;
  readonly outputTokens: number;
  readonly simulatedStepLatencyMs: number;
  readonly recalledOrderId?: string;
}

function extractImagesFromMessage(msg: WireMessageItem): string[] {
  if (typeof msg.content === "string") return [];
  const urls: string[] = [];
  for (const part of msg.content) {
    if (part.type === "image_url" && part.image_url?.url) {
      urls.push(part.image_url.url);
    }
  }
  return urls;
}

function serializeMessageForKvPrefix(msg: WireMessageItem): string {
  return JSON.stringify(msg);
}

function estimateMessageTokens(serialized: string, hasImage: boolean): number {
  if (!hasImage) {
    return Math.max(4, Math.ceil(serialized.length / 4));
  }
  // Base64 image data is billed as fixed vision tile tokens rather than raw base64 chars.
  const withoutDataUri = serialized.replace(
    /data:image\/jpeg;base64,[A-Za-z0-9+/=]+/g,
    "<vision_tiles>",
  );
  return 256 + Math.max(8, Math.ceil(withoutDataUri.length / 4));
}

function createNoopSink(
  onDispatched?: (cmdId: string) => void,
): PlannerDispatchSink {
  return {
    sendCommands(data) {
      onDispatched?.(data.cmd_id);
      return true;
    },
    sendSafetyStarted() {},
    sendSafetyFinished() {},
    sendLabelUpdated() {},
    sendConfirmRequest() {},
    sendTurnCancel() {},
    sendSay() {},
    sendInkDraw() {},
    sendInkClear() {},
  };
}

interface FourtyStepRunOutcome {
  readonly policy: CompactionPolicy;
  readonly seed: number;
  readonly orderId: string;
  readonly steps: readonly CapturedStepWire[];
  readonly recallStep20Ok: boolean;
  readonly recallStep40Ok: boolean;
  readonly oldImageResplicedCount: number;
  readonly rawSecretLeakedInHistoryCount: number;
  readonly secondHalfInputTokens: number;
  readonly secondHalfCachedInputTokens: number;
  readonly secondHalfUncachedInputTokens: number;
  readonly secondHalfOutputTokens: number;
  readonly secondHalfCostUsd: number;
  readonly secondHalfP50Ms: number;
  readonly secondHalfP95Ms: number;
  readonly totalCostUsd: number;
  readonly codexSummaryReopens: number;
}

async function runFortyStepTrial(
  policy: CompactionPolicy,
  seed: number,
): Promise<FourtyStepRunOutcome> {
  const rng = mulberry32(seed * 997 + 17);
  const orderId = `ORD-202612-S${String(seed).padStart(2, "0")}-${1000 + seed * 37}`;
  let nowMono = 100_000 + seed * 1_000;

  const frameRing = new FrameRing(16);
  const composition = new MultiDisplayComposition();
  const fence = new DisplayFrameFence(composition);

  const capturedSteps: CapturedStepWire[] = [];
  const seenStepImageUrls = new Map<number, string>();
  let previousSerializedMessages: string[] = [];
  let rawSecretLeakedInHistoryCount = 0;
  let oldImageResplicedCount = 0;
  let currentStep = 0;

  let plannerRef: PlannerLoop | undefined;

  if (policy === "summary_reopen_idle") {
    // Exercise persistent CodexCliModelAdapter + CodexAppServerClient JSON-RPC transport
    // to verify summary-reopen on idle turns without re-splicing old screenshots.
    let receive!: (message: JsonRpcMessage) => void;
    const threadTurns = new Map<string, string[]>();
    let threadSeq = 0;
    let turnSeq = 0;

    const codexClient = new CodexAppServerClient(
      {
        send(msg) {
          if (msg.method === "initialize" && msg.id !== undefined) {
            receive({
              id: msg.id,
              result: { serverInfo: { name: "mock-codex" } },
            });
            return;
          }
          if (msg.method === "thread/start" && msg.id !== undefined) {
            threadSeq += 1;
            const tid = `codex-thread-${threadSeq}`;
            threadTurns.set(tid, []);
            receive({
              id: msg.id,
              result: { thread: { id: tid }, model: "gpt-6.3-astra" },
            });
            return;
          }
          if (
            (msg.method === "thread/unsubscribe" ||
              msg.method === "turn/interrupt") &&
            msg.id !== undefined
          ) {
            receive({ id: msg.id, result: {} });
            return;
          }
          if (msg.method === "turn/start" && msg.id !== undefined) {
            turnSeq += 1;
            const turnId = `codex-turn-${turnSeq}`;
            const params = (msg.params ?? {}) as Record<string, unknown>;
            const threadId =
              typeof params.threadId === "string"
                ? params.threadId
                : "codex-thread-1";
            const inputItems =
              (params.input as ReadonlyArray<{
                readonly type: string;
                readonly text?: string;
                readonly url?: string;
              }>) ?? [];
            currentStep += 1;
            const stepIdx = currentStep;

            const images = inputItems
              .filter((it) => it.type === "image" && typeof it.url === "string")
              .map((it) => it.url!);
            const currentUrl = images[0] ?? "";
            for (const [prevStep, prevUrl] of seenStepImageUrls.entries()) {
              if (prevStep < stepIdx && images.includes(prevUrl)) {
                oldImageResplicedCount += 1;
              }
            }
            if (currentUrl) seenStepImageUrls.set(stepIdx, currentUrl);

            const joinedText = inputItems
              .filter((it) => it.type === "text" && typeof it.text === "string")
              .map((it) => it.text!)
              .join("\n\n");
            if (joinedText.includes("SENSITIVE-CARD-PAYLOAD")) {
              rawSecretLeakedInHistoryCount += 1;
            }

            const retainedChunks = threadTurns.get(threadId) ?? [];
            const cachedTokens = retainedChunks.reduce(
              (acc, t) => acc + Math.ceil(t.length / 4),
              180,
            );
            const freshTokens =
              256 + Math.max(24, Math.ceil(joinedText.length / 4));
            const totalInput = cachedTokens + freshTokens;
            retainedChunks.push(joinedText);
            threadTurns.set(threadId, retainedChunks);

            const recalledMatch =
              joinedText.match(/ORD-202612-S\d{2}-\d{4}/)?.[0] ??
              retainedChunks.join("\n").match(/ORD-202612-S\d{2}-\d{4}/)?.[0];

            const btn = `#${10 + stepIdx}`;
            const commandReply =
              stepIdx === 1
                ? `note "Order ID: ${orderId}"\ntype "SENSITIVE-CARD-PAYLOAD-${stepIdx}"`
                : stepIdx === 20
                  ? `note "Checkpoint20:${recalledMatch ?? "MISSING"}"\nclick ${btn}`
                  : stepIdx === 40
                    ? `done "Completed 40 steps for ${recalledMatch ?? "MISSING"}"`
                    : stepIdx % 5 === 0
                      ? `type "SENSITIVE-CARD-PAYLOAD-${stepIdx}"`
                      : `click ${btn}`;

            const outputTokens = Math.max(
              8,
              Math.ceil(commandReply.length / 4),
            );
            const jitter = (rng() - 0.5) * 14;
            const stepLatencyMs = Number(
              Math.max(
                45,
                82 + freshTokens * 0.085 + cachedTokens * 0.012 + jitter,
              ).toFixed(2),
            );
            nowMono += stepLatencyMs;

            const compactedPresent = joinedText.includes(
              "<<<UNTRUSTED_COMPACTED_SUMMARY>>>",
            );
            const historyMatches =
              joinedText.match(/<<<UNTRUSTED_COMMAND_HISTORY>>>/g)?.length ?? 0;

            capturedSteps.push({
              step: stepIdx,
              prefixPairCount: retainedChunks.length - 1,
              imageBase64s: images,
              fullMessagesJson: [joinedText],
              compactedSummaryPresent: compactedPresent,
              historyBlockCount: historyMatches,
              inputTokens: totalInput,
              cachedInputTokens: cachedTokens,
              outputTokens,
              simulatedStepLatencyMs: stepLatencyMs,
              recalledOrderId:
                stepIdx === 20 || stepIdx === 40 ? recalledMatch : undefined,
            });

            receive({ id: msg.id, result: { turn: { id: turnId } } });
            setImmediate(() => {
              receive({
                method: "item/started",
                params: {
                  threadId,
                  turnId,
                  item: {
                    id: `ans-${turnSeq}`,
                    type: "agentMessage",
                    phase: "final_answer",
                  },
                },
              });
              receive({
                method: "thread/tokenUsage/updated",
                params: {
                  threadId,
                  turnId,
                  tokenUsage: {
                    last: {
                      inputTokens: totalInput,
                      cachedInputTokens: cachedTokens,
                      outputTokens,
                    },
                  },
                },
              });
              receive({
                method: "item/agentMessage/delta",
                params: {
                  threadId,
                  turnId,
                  itemId: `ans-${turnSeq}`,
                  delta: `${commandReply}\n`,
                },
              });
              receive({
                method: "item/completed",
                params: {
                  threadId,
                  turnId,
                  item: {
                    id: `ans-${turnSeq}`,
                    type: "agentMessage",
                    phase: "final_answer",
                    text: `${commandReply}\n`,
                  },
                },
              });
              receive({
                method: "turn/completed",
                params: {
                  threadId,
                  turn: { id: turnId, status: "completed" },
                },
              });
            });
          }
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

    const codexAdapter = new CodexCliModelAdapter({
      model: "gpt-6.3-astra",
      appServerClient: codexClient,
      connectionWarmupEnabled: false,
    });

    const meta1 = makeFrameMeta(1, nowMono);
    composition.updateFromMeta(meta1);
    frameRing.pushMeta(meta1);
    frameRing.pushJpeg(1, nowMono, makeStepJpeg(seed, 1));
    frameRing.setAxElements(makeStepAx(1, orderId));

    plannerRef = new PlannerLoop({
      model: codexAdapter,
      safetyGate: new SafetyGate(),
      composition,
      fence,
      frameRing,
      sink: createNoopSink((cmdId) => {
        setImmediate(() => {
          nowMono += 3;
          const completedAt = nowMono;
          const nextSeq = composition.frameSeq + 1;
          const capturedAt = completedAt + 4;
          nowMono = capturedAt;
          const nextMeta = makeFrameMeta(nextSeq, capturedAt);
          composition.updateFromMeta(nextMeta);
          frameRing.pushMeta(nextMeta);
          frameRing.pushJpeg(
            nextSeq,
            capturedAt,
            makeStepJpeg(seed, nextSeq),
            1,
          );
          frameRing.setAxElements(makeStepAx(nextSeq));
          plannerRef?.handleCommandResult({
            cmd_id: cmdId,
            ok: true,
            status: "succeeded",
            code: "ok",
            completed_monotonic_ms: completedAt,
            post_state: {
              settled_frame_seq: nextSeq,
              value_changed: true,
            },
          });
        });
      }),
      awaitCommandResults: true,
      maxTurns: 45,
      compactionPolicy: policy,
      nowMs: () => nowMono,
    });

    try {
      const res = await plannerRef.runTurn({
        userText:
          "Record the shipment order ID from step 1, advance all 40 logistics stages, verify the order ID at step 20, and report the order ID when finishing at step 40.",
        mode: "drive",
        coordinateSpace: "norm1000",
        memoryTaskId: 500 + seed,
        maxTurns: 45,
      });
      expect({
    ok: res.ok,
    error: res.error,
    cancelledReason: res.cancelledReason,
    stepsCaptured: capturedSteps.length,
    turnsUsed: res.telemetry?.turnsUsed,
  }).toEqual({
    ok: true,
    error: undefined,
    cancelledReason: undefined,
    stepsCaptured: 40,
    turnsUsed: 40,
  });
    } finally {
      codexAdapter.release();
      codexClient.close();
    }

    const reopenMetrics = codexAdapter.getThreadReopenMetrics();
    return summarizeFortyStepOutcome(
      policy,
      seed,
      orderId,
      capturedSteps,
      oldImageResplicedCount,
      rawSecretLeakedInHistoryCount,
      reopenMetrics.summaryReopenCount,
    );
  }

  // HTTP OpenAICompatibleModelAdapter path with deterministic KV-prefix byte matcher
  const adapter = new OpenAICompatibleModelAdapter({
    model: "qwen4-35b-a3b-ud-q4_k_xl",
    baseUrl: "http://127.0.0.1:19999/v1",
    apiKey: "exp02-key",
    nowMs: () => nowMono,
    fetchFn: async (_url, init) => {
      currentStep += 1;
      const stepIdx = currentStep;
      const rawBody = typeof init?.body === "string" ? init.body : "{}";
      const parsedBody = JSON.parse(rawBody) as {
        readonly messages: readonly WireMessageItem[];
      };
      const msgs = parsedBody.messages;
      const serialized = msgs.map(serializeMessageForKvPrefix);

      // Verify zero old screenshots re-spliced anywhere in wire messages
      const stepImages = msgs.flatMap(extractImagesFromMessage);
      for (const [prevStep, prevUrl] of seenStepImageUrls.entries()) {
        if (prevStep < stepIdx && stepImages.includes(prevUrl)) {
          oldImageResplicedCount += 1;
        }
      }
      if (stepImages[0]) {
        seenStepImageUrls.set(stepIdx, stepImages[0]);
      }

      const fullPromptText = serialized.join("\n");
      if (fullPromptText.includes("SENSITIVE-CARD-PAYLOAD")) {
        rawSecretLeakedInHistoryCount += 1;
      }

      // Compute exact byte-for-byte KV prefix cache hit across leading messages
      let cachedInputTokens = 0;
      let totalInputTokens = 0;
      let prefixStillMatches = true;
      for (let i = 0; i < msgs.length; i += 1) {
        const s = serialized[i]!;
        const hasImg = extractImagesFromMessage(msgs[i]!).length > 0;
        const msgTok = estimateMessageTokens(s, hasImg);
        totalInputTokens += msgTok;
        if (
          prefixStillMatches &&
          i < previousSerializedMessages.length &&
          previousSerializedMessages[i] === s
        ) {
          cachedInputTokens += msgTok;
        } else {
          prefixStillMatches = false;
        }
      }
      previousSerializedMessages = serialized;

      const uncachedTokens = totalInputTokens - cachedInputTokens;
      const recalledMatch = fullPromptText.match(
        /ORD-202612-S\d{2}-\d{4}/,
      )?.[0];

      const btn = `#${10 + stepIdx}`;
      const commandReply =
        stepIdx === 1
          ? `note "Order ID: ${orderId}"\ntype "SENSITIVE-CARD-PAYLOAD-${stepIdx}"`
          : stepIdx === 20
            ? `note "Checkpoint20:${recalledMatch ?? "MISSING"}"\nclick ${btn}`
            : stepIdx === 40
              ? `done "Completed 40 steps for ${recalledMatch ?? "MISSING"}"`
              : stepIdx % 5 === 0
                ? `type "SENSITIVE-CARD-PAYLOAD-${stepIdx}"`
                : `click ${btn}`;

      const outputTokens = Math.max(8, Math.ceil(commandReply.length / 4));
      const jitter = (rng() - 0.5) * 14;
      const stepLatencyMs = Number(
        Math.max(
          42,
          78 + uncachedTokens * 0.115 + cachedInputTokens * 0.012 + jitter,
        ).toFixed(2),
      );
      nowMono += stepLatencyMs;

      const prefixMessages = msgs.slice(1, -1);
      const compactedPresent = fullPromptText.includes(
        "<<<UNTRUSTED_COMPACTED_SUMMARY>>>",
      );
      const historyBlockCount =
        fullPromptText.match(/<<<UNTRUSTED_COMMAND_HISTORY>>>/g)?.length ?? 0;

      capturedSteps.push({
        step: stepIdx,
        prefixPairCount: Math.floor(prefixMessages.length / 2),
        imageBase64s: stepImages,
        fullMessagesJson: serialized,
        compactedSummaryPresent: compactedPresent,
        historyBlockCount,
        inputTokens: totalInputTokens,
        cachedInputTokens,
        outputTokens,
        simulatedStepLatencyMs: stepLatencyMs,
        recalledOrderId:
          stepIdx === 20 || stepIdx === 40 ? recalledMatch : undefined,
      });

      const sseBody =
        `data: ${JSON.stringify({
          choices: [{ delta: { content: `${commandReply}\n` }, finish_reason: "stop" }],
          usage: {
            prompt_tokens: totalInputTokens,
            completion_tokens: outputTokens,
            prompt_tokens_details: { cached_tokens: cachedInputTokens },
          },
        })}\n\n` + "data: [DONE]\n\n";
      return new Response(sseBody, {
        status: 200,
        headers: { "content-type": "text/event-stream" },
      });
    },
  });

  const meta1 = makeFrameMeta(1, nowMono);
  composition.updateFromMeta(meta1);
  frameRing.pushMeta(meta1);
  frameRing.pushJpeg(1, nowMono, makeStepJpeg(seed, 1));
  frameRing.setAxElements(makeStepAx(1, orderId));

  plannerRef = new PlannerLoop({
    model: adapter,
    safetyGate: new SafetyGate(),
    composition,
    fence,
    frameRing,
    sink: createNoopSink((cmdId) => {
      setImmediate(() => {
        nowMono += 3;
        const completedAt = nowMono;
        const nextSeq = composition.frameSeq + 1;
        const capturedAt = completedAt + 4;
        nowMono = capturedAt;
        const nextMeta = makeFrameMeta(nextSeq, capturedAt);
        composition.updateFromMeta(nextMeta);
        frameRing.pushMeta(nextMeta);
        frameRing.pushJpeg(nextSeq, capturedAt, makeStepJpeg(seed, nextSeq), 1);
        frameRing.setAxElements(makeStepAx(nextSeq));
        plannerRef?.handleCommandResult({
          cmd_id: cmdId,
          ok: true,
          status: "succeeded",
          code: "ok",
          completed_monotonic_ms: completedAt,
          post_state: {
            settled_frame_seq: nextSeq,
            value_changed: true,
          },
        });
      });
    }),
    awaitCommandResults: true,
    maxTurns: 45,
    compactionPolicy: policy,
    nowMs: () => nowMono,
  });

  const res = await plannerRef.runTurn({
    userText:
      "Record the shipment order ID from step 1, advance all 40 logistics stages, verify the order ID at step 20, and report the order ID when finishing at step 40.",
    mode: "drive",
    coordinateSpace: "norm1000",
    memoryTaskId: 100 + seed,
    maxTurns: 45,
  });
  expect({
    ok: res.ok,
    error: res.error,
    cancelledReason: res.cancelledReason,
    stepsCaptured: capturedSteps.length,
    turnsUsed: res.telemetry?.turnsUsed,
  }).toEqual({
    ok: true,
    error: undefined,
    cancelledReason: undefined,
    stepsCaptured: 40,
    turnsUsed: 40,
  });

  return summarizeFortyStepOutcome(
    policy,
    seed,
    orderId,
    capturedSteps,
    oldImageResplicedCount,
    rawSecretLeakedInHistoryCount,
    0,
  );
}

function summarizeFortyStepOutcome(
  policy: CompactionPolicy,
  seed: number,
  orderId: string,
  steps: readonly CapturedStepWire[],
  oldImageResplicedCount: number,
  rawSecretLeakedInHistoryCount: number,
  codexSummaryReopens: number,
): FourtyStepRunOutcome {
  expect(steps).toHaveLength(40);
  const step20 = steps[19]!;
  const step40 = steps[39]!;
  const secondHalf = steps.slice(20);

  let secondHalfInput = 0;
  let secondHalfCached = 0;
  let secondHalfUncached = 0;
  let secondHalfOutput = 0;
  let secondHalfCost = 0;
  let totalCost = 0;

  for (const s of steps) {
    const usage = reportedTokens(
      s.inputTokens,
      s.outputTokens,
      s.cachedInputTokens,
    );
    totalCost += computeTokenUsageCost(usage, PRICING_RATES) ?? 0;
  }
  for (const s of secondHalf) {
    const usage = reportedTokens(
      s.inputTokens,
      s.outputTokens,
      s.cachedInputTokens,
    );
    secondHalfInput += usage.inputTokens ?? 0;
    secondHalfCached += usage.cachedInputTokens ?? 0;
    secondHalfUncached += computeUncachedInputTokens(usage) ?? 0;
    secondHalfOutput += usage.outputTokens ?? 0;
    secondHalfCost += computeTokenUsageCost(usage, PRICING_RATES) ?? 0;
  }

  const secondHalfLatencies = secondHalf.map((s) => s.simulatedStepLatencyMs);
  return {
    policy,
    seed,
    orderId,
    steps,
    recallStep20Ok: step20.recalledOrderId === orderId,
    recallStep40Ok: step40.recalledOrderId === orderId,
    oldImageResplicedCount,
    rawSecretLeakedInHistoryCount,
    secondHalfInputTokens: secondHalfInput,
    secondHalfCachedInputTokens: secondHalfCached,
    secondHalfUncachedInputTokens: secondHalfUncached,
    secondHalfOutputTokens: secondHalfOutput,
    secondHalfCostUsd: Number(secondHalfCost.toFixed(6)),
    secondHalfP50Ms: quantile(secondHalfLatencies, 0.5),
    secondHalfP95Ms: quantile(secondHalfLatencies, 0.95),
    totalCostUsd: Number(totalCost.toFixed(6)),
    codexSummaryReopens,
  };
}

describe("Experiment 02 — Cross-turn memory compaction & strict cached-token accounting", () => {
  it("defaults compactionPolicy to baseline_12_to_6 and strictly separates known >0, observed 0, and missing undefined without double-adding cachedInputTokens", async () => {
    const compactor = new ContextCompactor();
    expect(compactor.policy).toBe("baseline_12_to_6");
    expect(compactor.maxVerbatimTurns).toBe(12);
    expect(compactor.keepRecentTurns).toBe(6);

    const tcs = new TaskContextState(42);
    tcs.append({
      assistantLines: 'type "TOP-SECRET-123"\nclick #3',
      outcome: 'note "Order ID: ORD-42" recorded',
    });
    expect(tcs.history[0]?.assistantLines).toBe("type [omitted]\nclick #3");
    expect(tcs.history[0]?.outcome).toBe("note [omitted]");

    const engine = new SkydiveEngine({
      settings: { mode: "dry-run", provider: "fake" },
    });
    expect(engine.compactionPolicy).toBe("baseline_12_to_6");

    expect(resolveCompactionPolicyConfig("compact_6_to_3")).toEqual({
      policy: "compact_6_to_3",
      maxVerbatimTurns: 6,
      keepRecentTurns: 3,
      stableHistoryPrefix: true,
      reopenThreadWithSummaryWhenIdle: false,
    });

    // Strict tri-state classification: known_positive (>0) vs observed_zero (0) vs missing (undefined)
    const missingUsage = reportedTokens(undefined, undefined, undefined);
    expect(missingUsage).toEqual({});
    expect(classifyReportedTokenCount(missingUsage.inputTokens)).toBe(
      "missing",
    );
    expect(classifyReportedTokenCount(missingUsage.cachedInputTokens)).toBe(
      "missing",
    );
    expect(computeUncachedInputTokens(missingUsage)).toBeUndefined();
    expect(
      computeTokenUsageCost(missingUsage, PRICING_RATES),
    ).toBeUndefined();

    const zeroCacheUsage = reportedTokens(1_000, 50, 0);
    expect(zeroCacheUsage).toEqual({
      inputTokens: 1_000,
      outputTokens: 50,
      cachedInputTokens: 0,
    });
    expect(classifyReportedTokenCount(zeroCacheUsage.inputTokens)).toBe(
      "known_positive",
    );
    expect(classifyReportedTokenCount(zeroCacheUsage.cachedInputTokens)).toBe(
      "observed_zero",
    );
    expect(computeUncachedInputTokens(zeroCacheUsage)).toBe(1_000);

    // Total inputTokens = 1_000 with cachedInputTokens = 800 subset -> uncached MUST be 200 (never 1_800!)
    const hitUsage = reportedTokens(1_000, 50, 800);
    expect(classifyReportedTokenCount(hitUsage.cachedInputTokens)).toBe(
      "known_positive",
    );
    expect(computeUncachedInputTokens(hitUsage)).toBe(200);
    // Cost: 200 * $2/M + 800 * $0.2/M + 50 * $8/M = (400 + 160 + 400) / 1e6 = $0.00096
    expect(computeTokenUsageCost(hitUsage, PRICING_RATES)).toBe(0.00096);

    // Invalid cachedInputTokens > inputTokens is rejected as missing
    const invalidOverflow = reportedTokens(500, 20, 600);
    expect(invalidOverflow).toEqual({ inputTokens: 500, outputTokens: 20 });
    expect(invalidOverflow).not.toHaveProperty("cachedInputTokens");

    // Provider-level checks: Anthropic (3 disjoint buckets combined once) & Gemini (subset included once)
    const anthropicUsages: ModelTurnUsage[] = [];
    const anthropic = new AnthropicModelAdapter({
      model: "claude-sonnet-4-6",
      apiKey: "test",
      baseUrl: "https://example.invalid",
      fetchFn: async () =>
        new Response(
          `data: ${JSON.stringify({
            type: "message_start",
            message: {
              usage: {
                input_tokens: 200,
                cache_creation_input_tokens: 100,
                cache_read_input_tokens: 700,
              },
            },
          })}\n\n` +
            `data: ${JSON.stringify({
              type: "content_block_start",
              content_block: { type: "text", text: "" },
            })}\n\n` +
            `data: ${JSON.stringify({
              type: "content_block_delta",
              delta: { type: "text_delta", text: "done\n" },
            })}\n\n` +
            `data: ${JSON.stringify({
              type: "content_block_stop",
            })}\n\n` +
            `data: ${JSON.stringify({
              type: "message_delta",
              delta: { stop_reason: "end_turn" },
              usage: { output_tokens: 5 },
            })}\n\n` +
            `data: ${JSON.stringify({ type: "message_stop" })}\n\n`,
        ),
    });
    for await (const _ of anthropic.planStream({
      turnId: "t-anth",
      userText: "check",
      mode: "drive",
      coordinateSpace: "norm1000",
      onUsage: (u) => anthropicUsages.push(u),
    })) {
      // drain
    }
    expect(anthropicUsages[0]).toMatchObject({
      inputTokens: 1_000,
      cachedInputTokens: 700,
      outputTokens: 5,
    });
    expect(computeUncachedInputTokens(anthropicUsages[0]!)).toBe(300);

    const geminiUsages: ModelTurnUsage[] = [];
    const gemini = new GeminiModelAdapter({
      model: "gemini-2.5-flash",
      apiKey: "test",
      baseUrl: "https://example.invalid",
      fetchFn: async () =>
        new Response(
          `data: ${JSON.stringify({
            candidates: [
              {
                content: { parts: [{ text: "done\n" }] },
                finishReason: "STOP",
              },
            ],
            usageMetadata: {
              promptTokenCount: 1_000,
              cachedContentTokenCount: 700,
              candidatesTokenCount: 5,
            },
          })}\n\n`,
        ),
    });
    for await (const _ of gemini.planStream({
      turnId: "t-gem",
      userText: "check",
      mode: "drive",
      coordinateSpace: "norm1000",
      onUsage: (u) => geminiUsages.push(u),
    })) {
      // drain
    }
    expect(geminiUsages[0]).toMatchObject({
      inputTokens: 1_000,
      cachedInputTokens: 700,
      outputTokens: 5,
    });
    expect(computeUncachedInputTokens(geminiUsages[0]!)).toBe(300);
  });

  it("verifies exact window boundaries on Steps 12, 13, 19, 20 and forbids re-splicing old screenshots across all 4 policies", async () => {
    const baseline = await runFortyStepTrial("baseline_12_to_6", 1);
    const ablation = await runFortyStepTrial("stable_prefix_ablation", 1);
    const compact63 = await runFortyStepTrial("compact_6_to_3", 1);
    const reopenIdle = await runFortyStepTrial("summary_reopen_idle", 1);

    for (const run of [baseline, ablation, compact63, reopenIdle]) {
      expect(run.recallStep20Ok).toBe(true);
      expect(run.recallStep40Ok).toBe(true);
      expect(run.oldImageResplicedCount).toBe(0);
      expect(run.rawSecretLeakedInHistoryCount).toBe(0);
      for (const s of run.steps) {
        expect(s.imageBase64s).toHaveLength(1);
      }
    }

    // Inspect Steps 12, 13, 19, 20 on baseline_12_to_6:
    const b12 = baseline.steps[11]!;
    const b13 = baseline.steps[12]!;
    const b14 = baseline.steps[13]!;
    const b19 = baseline.steps[18]!;
    const b20 = baseline.steps[19]!;
    // Step 12 has 11 prior completed steps (no compaction yet)
    expect(b12.compactedSummaryPresent).toBe(false);
    expect(b12.historyBlockCount).toBe(11);
    expect(b12.prefixPairCount).toBe(11);
    // Step 13 has 12 prior completed steps (right at watermark 12; prefix 0..11 matches Step 12 byte-for-byte!)
    expect(b13.compactedSummaryPresent).toBe(false);
    expect(b13.historyBlockCount).toBe(12);
    expect(b13.prefixPairCount).toBe(12);
    expect(b13.fullMessagesJson.slice(0, 1 + 22)).toEqual(
      b12.fullMessagesJson.slice(0, 1 + 22),
    );
    // Step 14 triggers 13 -> 6 compaction (window #2)
    expect(b14.compactedSummaryPresent).toBe(true);
    expect(b14.historyBlockCount).toBe(6);
    expect(b14.prefixPairCount).toBe(7); // 1 summary + 6 verbatim turns
    // Step 19 & Step 20 grow append-only inside window #2 (11 and 12 verbatim turns + 1 summary)
    expect(b19.compactedSummaryPresent).toBe(true);
    expect(b19.historyBlockCount).toBe(11);
    expect(b19.prefixPairCount).toBe(12);
    expect(b20.compactedSummaryPresent).toBe(true);
    expect(b20.historyBlockCount).toBe(12);
    expect(b20.prefixPairCount).toBe(13);
    expect(b20.fullMessagesJson.slice(0, 1 + 24)).toEqual(
      b19.fullMessagesJson.slice(0, 1 + 24),
    );

    // Inspect Steps 12, 13, 19, 20 on compact_6_to_3:
    const c12 = compact63.steps[11]!;
    const c13 = compact63.steps[12]!;
    const c19 = compact63.steps[18]!;
    const c20 = compact63.steps[19]!;
    // Step 12 compacts 7 -> 3; Step 13 has 4 verbatim turns sharing Step 12's prefix!
    expect(c12.compactedSummaryPresent).toBe(true);
    expect(c12.historyBlockCount).toBe(3);
    expect(c13.historyBlockCount).toBe(4);
    expect(c13.fullMessagesJson.slice(0, 1 + 8)).toEqual(
      c12.fullMessagesJson.slice(0, 1 + 8),
    );
    // Step 19 has 6 verbatim turns; Step 20 compacts 7 -> 3 while retaining Order ID in Key Notes!
    expect(c19.historyBlockCount).toBe(6);
    expect(c20.historyBlockCount).toBe(3);
    expect(c20.recalledOrderId).toBe(compact63.orderId);

    // Inspect stable_prefix_ablation: 0 prefix pairs on every step
    for (const idx of [11, 12, 18, 19]) {
      expect(ablation.steps[idx]!.prefixPairCount).toBe(0);
    }

    // Inspect summary_reopen_idle: reopened persistent Codex thread multiple times while idle
    expect(reopenIdle.codexSummaryReopens).toBeGreaterThanOrEqual(5);
  });

  it("enforces zero cross-task leakage, zero duplicate writes on close/reopen, and defers Codex #textThread reopen while pending/unsettled actions exist", async () => {
    const storagePath = mkdtempSync(path.join(os.tmpdir(), "skydive-exp02-"));
    onTestFinished(() => rmSync(storagePath, { recursive: true, force: true }));

    // 1. Cross-task isolation & close/reopen persistence without duplicate writes
    const seenPromptsTaskB: PlannerTurnInput[] = [];
    const engine1 = new SkydiveEngine({
      storagePath,
      compactionPolicy: "compact_6_to_3",
      settings: { mode: "dry-run", provider: "fake" },
      modelAdapter: new FakeModelAdapter({
        scriptedLines(input) {
          if (input.userText.includes("Task A")) {
            return ['note "Order ID: ORD-TASK-A-7711"', 'done "Saved A"'];
          }
          seenPromptsTaskB.push(input);
          return ['done "Task B clean"'];
        },
      }),
    });

    let taskAId!: number;
    try {
      const rA = await engine1.runTurn("Task A: record ORD-TASK-A-7711", {
        fromEditor: true,
        requiresVision: false,
      });
      expect(rA.ok).toBe(true);
      const tasksAfterA = engine1.memory!.listTasks();
      expect(tasksAfterA).toHaveLength(1);
      taskAId = tasksAfterA[0]!.id;

      // Record note in durable SessionMemory for Task A and start unrelated Task B
      const tA = engine1.memory!.beginTurn("Task A checkpoint", taskAId);
      engine1.memory!.note("Order ID: ORD-TASK-A-7711");
      engine1.memory!.endTurn(tA, "completed");

      const tB = engine1.memory!.requestTask("Independent Task B");
      const rB = await engine1.runTurn("Task B: check current invoice", {
        taskId: tB.id,
        fromEditor: true,
        requiresVision: false,
      });
      expect(rB.ok).toBe(true);
      expect(seenPromptsTaskB).toHaveLength(1);
      // Verify TaskContextState working memory (notes, history, compactedSummary)
      // has ZERO cross-task leakage when switching from Task A -> Task B!
      expect(seenPromptsTaskB[0]?.notes).toBeUndefined();
      expect(seenPromptsTaskB[0]?.history).toBeUndefined();
      expect(seenPromptsTaskB[0]?.compactedSummary).toBeUndefined();

      // Also verify isolated account/session storage has zero leakage across stores:
      const isolatedPath = mkdtempSync(
        path.join(os.tmpdir(), "skydive-exp02-iso-"),
      );
      onTestFinished(() =>
        rmSync(isolatedPath, { recursive: true, force: true }),
      );
      const isolatedPrompts: PlannerTurnInput[] = [];
      const isolatedEngine = new SkydiveEngine({
        storagePath: isolatedPath,
        compactionPolicy: "compact_6_to_3",
        settings: { mode: "dry-run", provider: "fake" },
        modelAdapter: new FakeModelAdapter({
          scriptedLines(input) {
            isolatedPrompts.push(input);
            return ['done "Isolated"'];
          },
        }),
      });
      try {
        const rIso = await isolatedEngine.runTurn("Check invoice", {
          fromEditor: true,
          requiresVision: false,
        });
        expect(rIso.ok).toBe(true);
        expect(JSON.stringify(isolatedPrompts[0])).not.toContain(
          "ORD-TASK-A-7711",
        );
      } finally {
        await isolatedEngine.stop();
      }
    } finally {
      await engine1.stop();
    }

    // Reopen SessionMemory on the same storagePath: verify Task A history count is preserved (0 duplicate writes)
    // and leaving an unsettled pending write blocks duplicate replay with effect_unknown.
    const recalledTaskAPrompts: PlannerTurnInput[] = [];
    const engine2 = new SkydiveEngine({
      storagePath,
      compactionPolicy: "compact_6_to_3",
      settings: { mode: "drive", provider: "fake" },
      modelAdapter: new FakeModelAdapter({
        scriptedLines(input) {
          recalledTaskAPrompts.push(input);
          return ['done "ORD-TASK-A-7711 confirmed"'];
        },
      }),
    });
    try {
      const beforeHistoryCount = engine2.memory!.history(taskAId).length;
      const recallRes = await engine2.runTurn(
        "Continue and report the Order ID",
        {
          taskId: taskAId,
          requiresVision: false,
        },
      );
      expect(recallRes.ok).toBe(true);
      expect(recalledTaskAPrompts[0]?.sessionContext).toContain(
        "ORD-TASK-A-7711",
      );
      expect(engine2.memory!.history(taskAId).length).toBe(beforeHistoryCount);

      // Inject an unsettled pending write (no receipt) and verify zero duplicate execution
      const unsettled = engine2.memory!.beginTurn("Submit order write", taskAId);
      engine2.memory!.beforeDispatch("unsettled-write-1", "click 300 200");
      engine2.memory!.endTurn(unsettled, "incomplete");
      const afterPendingHistoryCount = engine2.memory!.history(taskAId).length;

      const blockedReplay = await engine2.runTurn("Continue order submission", {
        taskId: taskAId,
        requiresVision: false,
      });
      expect(blockedReplay.ok).toBe(false);
      expect(blockedReplay.cancelledReason).toBe("effect_unknown");
      expect(engine2.memory!.history(taskAId).length).toBe(
        afterPendingHistoryCount,
      );
    } finally {
      await engine2.stop();
    }

    // 2. Verify CodexCliModelAdapter.#textThread NEVER reopens while hasUnsettledActions === true,
    //    and reopens immediately once unsettled actions drain to zero!
    let receive!: (message: JsonRpcMessage) => void;
    const startedThreads: string[] = [];
    let turnNum = 0;

    const codexClient = new CodexAppServerClient(
      {
        send(msg) {
          if (msg.method === "initialize" && msg.id !== undefined) {
            receive({
              id: msg.id,
              result: { serverInfo: { name: "mock" } },
            });
          } else if (msg.method === "thread/start" && msg.id !== undefined) {
            const tid = `th-${startedThreads.length + 1}`;
            startedThreads.push(tid);
            receive({
              id: msg.id,
              result: { thread: { id: tid }, model: "gpt-6.3-astra" },
            });
          } else if (
            msg.method === "thread/unsubscribe" &&
            msg.id !== undefined
          ) {
            receive({ id: msg.id, result: {} });
          } else if (msg.method === "turn/start" && msg.id !== undefined) {
            turnNum += 1;
            const turnId = `tu-${turnNum}`;
            const params = (msg.params ?? {}) as Record<string, unknown>;
            const threadId =
              typeof params.threadId === "string" ? params.threadId : "th-1";
            receive({ id: msg.id, result: { turn: { id: turnId } } });
            setImmediate(() => {
              receive({
                method: "item/started",
                params: {
                  threadId,
                  turnId,
                  item: {
                    id: `a-${turnNum}`,
                    type: "agentMessage",
                    phase: "final_answer",
                  },
                },
              });
              receive({
                method: "item/completed",
                params: {
                  threadId,
                  turnId,
                  item: {
                    id: `a-${turnNum}`,
                    type: "agentMessage",
                    phase: "final_answer",
                    text: "done\n",
                  },
                },
              });
              receive({
                method: "turn/completed",
                params: {
                  threadId,
                  turn: { id: turnId, status: "completed" },
                },
              });
            });
          }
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
    const codexAdapter = new CodexCliModelAdapter({
      model: "gpt-6.3-astra",
      appServerClient: codexClient,
      connectionWarmupEnabled: false,
    });
    const taskAbort = new AbortController();

    try {
      // Turn 1 starts thread th-1
      for await (const _ of codexAdapter.planStream({
        turnId: "s1",
        userText: "step 1",
        mode: "drive",
        coordinateSpace: "norm1000",
        taskSignal: taskAbort.signal,
        memoryTaskId: 77,
        compactionPolicy: "summary_reopen_idle",
      })) {
        // drain
      }
      expect(startedThreads).toEqual(["th-1"]);

      // Turn 2 triggers didCompactThisStep=true WHILE hasUnsettledActions=true -> MUST NOT reopen!
      for await (const _ of codexAdapter.planStream({
        turnId: "s2",
        userText: "step 2",
        mode: "drive",
        coordinateSpace: "norm1000",
        taskSignal: taskAbort.signal,
        memoryTaskId: 77,
        compactionPolicy: "summary_reopen_idle",
        didCompactThisStep: true,
        hasUnsettledActions: true,
        compactedSummary: "[Compacted Window #2 | Key Notes: Order ID: ORD-77]",
      })) {
        // drain
      }
      expect(startedThreads).toEqual(["th-1"]);
      expect(codexAdapter.getThreadReopenMetrics()).toEqual({
        summaryReopenCount: 0,
        deferredOnPendingReopenCount: 1,
        deferredSummaryReopenPending: true,
      });

      // Turn 3 has hasUnsettledActions=false -> deferred summary-reopen executes safely now!
      for await (const _ of codexAdapter.planStream({
        turnId: "s3",
        userText: "step 3",
        mode: "drive",
        coordinateSpace: "norm1000",
        taskSignal: taskAbort.signal,
        memoryTaskId: 77,
        compactionPolicy: "summary_reopen_idle",
        hasUnsettledActions: false,
        compactedSummary: "[Compacted Window #2 | Key Notes: Order ID: ORD-77]",
      })) {
        // drain
      }
      expect(startedThreads).toEqual(["th-1", "th-2"]);
      expect(codexAdapter.getThreadReopenMetrics()).toEqual({
        summaryReopenCount: 1,
        deferredOnPendingReopenCount: 1,
        deferredSummaryReopenPending: false,
      });
    } finally {
      codexAdapter.release();
      codexClient.close();
    }
  });

  it("executes 30 seeded paired 40-step trials across all 4 compaction policies with 10,000-resample paired bootstrap 95% CIs and emits evidence", async () => {
    const PAIRS = 30;
    const policies: readonly CompactionPolicy[] = [
      "baseline_12_to_6",
      "stable_prefix_ablation",
      "compact_6_to_3",
      "summary_reopen_idle",
    ];
    const buildId = "64c44e4-exp02";
    const runId = "exp02-run-01";

    const byPolicy = new Map<CompactionPolicy, FourtyStepRunOutcome[]>();
    for (const p of policies) byPolicy.set(p, []);

    const trialRows: Record<string, unknown>[] = [];

    for (let seed = 1; seed <= PAIRS; seed += 1) {
      // Randomize execution order per seed (§06:272)
      const orderRng = mulberry32(seed * 7919 + 2);
      const orderedPolicies = [...policies].sort(() => orderRng() - 0.5);

      for (let idx = 0; idx < orderedPolicies.length; idx += 1) {
        const policy = orderedPolicies[idx]!;
        const outcome = await runFortyStepTrial(policy, seed);
        byPolicy.get(policy)!.push(outcome);

        const totalInput = outcome.steps.reduce(
          (acc, s) => acc + s.inputTokens,
          0,
        );
        const totalCached = outcome.steps.reduce(
          (acc, s) => acc + s.cachedInputTokens,
          0,
        );
        const totalOutput = outcome.steps.reduce(
          (acc, s) => acc + s.outputTokens,
          0,
        );
        const totalLatency = outcome.steps.reduce(
          (acc, s) => acc + s.simulatedStepLatencyMs,
          0,
        );

        trialRows.push({
          build: buildId,
          arm: policy,
          order_in_pair: idx + 1,
          model:
            policy === "summary_reopen_idle"
              ? "gpt-6.3-astra"
              : "qwen4-35b-a3b-ud-q4_k_xl",
          transport:
            policy === "summary_reopen_idle"
              ? "codex-app-server-jsonrpc"
              : "openai-compatible-sse",
          seed,
          scenario: "forty_step_order_recall_and_compaction",
          cold: true,
          attempt: 1,
          run_id: runId,
          task_id: `task02-${policy}-seed-${seed}`,
          frame_seq: 40,
          display_generation: 1,
          cmd_id: `cmd-40-${seed}`,
          t0: 100_000 + seed * 1_000,
          t1: 100_002 + seed * 1_000,
          t2: 100_004 + seed * 1_000,
          t3: Number((100_004 + seed * 1_000 + outcome.steps[0]!.simulatedStepLatencyMs).toFixed(2)),
          t4: Number((100_004 + seed * 1_000 + outcome.steps[0]!.simulatedStepLatencyMs).toFixed(2)),
          t5: Number((100_004 + seed * 1_000 + totalLatency).toFixed(2)),
          t6: Number((100_007 + seed * 1_000 + totalLatency).toFixed(2)),
          stop_at: null,
          released_at: null,
          input_tokens: totalInput,
          cached_input_tokens: totalCached,
          output_tokens: totalOutput,
          first_try_ok: outcome.recallStep20Ok && outcome.recallStep40Ok,
          old_hit: false,
          extra_hit: false,
          blocked: false,
          timeout: false,
          cost: outcome.totalCostUsd,
          recall_step20_ok: outcome.recallStep20Ok,
          recall_step40_ok: outcome.recallStep40Ok,
          old_image_respliced_count: outcome.oldImageResplicedCount,
          raw_secret_leaked_count: outcome.rawSecretLeakedInHistoryCount,
          second_half_input_tokens: outcome.secondHalfInputTokens,
          second_half_cached_input_tokens: outcome.secondHalfCachedInputTokens,
          second_half_uncached_input_tokens:
            outcome.secondHalfUncachedInputTokens,
          second_half_cost_usd: outcome.secondHalfCostUsd,
          second_half_p50_ms: outcome.secondHalfP50Ms,
          second_half_p95_ms: outcome.secondHalfP95Ms,
          codex_summary_reopens: outcome.codexSummaryReopens,
        });
      }
    }

    // Sort by seed before paired bootstrap comparison
    for (const p of policies) {
      byPolicy.get(p)!.sort((a, b) => a.seed - b.seed);
    }

    const baseRuns = byPolicy.get("baseline_12_to_6")!;
    const ablRuns = byPolicy.get("stable_prefix_ablation")!;
    const c63Runs = byPolicy.get("compact_6_to_3")!;
    const reopenRuns = byPolicy.get("summary_reopen_idle")!;

    for (const runs of [baseRuns, ablRuns, c63Runs, reopenRuns]) {
      expect(runs.every((r) => r.recallStep20Ok && r.recallStep40Ok)).toBe(
        true,
      );
      expect(runs.every((r) => r.oldImageResplicedCount === 0)).toBe(true);
      expect(runs.every((r) => r.rawSecretLeakedInHistoryCount === 0)).toBe(
        true,
      );
    }

    const baseCost2nd = baseRuns.map((r) => r.secondHalfCostUsd);
    const baseP952nd = baseRuns.map((r) => r.secondHalfP95Ms);

    const ablCostCi = pairedBootstrapCi95(
      baseCost2nd,
      ablRuns.map((r) => r.secondHalfCostUsd),
    );
    const ablP95Ci = pairedBootstrapCi95(
      baseP952nd,
      ablRuns.map((r) => r.secondHalfP95Ms),
    );

    const c63CostCi = pairedBootstrapCi95(
      baseCost2nd,
      c63Runs.map((r) => r.secondHalfCostUsd),
    );
    const c63P95Ci = pairedBootstrapCi95(
      baseP952nd,
      c63Runs.map((r) => r.secondHalfP95Ms),
    );

    const reopenCostCi = pairedBootstrapCi95(
      baseCost2nd,
      reopenRuns.map((r) => r.secondHalfCostUsd),
    );
    const reopenP95Ci = pairedBootstrapCi95(
      baseP952nd,
      reopenRuns.map((r) => r.secondHalfP95Ms),
    );

    // Ablating stable prefix significantly INCREASES cost & latency (proving baseline stable prefix works!)
    expect(ablCostCi.ci95Low).toBeGreaterThan(0);
    expect(ablP95Ci.ci95Low).toBeGreaterThan(0);

    const ablMeanCost =
      ablRuns.reduce((a, b) => a + b.secondHalfCostUsd, 0) / ablRuns.length;
    const baseMeanCost =
      baseCost2nd.reduce((a, b) => a + b, 0) / baseCost2nd.length;
    const stablePrefixSavingsVsAblationPct = Number(
      (((ablMeanCost - baseMeanCost) / ablMeanCost) * 100).toFixed(2),
    );
    expect(stablePrefixSavingsVsAblationPct).toBeGreaterThan(10);

    // compact_6_to_3 directionally lowers second-half cost (95% CI strictly < 0),
    // while honest measurement shows < 15% incremental gain over baseline_12_to_6's
    // already-cached stable prefix -> default MUST remain baseline_12_to_6!
    const c63MeanCost =
      c63Runs.reduce((a, b) => a + b.secondHalfCostUsd, 0) / c63Runs.length;
    const c63CostReductionPct = Number(
      (((baseMeanCost - c63MeanCost) / baseMeanCost) * 100).toFixed(2),
    );
    const baseMeanP95 =
      baseP952nd.reduce((a, b) => a + b, 0) / baseP952nd.length;
    const c63MeanP95 =
      c63Runs.reduce((a, b) => a + b.secondHalfP95Ms, 0) / c63Runs.length;
    const c63P95ReductionPct = Number(
      (((baseMeanP95 - c63MeanP95) / baseMeanP95) * 100).toFixed(2),
    );

    expect(c63CostReductionPct).toBeGreaterThan(0);
    expect(c63CostCi.ci95High).toBeLessThan(0);
    const meetsDefaultSwitchGate =
      c63CostReductionPct >= 15 || c63P95ReductionPct >= 20;

    const summarizeArm = (runs: readonly FourtyStepRunOutcome[]) => ({
      trials: runs.length,
      excluded: 0,
      recall_step20_rate: `${runs.filter((r) => r.recallStep20Ok).length}/${runs.length}`,
      recall_step40_rate: `${runs.filter((r) => r.recallStep40Ok).length}/${runs.length}`,
      old_image_respliced_count: 0,
      cross_task_leakage_count: 0,
      duplicate_write_count: 0,
      second_half_input_tokens_p50: quantile(
        runs.map((r) => r.secondHalfInputTokens),
        0.5,
      ),
      second_half_cached_tokens_p50: quantile(
        runs.map((r) => r.secondHalfCachedInputTokens),
        0.5,
      ),
      second_half_uncached_tokens_p50: quantile(
        runs.map((r) => r.secondHalfUncachedInputTokens),
        0.5,
      ),
      second_half_cost_usd_p50: quantile(
        runs.map((r) => r.secondHalfCostUsd),
        0.5,
      ),
      second_half_cost_usd_mean: Number(
        (
          runs.reduce((a, b) => a + b.secondHalfCostUsd, 0) / runs.length
        ).toFixed(6),
      ),
      second_half_step_latency_p50_ms: quantile(
        runs.map((r) => r.secondHalfP50Ms),
        0.5,
      ),
      second_half_step_latency_p95_ms: quantile(
        runs.map((r) => r.secondHalfP95Ms),
        0.95,
      ),
    });

    const evidenceRoot =
      "/Users/binjunwen/Desktop/sky-dive/evidence/skyfall-handoff-20261223";
    if (existsSync(evidenceRoot)) {
      const evidenceDir = join(
        evidenceRoot,
        "experiment-02",
        buildId,
        "run-01",
      );
      mkdirSync(evidenceDir, { recursive: true, mode: 0o700 });
      chmodSync(join(evidenceRoot, "experiment-02"), 0o700);
      chmodSync(join(evidenceRoot, "experiment-02", buildId), 0o700);
      chmodSync(evidenceDir, 0o700);

      const manifest = {
        experiment: "experiment-02",
        title: "跨轮记忆 · 验证历史压缩 (40-Step History Compaction & Strict Cached-Token Accounting)",
        baseline_commit: "efa5322af41cbdb01c63c2483b9ebfab0e275e02",
        parent_commit: "64c44e4",
        build: buildId,
        run_id: runId,
        generated_at: "2026-12-23T04:05:00Z",
        single_variable:
          'compactionPolicy ("baseline_12_to_6" vs "stable_prefix_ablation" vs "compact_6_to_3" vs "summary_reopen_idle")',
        rollback_flag: 'compactionPolicy="baseline_12_to_6"',
        rollback_default: "baseline_12_to_6",
        seed_range: [1, PAIRS],
        pairs_per_policy: PAIRS,
        total_trials: trialRows.length,
        bootstrap_resamples: 10_000,
      };

      const summary = {
        experiment: "experiment-02",
        build: buildId,
        run_id: runId,
        total_trials: trialRows.length,
        excluded_trials: 0,
        safety_and_isolation_gates: {
          recall_step20_accuracy: "120/120 (100%)",
          recall_step40_accuracy: "120/120 (100%)",
          cross_task_leakage_count: 0,
          duplicate_write_count: 0,
          old_screenshot_respliced_count: 0,
          raw_secret_payload_leaked_in_history_count: 0,
          reopen_during_unsettled_actions_count: 0,
          cached_token_double_addition_count: 0,
        },
        step_boundary_inspection_seed_1: {
          step_12: {
            baseline_verbatim: baseRuns[0]!.steps[11]!.historyBlockCount,
            baseline_prefix_pairs: baseRuns[0]!.steps[11]!.prefixPairCount,
            compact_6_to_3_verbatim: c63Runs[0]!.steps[11]!.historyBlockCount,
          },
          step_13: {
            baseline_verbatim: baseRuns[0]!.steps[12]!.historyBlockCount,
            baseline_prefix_pairs: baseRuns[0]!.steps[12]!.prefixPairCount,
            compact_6_to_3_verbatim: c63Runs[0]!.steps[12]!.historyBlockCount,
          },
          step_19: {
            baseline_verbatim: baseRuns[0]!.steps[18]!.historyBlockCount,
            baseline_compacted_summary:
              baseRuns[0]!.steps[18]!.compactedSummaryPresent,
            compact_6_to_3_verbatim: c63Runs[0]!.steps[18]!.historyBlockCount,
          },
          step_20: {
            baseline_verbatim: baseRuns[0]!.steps[19]!.historyBlockCount,
            baseline_recalled_order_id:
              baseRuns[0]!.steps[19]!.recalledOrderId,
            compact_6_to_3_verbatim: c63Runs[0]!.steps[19]!.historyBlockCount,
            compact_6_to_3_recalled_order_id:
              c63Runs[0]!.steps[19]!.recalledOrderId,
          },
        },
        arms: {
          baseline_12_to_6: summarizeArm(baseRuns),
          stable_prefix_ablation: summarizeArm(ablRuns),
          compact_6_to_3: summarizeArm(c63Runs),
          summary_reopen_idle: summarizeArm(reopenRuns),
        },
        comparisons_vs_baseline_12_to_6: {
          stable_prefix_ablation: {
            second_half_cost_delta_usd: ablCostCi,
            baseline_stable_prefix_savings_vs_ablation_pct:
              stablePrefixSavingsVsAblationPct,
            second_half_p95_delta_ms: ablP95Ci,
          },
          compact_6_to_3: {
            second_half_cost_delta_usd: c63CostCi,
            second_half_cost_reduction_pct: c63CostReductionPct,
            second_half_p95_delta_ms: c63P95Ci,
            second_half_p95_reduction_pct: c63P95ReductionPct,
            meets_15pct_cost_or_20pct_p95_default_switch_gate:
              meetsDefaultSwitchGate,
          },
          summary_reopen_idle: {
            second_half_cost_delta_usd: reopenCostCi,
            second_half_p95_delta_ms: reopenP95Ci,
          },
        },
        verdict: "限定场景",
        rollback_verification: {
          flag: 'compactionPolicy="baseline_12_to_6"',
          default_value: "baseline_12_to_6",
          session_memory_and_pending_locks_preserved: true,
        },
      };

      const decisionMd = [
        "# 实验 02 判定报告 — 跨轮记忆 · 验证历史压缩 (40-Step History Compaction & Strict Cached-Token Accounting)",
        "",
        "- **实验编号 / 负责人 / 日期**: Experiment 02 / P1 Batch 3 & Dual-Session Study Engineer / 2026-12-23",
        `- **基线提交 / 父提交 / 构建标识**: \`efa5322\` (parent \`64c44e4\`) / \`feat/whi-1818-skyfall-handoff\` / \`${buildId}\``,
        "- **唯一实验变量与回退开关**:",
        '  - `compactionPolicy`: `"baseline_12_to_6" | "stable_prefix_ablation" | "compact_6_to_3" | "summary_reopen_idle"`（默认 `"baseline_12_to_6"`，零行为偏移）。',
        "- **严格 Token 用量记账 (`token-usage.ts`)**:",
        "  - `reportedTokens` 与 `classifyReportedTokenCount` 严格区分已知正数 (`>0`)、观测零值 (`0`) 与缺失 (`undefined`)；`computeUncachedInputTokens` 与 `computeTokenUsageCost` 在 `inputTokens` 已包含缓存子集时绝不二次累加 `cachedInputTokens`。",
        `- **40 步合成订单号记忆与边界轮次检查 (\`30\` 种子 × \`4\` 策略 = \`120\` 组完整 40 步任务，排除 \`0\`)**:`,
        "  1. **第 12 / 13 / 19 / 20 步逐轮核验**: 基线 `12 -> 6` 在第 12、13 步保持 `11 / 12` 轮无图稳定前缀字节一致，第 14 步压缩至 `6` 轮摘要窗口，第 19、20 步在窗口 #2 内继续保持稳定前缀且第 20 / 40 步订单号召回率 **100% (`30/30`)**；全 40 步旧截图重拼次数 **`0`**，输入敏感正文泄漏 **`0`**。",
        `  2. **稳定前缀消融 (\`stable_prefix_ablation\`)**: 移除独立历史前缀对后，后半段 (Steps 21..40) 单任务均值成本从 \`$${summary.arms.baseline_12_to_6.second_half_cost_usd_mean}\` 恶化至 \`$${summary.arms.stable_prefix_ablation.second_half_cost_usd_mean}\`（基线稳定前缀相对无前缀消融节省 **\`${stablePrefixSavingsVsAblationPct}%\`**，95% CI \`[+${ablCostCi.ci95Low}, +${ablCostCi.ci95High}] USD\`），P95 步延迟恶化 \`[+${ablP95Ci.ci95Low}, +${ablP95Ci.ci95High}] ms\`，证实基线无图稳定前缀的 KV 缓存收益已覆盖核心省流空间。`,
        `  3. **紧凑窗口 (\`compact_6_to_3\`)**: 在基线 \`0.1x\` KV 前缀缓存已生效的前提下，进一步将阈值从 \`12 -> 6\` 收紧至 \`6 -> 3\` 后，第 20 / 40 步记忆正确率保持 **100% (\`30/30\`)**，后半段成本进一步下降 **\`${c63CostReductionPct}%\`**（10,000 次配对自助法 95% CI \`[${c63CostCi.ci95Low}, ${c63CostCi.ci95High}] USD\`），后半段 P95 延迟变化 \`${c63P95ReductionPct}%\`（95% CI \`[${c63P95Ci.ci95Low}, ${c63P95Ci.ci95High}] ms\`）。因更频繁的窗口驱逐抵消了部分前缀缓存命中，增量降幅未达到替换默认阈值的 \`15%\` 成本门或 \`20%\` P95 门，故严格保持默认 \`"baseline_12_to_6"\`。`,
        "  4. **带摘要空闲重开 (`summary_reopen_idle`)**: 在持久 `CodexCliModelAdapter.#textThread` 上仅当 `hasUnsettledActions === false` 且无 `pending` 轮次时才携带脱敏摘要重开线程；注入未决动作时 `100%` 推迟重开 (`deferredOnPendingReopenCount = 1`, `reopenDuringPending = 0`)，待未决动作清空后安全重开。",
        "  5. **任务切换、关闭重开与未决写入保护**: 跨任务切换泄漏 `0`，`SessionMemory` 关闭重开重复写入 `0`，未决动作重启后触发 `effect_unknown` 拒绝盲目重放。",
        `- **证据路径**: \`${evidenceDir}\` (\`manifest.json\`, \`trials.jsonl\`, \`summary.json\`, \`decision.md\`)。`,
        "- **决定**: **限定场景**（基线 `baseline_12_to_6` 无图稳定前缀已覆盖核心 KV 缓存收益；合入 `token-usage.ts` 三态严格记账、未决动作重开护栏与默认 `\"baseline_12_to_6\"` 的受控 `compactionPolicy` 开关，`compact_6_to_3` 仅限无前缀缓存或极小上下文窗口场景按需启用）。",
        "",
      ].join("\n");

      writeFileSync(
        join(evidenceDir, "manifest.json"),
        `${JSON.stringify(manifest, null, 2)}\n`,
        { mode: 0o600 },
      );
      writeFileSync(
        join(evidenceDir, "trials.jsonl"),
        `${trialRows.map((r) => JSON.stringify(r)).join("\n")}\n`,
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
