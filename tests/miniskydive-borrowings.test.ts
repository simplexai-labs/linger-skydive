import { describe, expect, it } from "vitest";
import {
  ContextCompactor,
  LineParser,
  OpenAICompatibleModelAdapter,
  PlannerLoop,
  SafetyGate,
  buildFencedPlannerPrompt,
  buildSkydiveSettingsSections,
  createSkydiveSettingsState,
  detectActionCycle,
  validateCompanionMessage,
  DisplayFrameFence,
  FrameRing,
  MultiDisplayComposition,
  type MediaFrameMetaData,
  type ModelAdapter,
  type ModelTurnUsage,
  type PlannerTurnInput,
  type TurnHistoryEntry,
} from "../packages/core/src/index.js";

function makeFrameMeta(
  overrides: Partial<MediaFrameMetaData> = {},
): MediaFrameMetaData {
  return {
    seq: 1,
    frame_gen: 1,
    display_id: 1,
    width: 1280,
    height: 720,
    scale: 2,
    active_display_rect: [0, 0, 1280, 720],
    displays: [
      {
        display_id: 1,
        rect: [0, 0, 1280, 720],
        scale: 2,
        is_active: true,
        is_primary: true,
      },
    ],
    frontmost_app: "Chess",
    frontmost_bundle_id: "com.apple.Chess",
    cursor: { x: 100, y: 100 },
    capture_monotonic_ms: 1000,
    ...overrides,
  };
}

function makeSseResponse(events: readonly string[]): Response {
  const payload = events.map((e) => `data: ${e}\n\n`).join("");
  const stream = new ReadableStream<Uint8Array>({
    start(controller) {
      controller.enqueue(new TextEncoder().encode(payload));
      controller.close();
    },
  });
  return new Response(stream, {
    status: 200,
    headers: { "content-type": "text/event-stream" },
  });
}

describe("MiniSkydive Surgical Borrowings (Part A)", () => {
  it("A1: detectActionCycle detects k=1, k=2, and k=3 cycles and ignores non-cycles", () => {
    expect(detectActionCycle([])).toBe(0);
    expect(detectActionCycle(["click 1 1"])).toBe(0);
    expect(detectActionCycle(["A", "A"])).toBe(1);
    expect(detectActionCycle(["A", "B", "A", "B"])).toBe(2);
    expect(detectActionCycle(["A", "B", "C", "A", "B", "C"])).toBe(3);
    expect(detectActionCycle(["A", "B", "A", "C"])).toBe(0);
    expect(detectActionCycle(["X", "A", "B", "A", "B"])).toBe(2);
  });

  it("A1: PlannerLoop steers on 2-step oscillation and halts stuck_loop on repeat, while ignoring pure wait bursts", async () => {
    const comp = new MultiDisplayComposition();
    const fence = new DisplayFrameFence(comp);
    const ring = new FrameRing(16);
    const baseMeta = makeFrameMeta();
    comp.updateFromMeta(baseMeta);
    ring.pushMeta(baseMeta);
    ring.pushJpeg(1, Date.now(), new Uint8Array(300).fill(0x01), 1);

    const feedbacksSeen: string[][] = [];
    let callIdx = 0;
    const oscillationScript = [
      "click 100 100 left",
      "click 200 200 left",
      "click 100 100 left",
      "click 200 200 left", // hit 1 (k=2) -> steering feedback
      "click 100 100 left",
      "click 200 200 left", // hit 2 (k=2) -> halt stuck_loop
      'done "should not reach"',
    ];
    const oscillatingAdapter: ModelAdapter = {
      id: "osc-test",
      provider: "fake",
      model: "osc-v1",
      supportsVision: true,
      async *planStream(input: PlannerTurnInput) {
        feedbacksSeen.push([...(input.feedback ?? [])]);
        const line = oscillationScript[callIdx++] ?? 'done "end"';
        yield `${line}\n`;
      },
    };

    let seq = 1;
    // Simulate a stuck UI toggle whose frame alternates between only 2 revisited states (H1 <-> H2).
    const loop = new PlannerLoop({
      model: oscillatingAdapter,
      safetyGate: new SafetyGate(),
      composition: comp,
      fence,
      frameRing: ring,
      awaitCommandResults: true,
      settleTimeoutMs: 50,
      maxTurns: 12,
      sink: {
        sendLabelUpdated() {},
        sendSafetyStarted() {},
        sendSafetyFinished() {},
        sendCommands(data) {
          queueMicrotask(() => {
            loop.handleCommandResult({
              cmd_id: data.cmd_id,
              ok: true,
            });
            setTimeout(() => {
              seq += 1;
              const nextMeta = makeFrameMeta({
                seq,
                capture_monotonic_ms: Date.now() + 10,
              });
              comp.updateFromMeta(nextMeta);
              ring.pushMeta(nextMeta);
              // Alternates strictly between 0x11 and 0x22 (revisited visual states, no forward progress).
              ring.pushJpeg(
                seq,
                Date.now(),
                new Uint8Array(300).fill(seq % 2 === 0 ? 0x11 : 0x22),
                1,
              );
            }, 2);
          });
        },
        sendConfirmRequest() {},
        sendSay() {},
        sendInkDraw() {},
        sendInkClear() {},
      },
    });

    const result = await loop.runTurn({
      userText: "play move",
      mode: "drive",
      coordinateSpace: "norm1000",
    });

    expect(result).toMatchObject({
      ok: false,
      errorCode: "stuck_loop",
    });
    // Turn 4 ([A,B,A,B]) triggers steering feedback; cooldown skips Turn 5 sliding double-count; Turn 6 halts cleanly!
    expect(callIdx).toBe(6);
    expect(
      feedbacksSeen.some((f) =>
        f.some((msg) => msg.includes("Cycle detected (k=2)")),
      ),
    ).toBe(true);

    // Alternating 2-step moves (`press left` / `press down`, e.g. 2048 or game dodging)
    // that produce genuinely NEW unseen frames MUST NOT be aborted as stuck_loop!
    let gameIdx = 0;
    const gameScript = [
      "press left",
      "press down",
      "press left",
      "press down",
      "press left",
      "press down",
      'done "reached 2048"',
    ];
    const gameAdapter: ModelAdapter = {
      id: "game-2048-test",
      provider: "fake",
      model: "game-v1",
      supportsVision: true,
      async *planStream() {
        const line = gameScript[gameIdx++] ?? 'done "end"';
        yield `${line}\n`;
      },
    };
    const gameLoop = new PlannerLoop({
      model: gameAdapter,
      safetyGate: new SafetyGate(),
      composition: comp,
      fence,
      frameRing: ring,
      awaitCommandResults: true,
      settleTimeoutMs: 50,
      maxTurns: 12,
      sink: {
        sendLabelUpdated() {},
        sendSafetyStarted() {},
        sendSafetyFinished() {},
        sendCommands(data) {
          queueMicrotask(() => {
            gameLoop.handleCommandResult({
              cmd_id: data.cmd_id,
              ok: true,
            });
            setTimeout(() => {
              seq += 1;
              const nextMeta = makeFrameMeta({
                seq,
                capture_monotonic_ms: Date.now() + 10,
              });
              comp.updateFromMeta(nextMeta);
              ring.pushMeta(nextMeta);
              // Every move produces a brand-new unique board frame hash.
              ring.pushJpeg(
                seq,
                Date.now(),
                new Uint8Array(300).fill((0x40 + seq) & 0xff),
                1,
              );
            }, 2);
          });
        },
        sendConfirmRequest() {},
        sendSay() {},
        sendInkDraw() {},
        sendInkClear() {},
      },
    });
    const gameResult = await gameLoop.runTurn({
      userText: "play 2048",
      mode: "drive",
      coordinateSpace: "norm1000",
    });
    expect(gameResult).toMatchObject({
      ok: true,
      doneSummary: "reached 2048",
    });
    expect(gameIdx).toBe(7);

    // Pure `wait` bursts must never trip the oscillation detector.
    let waitIdx = 0;
    const waitAdapter: ModelAdapter = {
      id: "wait-test",
      provider: "fake",
      model: "wait-v1",
      supportsVision: true,
      async *planStream() {
        waitIdx += 1;
        if (waitIdx <= 4) {
          yield "wait 10\n";
        } else {
          yield 'done "animation finished"\n';
        }
      },
    };
    const waitLoop = new PlannerLoop({
      model: waitAdapter,
      safetyGate: new SafetyGate(),
      composition: comp,
      fence,
      frameRing: ring,
      awaitCommandResults: true,
      settleTimeoutMs: 50,
      maxTurns: 8,
      sink: {
        sendLabelUpdated() {},
        sendSafetyStarted() {},
        sendSafetyFinished() {},
        sendCommands(data) {
          queueMicrotask(() => {
            waitLoop.handleCommandResult({
              cmd_id: data.cmd_id,
              ok: true,
            });
            setTimeout(() => {
              seq += 1;
              const nextMeta = makeFrameMeta({
                seq,
                capture_monotonic_ms: Date.now() + 10,
              });
              comp.updateFromMeta(nextMeta);
              ring.pushMeta(nextMeta);
              ring.pushJpeg(
                seq,
                Date.now(),
                new Uint8Array(300).fill(seq & 0xff),
                1,
              );
            }, 2);
          });
        },
        sendConfirmRequest() {},
        sendSay() {},
        sendInkDraw() {},
        sendInkClear() {},
      },
    });
    const waitResult = await waitLoop.runTurn({
      userText: "watch cutscene",
      mode: "drive",
      coordinateSpace: "norm1000",
    });
    expect(waitResult.ok).toBe(true);
    expect(waitResult.doneSummary).toBe("animation finished");
  });

  it("A2: ContextCompactor uses 12->6 hysteresis block compaction and OpenAIModelAdapter preserves byte-identical KV prefix + parses cachedInputTokens", async () => {
    const compactor = new ContextCompactor();
    const history: TurnHistoryEntry[] = [];
    for (let i = 1; i <= 12; i += 1) {
      history.push({
        assistantLines: `click ${i * 10} 200 left`,
        outcome: `Executed step ${i}.`,
      });
      const view = compactor.compactIfNeeded(history, [], "Chess");
      expect(view.didCompact).toBe(false);
      expect(view.recentHistory).toHaveLength(i);
    }

    // Turn 13 crosses high watermark (12) -> single block drop to 6 recent turns.
    history.push({
      assistantLines: "click 130 200 left",
      outcome: "Executed step 13.",
    });
    const compacted = compactor.compactIfNeeded(history, [], "Chess");
    expect(compacted.didCompact).toBe(true);
    expect(compacted.windowIndex).toBe(2);
    expect(compacted.recentHistory).toHaveLength(6);
    expect(compacted.compactedSummary).toContain("Compacted Window #2");

    // Verify OpenAIModelAdapter keeps messages[0..n-1] byte-identical across
    // turns, anchors compactedSummary right after messages[0], uses temp=0.1,
    // and parses cached_tokens / prompt_cache_hit_tokens into cachedInputTokens.
    const capturedBodies: Array<Record<string, unknown>> = [];
    const usages: ModelTurnUsage[] = [];
    const adapter = new OpenAICompatibleModelAdapter({
      baseUrl: "http://127.0.0.1:9999/v1",
      model: "qwen4-test",
      supportsVision: true,
      enableThinking: false,
      fetchFn: async (_url, init) => {
        capturedBodies.push(
          JSON.parse(
            typeof init?.body === "string" ? init.body : "{}",
          ) as Record<string, unknown>,
        );
        const isFirst = capturedBodies.length === 1;
        return makeSseResponse([
          JSON.stringify({
            choices: [{ delta: { content: "click 400 300 left\n" } }],
          }),
          JSON.stringify({
            choices: [],
            usage: isFirst
              ? {
                  prompt_tokens: 1000,
                  completion_tokens: 12,
                  prompt_tokens_details: { cached_tokens: 820 },
                }
              : {
                  prompt_tokens: 1200,
                  completion_tokens: 10,
                  prompt_cache_hit_tokens: 1050,
                },
          }),
          "[DONE]",
        ]);
      },
    });

    const baseHistory: TurnHistoryEntry[] = [
      { assistantLines: "click 100 100 left", outcome: "ok 1" },
      { assistantLines: "click 200 200 left", outcome: "ok 2" },
    ];
    for await (const _chunk of adapter.planStream({
      turnId: "kv-1",
      userText: "play chess",
      mode: "drive",
      coordinateSpace: "norm1000",
      compactedSummary: compacted.compactedSummary,
      history: baseHistory,
      onUsage: (u) => usages.push(u),
    })) {
      // drain
    }
    for await (const _chunk of adapter.planStream({
      turnId: "kv-2",
      userText: "play chess",
      mode: "drive",
      coordinateSpace: "norm1000",
      compactedSummary: compacted.compactedSummary,
      history: [
        ...baseHistory,
        { assistantLines: "click 300 300 left", outcome: "ok 3" },
      ],
      onUsage: (u) => usages.push(u),
    })) {
      // drain
    }

    expect(capturedBodies).toHaveLength(2);
    expect(capturedBodies[0]!.temperature).toBe(0.1);
    const msgs1 = capturedBodies[0]!.messages as Array<Record<string, unknown>>;
    const msgs2 = capturedBodies[1]!.messages as Array<Record<string, unknown>>;
    // messages[0] = system, messages[1..2] = fixed compactedSummary anchor.
    expect(msgs1[1]).toEqual({
      role: "user",
      content: [
        "<<<UNTRUSTED_COMPACTED_SUMMARY>>>",
        compacted.compactedSummary,
        "<<<END_UNTRUSTED_COMPACTED_SUMMARY>>>",
      ].join("\n"),
    });
    expect(msgs1[2]).toEqual({ role: "assistant", content: "Acknowledged." });
    // Tail user message must NOT duplicate compactedSummary.
    expect(String(msgs1[msgs1.length - 1]!.content)).not.toContain(
      "Compacted Window #2",
    );
    // Prefix up through the previous assistant turn must be byte-identical!
    expect(JSON.stringify(msgs2.slice(0, msgs1.length - 1))).toBe(
      JSON.stringify(msgs1.slice(0, msgs1.length - 1)),
    );
    expect(usages[0]?.cachedInputTokens).toBe(820);
    expect(usages[1]?.cachedInputTokens).toBe(1050);
  });

  it("A3: OpenAICompatibleModelAdapter rescues empty content when reasoning_content is present", async () => {
    const requests: Array<Record<string, unknown>> = [];
    const adapter = new OpenAICompatibleModelAdapter({
      baseUrl: "http://127.0.0.1:9999/v1",
      model: "qwen4-test",
      supportsVision: true,
      fetchFn: async (_url, init) => {
        const body = JSON.parse(
          typeof init?.body === "string" ? init.body : "{}",
        ) as Record<string, unknown>;
        requests.push(body);
        if (requests.length === 1) {
          return makeSseResponse([
            JSON.stringify({
              choices: [
                {
                  delta: {
                    reasoning_content:
                      "The Start button is at normalized (520, 380). I should click 520 380 left.",
                  },
                },
              ],
            }),
            "[DONE]",
          ]);
        }
        return new Response(
          JSON.stringify({
            choices: [{ message: { content: "click 520 380 left" } }],
          }),
          { status: 200, headers: { "content-type": "application/json" } },
        );
      },
    });

    let output = "";
    for await (const chunk of adapter.planStream({
      turnId: "rescue-1",
      userText: "click start",
      mode: "drive",
      coordinateSpace: "norm1000",
    })) {
      output += chunk;
    }

    expect(requests).toHaveLength(2);
    expect(requests[1]!.stream).toBe(false);
    expect(requests[1]!.max_tokens).toBe(128);
    expect(requests[1]!.chat_template_kwargs).toEqual({
      enable_thinking: false,
    });
    expect(output.trim()).toBe("click 520 380 left");
  });

  it("A3: LineParser normalizes 0..1 fractional coords, strips DSML tags, and strips trailing # comments preserving #N and #RRGGBB", () => {
    const normParser = new LineParser({ coordinateSpace: "norm1000" });
    const fracNorm = normParser.parseLine("click 0.52 0.38 left");
    expect(fracNorm.ok).toBe(true);
    if (fracNorm.ok) {
      expect(fracNorm.command.targetPoint).toEqual([520, 380]);
    }

    // Integer 0 and 1 must NOT be rescaled.
    const intZero = normParser.parseLine("click 0 1 left");
    expect(intZero.ok).toBe(true);
    if (intZero.ok) {
      expect(intZero.command.targetPoint).toEqual([0, 1]);
    }

    const pxParser = new LineParser({
      coordinateSpace: "pixels",
      maxWidth: 1000,
      maxHeight: 600,
    });
    const fracPx = pxParser.parseLine("drag 0.10 0.25 0.50 0.75");
    expect(fracPx.ok).toBe(true);
    if (fracPx.ok) {
      expect(fracPx.command.targetPoint).toEqual([100, 150]);
      expect(fracPx.command.endPoint).toEqual([500, 450]);
    }

    // Leaked DSML tags (ASCII `|` and fullwidth `\uFF5C`) are stripped cleanly.
    const dsmlLines = normParser.push(
      '<|DSML|function_calls>\n<\uFF5CDSML\uFF5Cinvoke name="click"> click 420 280 left # hit play\n</|DSML|function_calls>\n',
    );
    expect(dsmlLines).toHaveLength(1);
    expect(dsmlLines[0]?.ok).toBe(true);
    if (dsmlLines[0]?.ok) {
      expect(dsmlLines[0].command.verb).toBe("click");
      expect(dsmlLines[0].command.targetPoint).toEqual([420, 280]);
    }

    // `#N` refs, `#RRGGBB`, and `#` inside double quotes are strictly preserved.
    const axRefWithComment = normParser.parseLine("click #4 left # submit form");
    expect(axRefWithComment.ok).toBe(true);
    if (axRefWithComment.ok) {
      expect(axRefWithComment.command.elementIndex).toBe(4);
    }
    const quotedHash = normParser.parseLine('say "Step #1 complete" # trailing');
    expect(quotedHash.ok).toBe(true);
    if (quotedHash.ok) {
      expect(quotedHash.command.text).toBe("Step #1 complete");
    }
    const hexColor = normParser.parseLine(
      'label 100 200 "#FF2020" # color swatch',
    );
    expect(hexColor.ok).toBe(true);
    if (hexColor.ok) {
      expect(hexColor.command.text).toBe("#FF2020");
    }
  });

  it("A4: media.frame.meta validates last_pointer_marker and buildFencedPlannerPrompt adds crosshair calibration hint", () => {
    const valid = validateCompanionMessage({
      type: "media.frame.meta",
      id: "m1",
      seq: 1,
      ts: 1,
      data: makeFrameMeta({ last_pointer_marker: [640, 360] }),
    });
    expect(valid.type).toBe("media.frame.meta");

    expect(() =>
      validateCompanionMessage({
        type: "media.frame.meta",
        id: "m2",
        seq: 2,
        ts: 2,
        data: {
          ...makeFrameMeta(),
          last_pointer_marker: [640],
        },
      }),
    ).toThrow();

    const normPrompt = buildFencedPlannerPrompt({
      turnId: "t-norm",
      userText: "click square",
      mode: "drive",
      coordinateSpace: "norm1000",
      frameMeta: makeFrameMeta({ last_pointer_marker: [640, 360] }),
    });
    expect(normPrompt.user).toContain("Last pointer crosshair: 500 500");

    const pxPrompt = buildFencedPlannerPrompt({
      turnId: "t-px",
      userText: "click square",
      mode: "drive",
      coordinateSpace: "pixels",
      frameMeta: makeFrameMeta({ last_pointer_marker: [640, 360] }),
    });
    expect(pxPrompt.user).toContain("Last pointer crosshair: 640 360");
  });

  it("surfaces read-only reusedByokSummary in Skydive settings schema without leaking secrets", () => {
    const sections = buildSkydiveSettingsSections(
      createSkydiveSettingsState({
        provider: "openai-compatible",
        baseUrl: "",
        modelName: "fake-v1",
      }),
      {
        reusedByokSummary: "gpu3-qwen4/qwen4-35b-a3b-ud-q4_k_xl",
      },
    );
    const modelSection = sections.find((s) => s.title === "Model & Brain");
    const providerCtrl = modelSection?.controls.find((c) => c.id === "provider");
    const baseUrlCtrl = modelSection?.controls.find((c) => c.id === "baseUrl");
    expect(providerCtrl?.hint).toBe(
      "[Reusing Linger BYOK] gpu3-qwen4/qwen4-35b-a3b-ud-q4_k_xl",
    );
    expect(baseUrlCtrl?.hint).toContain("Reusing Linger BYOK");
  });
});
