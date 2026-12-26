import { createRequire } from "node:module";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";

const requireFromCore = createRequire(
  new URL("../packages/core/package.json", import.meta.url),
);
const jpegJs = requireFromCore("jpeg-js") as {
  encode: (
    img: { width: number; height: number; data: Uint8Array },
    quality: number,
  ) => { data: Uint8Array };
};

import { classifyFormSequenceStep } from "../packages/core/src/live/companion-executor.js";
import { parseLiveCommand, parseLiveLine } from "../packages/core/src/live/grammar.js";
import { LiveHistory } from "../packages/core/src/live/history.js";
import { LiveSkydiveHost } from "../packages/core/src/live/host.js";
import { LiveLedger } from "../packages/core/src/live/ledger.js";
import { LiveLoop } from "../packages/core/src/live/loop.js";
import {
  buildLiveSystemPrompt,
  fastContinuationTurn,
  resolutionNote,
  SLOW_TOOLS_DESCRIPTION,
} from "../packages/core/src/live/prompts.js";
import {
  checkDangerousPtcCode,
  runPtcCode,
} from "../packages/core/src/live/ptc-runtime.js";
import {
  parseCodeDirective,
  sanitizeSlowPlanForFastGear,
  SlowGear,
} from "../packages/core/src/live/slow-gear.js";
import type {
  LiveActionResult,
  LiveCommand,
  LiveExecutor,
  LiveFrame,
  LiveFrameSource,
  LiveModel,
  LiveSlowCompletion,
} from "../packages/core/src/live/types.js";
import type {
  AxElementEntry,
  HostToCompanionMessage,
} from "../packages/core/src/protocol/types.js";
import { SafetyGate } from "../packages/core/src/safety/safety-gate.js";
import { createInMemoryCompanionTransportPair } from "../packages/core/src/transport/companion-transport.js";

function makeSolidJpeg(fill: number): Uint8Array {
  const encoded = jpegJs.encode(
    { data: Buffer.alloc(16 * 16 * 4, fill), width: 16, height: 16 },
    70,
  );
  return new Uint8Array(
    encoded.data.buffer,
    encoded.data.byteOffset,
    encoded.data.byteLength,
  );
}

describe("Phase 1 M1-2: Extended K2 Form Chunking, ms_since_last_action Header & Hardened PTC run_code", () => {
  const tempDirs: string[] = [];

  afterEach(() => {
    for (const dir of tempDirs.splice(0)) {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });

  // -------------------------------------------------------------------------
  // 1. Extended K2 Deterministic Form Chunking
  // -------------------------------------------------------------------------

  it("validates 2-4 step form sequence transitions via classifyFormSequenceStep", () => {
    const click = parseLiveCommand("click 300 200")!;
    const cmdA = parseLiveCommand("hotkey cmd+a")!;
    const ctrlA = parseLiveCommand("press ctrl+a")!;
    const typeCmd = parseLiveCommand('type "hello world"')!;
    const enterCmd = parseLiveCommand("press Enter")!;
    const tabCmd = parseLiveCommand("press Tab")!;
    const extraClick = parseLiveCommand("click 400 200")!;

    expect(classifyFormSequenceStep(click, "init")).toBe("clicked");
    expect(classifyFormSequenceStep(cmdA, "clicked")).toBe("selected_all");
    expect(classifyFormSequenceStep(ctrlA, "clicked")).toBe("selected_all");
    expect(classifyFormSequenceStep(typeCmd, "selected_all")).toBe("typed");
    expect(classifyFormSequenceStep(typeCmd, "clicked")).toBe("typed");
    expect(classifyFormSequenceStep(enterCmd, "typed")).toBe("submitted");
    expect(classifyFormSequenceStep(tabCmd, "typed")).toBe("submitted");
    expect(classifyFormSequenceStep(extraClick, "submitted")).toBeUndefined();
    expect(classifyFormSequenceStep(extraClick, "clicked")).toBeUndefined();
  });

  it("executes 2-4 step deterministic form sequences and aborts immediately on window_id, focus, modal/sheet, app bundle, display, bounds, or stale AX changes", async () => {
    const makeFormElements = (opts?: {
      readonly windowId?: number | null;
      readonly fieldFocused?: boolean;
      readonly otherFieldFocused?: boolean;
      readonly inDialog?: boolean;
      readonly sheetRole?: boolean;
      readonly shiftX?: number;
      readonly axId?: string;
      readonly value?: string;
    }): AxElementEntry[] => {
      const dx = opts?.shiftX ?? 0;
      const widProp =
        opts?.windowId === null ? {} : { window_id: opts?.windowId ?? 7100 };
      const list: AxElementEntry[] = [
        {
          n: 1,
          role: "AXTextField",
          name: "Search Query",
          ax_identifier: opts?.axId ?? "search-input",
          value: opts?.value ?? "",
          bounds: [200 + dx, 180, 300, 36] as const,
          actions: ["AXPress"],
          ...(opts?.fieldFocused !== undefined
            ? { is_focused_editable: opts.fieldFocused }
            : {}),
          ...(opts?.inDialog ? { in_dialog: true } : {}),
          ...widProp,
        },
        {
          n: 2,
          role: "AXTextField",
          name: "Secondary Field",
          ax_identifier: "secondary-input",
          value: "",
          bounds: [200, 260, 300, 36] as const,
          actions: ["AXPress"],
          ...(opts?.otherFieldFocused ? { is_focused_editable: true } : {}),
          ...widProp,
        },
      ];
      if (opts?.sheetRole) {
        list.push({
          n: 3,
          role: "AXSheet",
          name: "Save Sheet",
          bounds: [150, 120, 400, 300] as const,
          actions: [],
          ...widProp,
        });
      }
      return list;
    };

    type Scenario =
      | "form4_enter"
      | "form4_ctrl_tab"
      | "form2_click_type"
      | "cap_5th"
      | "window_changed"
      | "focus_moved"
      | "focus_lost"
      | "modal_sheet"
      | "bundle_changed"
      | "display_changed"
      | "bounds_shifted"
      | "stale_ax"
      | "missing_window_id";

    let scenario: Scenario = "form4_enter";
    let fastCall = 0;

    const { hostTransport, createCompanionClient } =
      createInMemoryCompanionTransportPair();
    const host = new LiveSkydiveHost({
      transport: hostTransport,
      enableLocalScreenCaptureFallback: false,
      settings: {
        mode: "drive",
        coordinateSpace: "norm1000",
        provider: "openai-compatible",
        modelName: "custom-desktop-vlm",
        baseUrl: "http://127.0.0.1:19999/v1",
      },
      liveModelFactory: () => ({
        lastTtftMs: 10,
        lastUsage: { promptTokens: 120, completionTokens: 20, cachedTokens: 90 },
        lastFinishReason: "stop",
        async *streamFast() {
          await Promise.resolve();
          fastCall += 1;
          if (fastCall === 1) {
            if (scenario === "form4_ctrl_tab") {
              yield 'click 350 198\npress ctrl+a\ntype "quarterly report"\npress Tab\n';
              return;
            }
            if (scenario === "form2_click_type") {
              yield 'click 350 198\ntype "quick query"\n';
              return;
            }
            if (scenario === "cap_5th") {
              yield 'click 350 198\nhotkey cmd+a\ntype "alpha"\npress Enter\nclick 350 198\n';
              return;
            }
            yield 'click 350 198\nhotkey cmd+a\ntype "skydive benchmark"\npress Enter\n';
            return;
          }
          yield 'done "form submitted"\n';
        },
        completeSlow() {
          return Promise.resolve({
            content:
              '{"goal_met": true, "keep_running": false, "next_plan": "", "user_reply": ""}',
            elapsedMs: 5,
          });
        },
        prefill: () => Promise.resolve(),
        detectMaxModelLen: () => Promise.resolve(131_072),
      }),
    });
    host.setProactiveWatchEnabled(false);
    await host.start();
    const companion = createCompanionClient();

    let seq = 1;
    let frameGen = 1;
    let lastDisplayId = 1;
    let dispatchedLines: string[] = [];

    const publishSnapshot = (opts: {
      readonly bundleId?: string;
      readonly pid?: number;
      readonly displayId?: number;
      readonly elements: AxElementEntry[];
    }) => {
      seq += 1;
      const bundle = opts.bundleId ?? "com.google.Chrome";
      const pid = opts.pid ?? 601;
      const displayId = opts.displayId ?? 1;
      if (displayId !== lastDisplayId) {
        frameGen += 1;
        lastDisplayId = displayId;
      }
      companion.sendEnvelope("media.frame.meta", {
        seq,
        frame_gen: frameGen,
        display_id: displayId,
        width: 1000,
        height: 1000,
        scale: 1,
        active_display_rect: [0, 0, 1000, 1000],
        displays: [
          {
            display_id: displayId,
            rect: [0, 0, 1000, 1000],
            scale: 1,
            is_active: true,
          },
        ],
        frontmost_bundle_id: bundle,
        capture_bundle_id: bundle,
        capture_pid: pid,
        cursor: { x: 350, y: 198 },
        capture_monotonic_ms: seq * 100,
      });
      companion.sendBinary(BINARY_KIND_JPEG_VAL, seq * 100, seq, makeSolidJpeg(seq % 250));
      if (opts.elements.length > 0) {
        companion.sendEnvelope("ax.elements", {
          table_id: `ax-form-${String(seq)}`,
          frame_seq: seq,
          target_bundle_id: bundle,
          target_pid: pid,
          truncated: false,
          elements: opts.elements,
        });
      }
    };

    const BINARY_KIND_JPEG_VAL = 1 as const;

    companion.on("message", (env: HostToCompanionMessage) => {
      if (env.type === "computer.commands") {
        const d = env.data;
        if (d.cmds.every((c) => c.verb === "release")) {
          companion.sendEnvelope("computer.command.results", {
            cmd_id: d.cmd_id,
            ok: true,
            status: "succeeded",
            code: "ok",
          });
          return;
        }
        const stepNum = dispatchedLines.length + 1;
        dispatchedLines.push(d.cmds.map((c) => c.line).join(";"));

        if (
          scenario === "form4_enter" ||
          scenario === "form4_ctrl_tab" ||
          scenario === "form2_click_type" ||
          scenario === "cap_5th"
        ) {
          publishSnapshot({
            elements: makeFormElements({
              fieldFocused: true,
              value: stepNum >= 3 ? "updated" : "",
            }),
          });
        } else if (scenario === "window_changed") {
          publishSnapshot({
            elements: makeFormElements({
              fieldFocused: true,
              windowId: stepNum === 2 ? 9999 : 7100,
            }),
          });
        } else if (scenario === "focus_moved") {
          publishSnapshot({
            elements: makeFormElements(
              stepNum === 2
                ? { fieldFocused: false, otherFieldFocused: true }
                : { fieldFocused: true },
            ),
          });
        } else if (scenario === "focus_lost") {
          publishSnapshot({
            elements: makeFormElements(
              stepNum === 2 ? { fieldFocused: false } : { fieldFocused: true },
            ),
          });
        } else if (scenario === "modal_sheet") {
          publishSnapshot({
            elements: makeFormElements({
              fieldFocused: true,
              sheetRole: stepNum === 2,
            }),
          });
        } else if (scenario === "bundle_changed") {
          publishSnapshot({
            bundleId: stepNum === 1 ? "com.apple.TextEdit" : "com.google.Chrome",
            pid: stepNum === 1 ? 808 : 601,
            elements: makeFormElements({ fieldFocused: true }),
          });
        } else if (scenario === "display_changed") {
          publishSnapshot({
            displayId: stepNum === 1 ? 2 : 1,
            elements: makeFormElements({ fieldFocused: true }),
          });
        } else if (scenario === "bounds_shifted") {
          publishSnapshot({
            elements: makeFormElements({
              fieldFocused: true,
              shiftX: stepNum === 1 ? 35 : 0,
            }),
          });
        } else if (scenario === "stale_ax") {
          // Emit NO post-action AX update -> step 2 must fail closed!
        }

        companion.sendEnvelope("computer.command.results", {
          cmd_id: d.cmd_id,
          ok: true,
          status: "succeeded",
          code: "ok",
          completed_monotonic_ms: seq * 100,
          post_state: { settled_frame_seq: seq },
        });
      }
    });

    companion.connect();
    companion.sendEnvelope("auth", {
      token: host.authToken,
      protocol_version: 1,
      protocol_minor: 1,
      app_version: "1.0.0-test",
      pid: 9501,
      capabilities: ["speech_hold_v2", "speech_gate_ts_v1"],
    });

    const resetAndRun = async (nextScenario: Scenario, prompt: string) => {
      scenario = nextScenario;
      fastCall = 0;
      dispatchedLines = [];
      publishSnapshot({
        elements: makeFormElements(
          nextScenario === "missing_window_id" ? { windowId: null } : undefined,
        ),
      });
      await vi.waitFor(() =>
        expect(host.frameRing.latestComplete()?.seq).toBe(seq),
      );
      return await host.runTurn(prompt, { mode: "drive" });
    };

    // 1. 4-step macOS form sequence: click -> hotkey cmd+a -> type -> press Enter
    const res4 = await resetAndRun("form4_enter", "Search skydive benchmark");
    expect(res4.ok).toBe(true);
    expect(dispatchedLines).toEqual([
      "click #1 left",
      "press cmd+a",
      'type "skydive benchmark"',
      "press enter",
    ]);

    // 2. 4-step Windows-style sequence: click -> press ctrl+a -> type -> press Tab
    const resTab = await resetAndRun("form4_ctrl_tab", "Fill field and tab");
    expect(resTab.ok).toBe(true);
    expect(dispatchedLines).toHaveLength(4);

    // 3. 2-step sequence: click -> type
    const res2 = await resetAndRun("form2_click_type", "Type quick query");
    expect(res2.ok).toBe(true);
    expect(dispatchedLines).toHaveLength(2);

    // 4. 5th command after 4-step form sequence is capped at 4
    await resetAndRun("cap_5th", "Do 4 steps max");
    expect(dispatchedLines).toHaveLength(4);

    // 5. Aborts remaining queued steps on window_id change
    await resetAndRun("window_changed", "Window changed mid-form");
    expect(dispatchedLines).toHaveLength(2);

    // 6. Aborts remaining queued steps when focus moves to another field
    await resetAndRun("focus_moved", "Focus moved mid-form");
    expect(dispatchedLines).toHaveLength(2);

    // 7. Aborts remaining queued steps when focus is explicitly lost (is_focused_editable=false)
    await resetAndRun("focus_lost", "Focus lost mid-form");
    expect(dispatchedLines).toHaveLength(2);

    // 8. Aborts remaining queued steps when a modal/AXSheet appears
    await resetAndRun("modal_sheet", "Sheet opened mid-form");
    expect(dispatchedLines).toHaveLength(2);

    // 9. Aborts on frontmost app bundle change after step 1
    await resetAndRun("bundle_changed", "Bundle changed mid-form");
    expect(dispatchedLines).toHaveLength(1);

    // 10. Aborts on display change after step 1
    await resetAndRun("display_changed", "Display changed mid-form");
    expect(dispatchedLines).toHaveLength(1);

    // 11. Aborts when field bounds shift > 2pt
    await resetAndRun("bounds_shifted", "Layout shifted mid-form");
    expect(dispatchedLines).toHaveLength(1);

    // 12. Aborts fail-closed when post-action AX snapshot times out
    await resetAndRun("stale_ax", "Stale AX mid-form");
    expect(dispatchedLines).toHaveLength(1);

    // 13. Falls back to 1 action/turn when target lacks numeric window_id
    await resetAndRun("missing_window_id", "No window_id");
    expect(dispatchedLines).toHaveLength(1);

    companion.close();
    await host.stop("shutdown");
  });

  // -------------------------------------------------------------------------
  // 2. ms_since_last_action Frame Header Injection
  // -------------------------------------------------------------------------

  it("tracks monotonic action finish time in LiveLoop and injects ms_since_last_action into per-turn frame headers without breaking byte-constant system prompts", async () => {
    // Prompt builder unit contracts
    expect(
      resolutionNote({ seq: 4, width: 1280, height: 720 }, "pixels"),
    ).not.toContain("ms_since_last_action");
    expect(
      resolutionNote(
        { seq: 4, width: 1280, height: 720, msSinceLastAction: 187.4 },
        "pixels",
      ),
    ).toContain("frame seq=4, ms_since_last_action=187");
    expect(
      resolutionNote(
        { seq: 4, width: 1280, height: 720, msSinceLastAction: 42 },
        "norm1000",
      ),
    ).toContain("frame seq=4, ms_since_last_action=42. Coordinates are normalized 0..1000");

    const contWithoutMs = fastContinuationTurn({
      ts: 1_700_000_000_000,
      goal: "Save file",
      frame: { seq: 5, width: 1280, height: 720 },
      step: 2,
      maxSteps: 10,
      burst: 2,
      maxBurst: 6,
      previous: [],
    });
    expect(contWithoutMs).not.toContain("ms_since_last_action");

    const contWithMs = fastContinuationTurn({
      ts: 1_700_000_000_000,
      goal: "Save file",
      frame: { seq: 5, width: 1280, height: 720 },
      step: 2,
      maxSteps: 10,
      burst: 2,
      maxBurst: 6,
      previous: [],
      msSinceLastAction: 315,
    });
    expect(contWithMs).toContain("ms_since_last_action=315");

    // LiveLoop end-to-end monotonic tracking & injection
    let monoNow = 10_000;
    let wallNow = 1_700_000_000_000;
    let seq = 1;
    const makeFrame = (): LiveFrame => ({
      seq,
      ts: wallNow,
      jpeg: makeSolidJpeg(seq),
      width: 1280,
      height: 720,
      companionSeq: seq,
      frameGen: 1,
      captureMonotonicMs: monoNow,
    });

    const seenSystemPrompts: string[] = [];
    const seenUserTexts: string[] = [];
    let fastStepNum = 0;

    const model: LiveModel = {
      async *streamFast(messages) {
        fastStepNum += 1;
        const sysContent = messages[0]?.content;
        seenSystemPrompts.push(typeof sysContent === "string" ? sysContent : "");
        const lastUser = [...messages].reverse().find((m) => m.role === "user");
        const txt = Array.isArray(lastUser?.content)
          ? lastUser.content
              .filter((p) => p.type === "text")
              .map((p) => p.text)
              .join("\n")
          : String(lastUser?.content ?? "");
        seenUserTexts.push(txt);
        if (fastStepNum === 1) {
          yield "click 400 300\n";
          return;
        }
        yield 'done "clicked and observed"\n';
      },
      async completeSlow(): Promise<LiveSlowCompletion> {
        return {
          content:
            '{"goal_met":true,"keep_running":false,"next_plan":"","user_reply":""}',
          elapsedMs: 1,
        };
      },
      async prefill() {},
      async detectMaxModelLen() {
        return 131_072;
      },
    };

    const executor: LiveExecutor = {
      beginTask() {},
      async endTask() {},
      async releaseAll() {},
      async execute(cmd: LiveCommand): Promise<LiveActionResult> {
        const startedAt = wallNow;
        monoNow += 40;
        wallNow += 40;
        const finishedAt = wallNow;
        return {
          command: cmd,
          ok: true,
          startedAt,
          finishedAt,
        };
      },
    };

    const frames: LiveFrameSource = {
      latest: () => makeFrame(),
      capture: async () => makeFrame(),
      waitFresh: async () => {
        seq += 1;
        // Advance monotonic clock by 125ms post-action (e.g. animation/capture settle)
        monoNow += 125;
        wallNow += 125;
        return { frame: makeFrame(), fresh: true };
      },
    };

    const loop = new LiveLoop({
      model,
      executor,
      frames,
      os: "macos",
      clock: () => wallNow,
      monotonicClock: () => monoNow,
      params: { postActionSettleMs: 0, postActionFreshTimeoutMs: 50 },
      sleep: async () => {},
    });

    const completed = await loop.submitTask("Click button and verify");
    expect(completed.status).toBe("completed");
    expect(seenSystemPrompts.length).toBe(2);
    // Byte-constant System Prompt preserved across turns!
    expect(seenSystemPrompts[1]).toBe(seenSystemPrompts[0]);
    // Step 1 had no prior action -> no ms_since_last_action header
    expect(seenUserTexts[0]).not.toContain("ms_since_last_action=");
    // Step 2 injects ms_since_last_action=125 from monotonic clock delta
    expect(seenUserTexts[1]).toContain("ms_since_last_action=125");
    expect(loop.msSinceLastAction).toBe(125);

    // Non-macOS prompts must remain clean of macOS leaks
    for (const targetOs of ["windows", "linux", "android"] as const) {
      const p = buildLiveSystemPrompt({ os: targetOs });
      for (const forbidden of ["macOS", "cmd+space", "Freeform", "Preview", "Metal"]) {
        expect(p).not.toContain(forbidden);
      }
      expect(p).toContain("run_code");
    }

    await loop.close();
  });

  // -------------------------------------------------------------------------
  // 3. Hardened PTC `run_code` (`ptc-runtime.ts`, `slow-gear.ts`, `grammar.ts`)
  // -------------------------------------------------------------------------

  it("evaluates deterministic math, JSON, CSV, DOM, and text helpers in isolated ptc-runtime without ambient FS/process globals", async () => {
    const mathRes = await runPtcCode(`
      const rows = csv.parse("item,price,qty\\napple,1.5,4\\nbanana,2.0,3\\ncherry,5.0,1");
      const totals = rows.map((r) => Number(r.price) * Number(r.qty));
      console.log("computed", totals.length);
      return {
        sum: math.sum(totals),
        mean: math.round(math.mean(totals), 2),
        median: math.median(totals),
        summary: dom.summarizeHtml("<html><head><title>Cart</title></head><body><h1>Items</h1><a href='/buy'>Buy</a><button id='go'>Checkout</button></body></html>")
      };
    `);
    expect(mathRes.ok).toBe(true);
    expect(mathRes.error).toBeNull();
    expect(mathRes.logs).toEqual(["computed 3"]);
    expect(mathRes.data).toMatchObject({
      sum: 17,
      mean: 5.67,
      median: 6,
      summary: {
        title: "Cart",
        headings: [{ level: 1, text: "Items" }],
        links: [{ text: "Buy", href: "/buy" }],
        inputs: [{ tag: "button", id: "go", text: "Checkout" }],
      },
    });

    // Blocks ambient process / require / fs / constructor escapes and never throws
    const noGlobals = await runPtcCode(
      `return { hasProcess: typeof process, hasRequire: typeof require, hasFs: typeof fs, hasFetch: typeof fetch };`,
    );
    expect(noGlobals.ok).toBe(true);
    expect(noGlobals.data).toEqual({
      hasProcess: "undefined",
      hasRequire: "undefined",
      hasFs: "undefined",
      hasFetch: "undefined",
    });

    const ctorEscape = await runPtcCode(
      `return ({}).constructor.constructor("return process")();`,
    );
    expect(ctorEscape.ok).toBe(false);
    expect(ctorEscape.data).toBeNull();
    expect(ctorEscape.error).toBeTruthy();

    const helperCtorEscape = await runPtcCode(
      `return math.sum.constructor("return process")();`,
    );
    expect(helperCtorEscape.ok).toBe(false);
    expect(helperCtorEscape.data).toBeNull();
    expect(helperCtorEscape.error).toBeTruthy();

    // Infinite loop timeout returns structured { ok: false, data: null, error } without throwing
    const timedOut = await runPtcCode(`while (true) {}`, { timeoutMs: 80 });
    expect(timedOut.ok).toBe(false);
    expect(timedOut.data).toBeNull();
    expect(timedOut.timedOut).toBe(true);
    expect(timedOut.error).toMatch(/timed out/i);

    // Heap OOM in worker isolate is contained cleanly without crashing host process
    const oom = await runPtcCode(
      `const a = []; while (true) a.push(new Array(200000).fill("x"));`,
      { timeoutMs: 1500, maxOldGenMb: 32 },
    );
    expect(oom.ok).toBe(false);
    expect(oom.data).toBeNull();
    expect(oom.error).toBeTruthy();

    // Preflight blocks explicit process/child_process escapes
    expect(checkDangerousPtcCode("require('child_process').execSync('id')")).toBeTruthy();
  });

  it("gates optional PTC fs.readText through SafetyGate + workspace confinement and blocks sensitive secrets", async () => {
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "skydive-ptc-"));
    tempDirs.push(tmpDir);
    fs.writeFileSync(path.join(tmpDir, "metrics.csv"), "k,v\na,10\nb,20\n");
    fs.writeFileSync(path.join(tmpDir, ".env"), "API_KEY=secret123\n");

    const okRead = await runPtcCode(
      `const raw = await fs.readText("metrics.csv"); return csv.summarize(raw);`,
      { allowedReadRoot: tmpDir, useWorker: true },
    );
    expect(okRead.ok).toBe(true);
    expect(okRead.data).toMatchObject({
      rowCount: 2,
      numericStats: { v: { sum: 30, mean: 15 } },
    });

    const blockedEnv = await runPtcCode(
      `return await fs.readText(".env");`,
      { allowedReadRoot: tmpDir, useWorker: true },
    );
    expect(blockedEnv.ok).toBe(false);
    expect(blockedEnv.error).toContain("safety_blocked");

    const blockedTraversal = await runPtcCode(
      `return await fs.readText("../etc/passwd");`,
      { allowedReadRoot: tmpDir, useWorker: true },
    );
    expect(blockedTraversal.ok).toBe(false);
    expect(blockedTraversal.error).toContain("safety_blocked");

    // In-process VM mode must also enforce identical fs.readText + confinement
    const vmOkRead = await runPtcCode(
      `return await fs.readText("metrics.csv");`,
      { allowedReadRoot: tmpDir, useWorker: false },
    );
    expect(vmOkRead.ok).toBe(true);
    expect(vmOkRead.data).toContain("a,10");
  });

  it("blocks outer-realm constructor escapes across Promise, rejected Error, async function, fs.readText, and input in both worker and VM modes", async () => {
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "skydive-ptc-vm-"));
    tempDirs.push(tmpDir);
    fs.writeFileSync(path.join(tmpDir, "ok.txt"), "hello\n");

    for (const useWorker of [true, false]) {
      const promiseEscape = await runPtcCode(
        `
          const p = fs.readText("ok.txt");
          return p.constructor.constructor("return process")();
        `,
        { allowedReadRoot: tmpDir, useWorker },
      );
      expect(promiseEscape.ok).toBe(false);
      expect(promiseEscape.data).toBeNull();
      expect(promiseEscape.error).toMatch(/disallowed/i);

      const errorEscape = await runPtcCode(
        `
          try {
            await fs.readText("missing.txt");
          } catch (err) {
            return err.constructor.constructor("return process")();
          }
        `,
        { allowedReadRoot: tmpDir, useWorker },
      );
      expect(errorEscape.ok).toBe(false);
      expect(errorEscape.data).toBeNull();
      expect(errorEscape.error).toMatch(/disallowed/i);

      const asyncEscape = await runPtcCode(
        `return (async () => {}).constructor("return process")();`,
        { allowedReadRoot: tmpDir, useWorker },
      );
      expect(asyncEscape.ok).toBe(false);
      expect(asyncEscape.data).toBeNull();
      expect(asyncEscape.error).toMatch(/disallowed/i);

      const fsFnEscape = await runPtcCode(
        `return fs.readText.constructor("return process")();`,
        { allowedReadRoot: tmpDir, useWorker },
      );
      expect(fsFnEscape.ok).toBe(false);
      expect(fsFnEscape.data).toBeNull();
      expect(fsFnEscape.error).toMatch(/disallowed/i);

      const inputEscape = await runPtcCode(
        `return input.constructor.constructor("return process")();`,
        { allowedReadRoot: tmpDir, input: { nested: [1, 2, 3] }, useWorker },
      );
      expect(inputEscape.ok).toBe(false);
      expect(inputEscape.data).toBeNull();
      expect(inputEscape.error).toMatch(/disallowed/i);

      const noHostBridgeGlobal = await runPtcCode(
        `return { hasCb: typeof __fsReadTextCb, hasBridge: typeof __fsBridgeFn, hasHostRead: typeof __hostReadText };`,
        { allowedReadRoot: tmpDir, useWorker },
      );
      expect(noHostBridgeGlobal.ok).toBe(true);
      expect(noHostBridgeGlobal.data).toEqual({
        hasCb: "undefined",
        hasBridge: "undefined",
        hasHostRead: "undefined",
      });
    }
  });

  it("keeps run_code code-exclusive to Arbiter (SlowGear), strips leaked run_code from Fast plans, and enforces SafetyGate on both run_shell and run_code", async () => {
    // 1. Fast/Reflex grammar rejects run_code (code-exclusive to Arbiter)
    expect(parseLiveLine("run_code 1 + 1")).toEqual({
      type: "error",
      error: { raw: "run_code 1 + 1", reason: "unknown_verb" },
    });
    expect(SLOW_TOOLS_DESCRIPTION).toContain("run_code");

    // 2. parseCodeDirective & sanitizeSlowPlanForFastGear strip leaked blocks
    const fencedPlan = [
      "run_code ```js",
      "const xs = [2, 4, 6];",
      "return math.sum(xs);",
      "```",
    ].join("\n");
    expect(parseCodeDirective(fencedPlan)).toBe(
      "const xs = [2, 4, 6];\nreturn math.sum(xs);",
    );
    expect(sanitizeSlowPlanForFastGear(fencedPlan)).not.toContain("run_code");
    expect(sanitizeSlowPlanForFastGear(fencedPlan)).not.toContain("math.sum");

    // 3. SlowGear executes run_code probe round and receives structured { ok, data, error }
    const ledger = new LiveLedger({ systemPrompt: "sys", clock: () => 1_000 });
    const history = new LiveHistory({ clock: () => 1_000 });
    const slowPrompts: string[] = [];
    let round = 0;

    const model: LiveModel = {
      async *streamFast() {
        yield "noop\n";
      },
      async completeSlow(messages): Promise<LiveSlowCompletion> {
        round += 1;
        const lastUser = [...messages].reverse().find((m) => m.role === "user");
        const txt =
          typeof lastUser?.content === "string"
            ? lastUser.content
            : (lastUser?.content ?? [])
                .filter((p) => p.type === "text")
                .map((p) => p.text)
                .join("\n");
        slowPrompts.push(txt);
        if (round === 1) {
          return {
            content: JSON.stringify({
              goal_met: false,
              keep_running: true,
              next_plan:
                'run_code const rows = csv.parse("x,y\\n2,10\\n4,20"); return { total: math.sum(rows.map(r => Number(r.y))) };',
              user_reply: "",
            }),
            elapsedMs: 1,
          };
        }
        if (round === 2) {
          // Trigger runtime error -> returns structured { ok: false, data: null, error } without throwing
          return {
            content: JSON.stringify({
              goal_met: false,
              keep_running: true,
              next_plan: "run_code throw new Error('bad_expr')",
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
            user_reply: "Total is 30.",
          }),
          elapsedMs: 1,
        };
      },
      async prefill() {},
      async detectMaxModelLen() {
        return 131_072;
      },
    };

    const slowGear = new SlowGear({
      model,
      ledger,
      history,
      clock: () => 1_000,
    });

    const reflectOut = await slowGear.reflect({
      goal: "Sum CSV values",
      step: 1,
      maxSteps: 10,
      executed: [],
      warnings: [],
      signal: new AbortController().signal,
    });

    expect(reflectOut.toolRounds).toBe(2);
    expect(reflectOut.decision.taskCompleted).toBe(true);
    expect(reflectOut.decision.userReply).toBe("Total is 30.");

    const round2Payload = JSON.parse(
      slowPrompts[1]!
        .split("Probe output:\n")[1]!
        .split('\nReply with ONLY')[0]!,
    ) as { ok: boolean; data: { total: number }; error: string | null };
    expect(round2Payload.ok).toBe(true);
    expect(round2Payload.data).toEqual({ total: 30 });
    expect(round2Payload.error).toBeNull();

    const round3Payload = JSON.parse(
      slowPrompts[2]!
        .split("Probe output:\n")[1]!
        .split('\nReply with ONLY')[0]!,
    ) as { ok: boolean; data: unknown; error: string | null };
    expect(round3Payload.ok).toBe(false);
    expect(round3Payload.data).toBeNull();
    expect(round3Payload.error).toContain("bad_expr");

    // 4. SafetyGate blocks both dangerous run_shell and policy-blocked run_code
    const denyAllGate = new SafetyGate({
      fastDecider: {
        async decide() {
          return {
            score0to4: 4,
            risk: 1,
            reason: "policy_denied_by_test_gate",
            source: "heuristic",
          };
        },
      },
    });

    const shellRunnerSpy = vi.fn(async () => ({
      ok: true,
      summary: "should not execute",
    }));
    const gatedPrompts: string[] = [];
    let gatedRound = 0;

    const gatedGear = new SlowGear({
      model: {
        async *streamFast() {
          yield "noop\n";
        },
        async completeSlow(messages): Promise<LiveSlowCompletion> {
          gatedRound += 1;
          const lastUser = [...messages].reverse().find((m) => m.role === "user");
          const txt =
            typeof lastUser?.content === "string"
              ? lastUser.content
              : (lastUser?.content ?? [])
                  .filter((p) => p.type === "text")
                  .map((p) => p.text)
                  .join("\n");
          gatedPrompts.push(txt);
          if (gatedRound === 1) {
            return {
              content: JSON.stringify({
                goal_met: false,
                keep_running: true,
                next_plan: "run_shell echo hello",
                user_reply: "",
              }),
              elapsedMs: 1,
            };
          }
          if (gatedRound === 2) {
            return {
              content: JSON.stringify({
                goal_met: false,
                keep_running: true,
                next_plan: "run_code 1 + 1",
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
      ledger: new LiveLedger({ systemPrompt: "sys", clock: () => 1_000 }),
      history: new LiveHistory({ clock: () => 1_000 }),
      safetyGate: denyAllGate,
      shellRunner: shellRunnerSpy,
      clock: () => 1_000,
    });

    await gatedGear.reflect({
      goal: "Verify SafetyGate on run_shell and run_code",
      step: 1,
      maxSteps: 10,
      executed: [],
      warnings: [],
      signal: new AbortController().signal,
    });

    expect(shellRunnerSpy).not.toHaveBeenCalled();
    expect(gatedPrompts[1]).toContain("safety_blocked:policy_denied_by_test_gate");
    expect(gatedPrompts[2]).toContain("safety_blocked:policy_denied_by_test_gate");
  });
});
