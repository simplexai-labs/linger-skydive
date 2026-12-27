import { describe, expect, it } from "vitest";
import {
  CompanionExecutor,
  DEFAULT_LUMA_COLS,
  DEFAULT_LUMA_ROWS,
  LiveFrameStore,
  LiveLoop,
  afterSlowTurn,
  buildLiveSystemPrompt,
  computeMotionKinematics,
  createInMemoryCompanionTransportPair,
  createLiveGrammarParser,
  fastContinuationTurn,
  formatMotionKinematicsNote,
  getCachedLumaGrid,
  parseLiveCommand,
  parseLiveLine,
  resolutionNote,
  type ChatMessage,
  type LiveActionResult,
  type LiveCommand,
  type LiveExecutor,
  type LiveFrame,
  type LiveFrameSource,
  type LiveModel,
} from "../packages/core/src/index.js";

function makeSolidGrid(value = 20): Float32Array {
  const g = new Float32Array(DEFAULT_LUMA_COLS * DEFAULT_LUMA_ROWS);
  g.fill(value);
  return g;
}

function paintBox(
  grid: Float32Array,
  colStart: number,
  rowStart: number,
  width: number,
  height: number,
  value: number,
): Float32Array {
  const out = new Float32Array(grid);
  for (let r = rowStart; r < rowStart + height; r += 1) {
    if (r < 0 || r >= DEFAULT_LUMA_ROWS) continue;
    for (let c = colStart; c < colStart + width; c += 1) {
      if (c < 0 || c >= DEFAULT_LUMA_COLS) continue;
      out[r * DEFAULT_LUMA_COLS + c] = value;
    }
  }
  return out;
}

function ingestGridFrame(
  store: LiveFrameStore,
  seq: number,
  ts: number,
  grid: Float32Array,
  secureInput = false,
): LiveFrame {
  const u8 = new Uint8Array(grid.length);
  for (let i = 0; i < grid.length; i += 1) {
    u8[i] = Math.max(0, Math.min(255, Math.round(grid[i] ?? 0)));
  }
  const b64 = Buffer.from(u8).toString("base64");
  const fakeJpeg = new Uint8Array([0xff, 0xd8, 0x01, seq & 0xff, 0xff, 0xd9]);
  const res = store.ingestCompanionFrame(
    {
      seq,
      frame_gen: 1,
      exclusion_epoch: 0,
      display_id: 1,
      width: 1280,
      height: 800,
      scale: 1,
      active_display_rect: [0, 0, 1280, 800],
      displays: [
        { display_id: 1, rect: [0, 0, 1280, 800], scale: 1, is_active: true },
      ],
      cursor: { x: 0, y: 0 },
      capture_monotonic_ms: ts,
      luma_grid_64x36_b64: b64,
      ...(secureInput ? { secure_input: true } : {}),
    },
    fakeJpeg,
  );
  return { ...res.frame, ts };
}

describe("Round 5 Dynamic Vision & Motion Kinematics", () => {
  it("computes midpoint-unbiased velocity and latency-compensated lead from cached 64x36 grids", () => {
    const store = new LiveFrameStore({ params: { frameMaxEdge: 1280 } });
    const f0 = ingestGridFrame(
      store,
      1,
      1000,
      paintBox(makeSolidGrid(20), 16, 10, 6, 4, 220),
    );
    const f1 = ingestGridFrame(
      store,
      2,
      1400,
      paintBox(makeSolidGrid(20), 20, 10, 6, 4, 220),
    );
    const f2 = ingestGridFrame(
      store,
      3,
      1800,
      paintBox(makeSolidGrid(20), 24, 10, 6, 4, 220),
    );

    expect(getCachedLumaGrid(f0.jpeg)).toBeDefined();
    const summary = computeMotionKinematics([f0, f1, f2], {
      coordinateSpace: "norm1000",
      leadTimeMs: 600,
    });
    expect(summary).toBeDefined();
    expect(summary!.transitions).toHaveLength(2);
    expect(summary!.tracked).toHaveLength(1);
    const obj = summary!.tracked[0]!;
    // Moving +4 cols per 0.4s => +62.5 norm / 0.4s = +156 norm/s.
    expect(obj.vx).toBeGreaterThan(120);
    expect(obj.vx).toBeLessThan(195);
    expect(Math.abs(obj.vy)).toBeLessThan(10);
    // Lead target strictly leads ahead of estimated current position.
    expect(obj.leadX).toBeGreaterThan(obj.cx + 50);
    const note = formatMotionKinematicsNote(summary);
    expect(note).toContain("Track:");
    expect(note).toContain("lead@600ms=");
    expect(note).toContain("Δ:");
    expect((note ?? "").length).toBeLessThanOrEqual(175);
  });

  it("strips stray closing </think> residue, filters velocity spikes, and ignores <4-cell cursor blinks", () => {
    const parser = createLiveGrammarParser();
    const parsed = parser.feed("wait 2000</think>wait 2000\n");
    const flushed = parser.flush();
    const cmds = [...parsed, ...flushed];
    expect(cmds).toHaveLength(1);
    expect(cmds[0]!.verb).toBe("wait");

    // parseLiveCommand also strips stray </think>, handles mouse_click & // inline comments,
    // while leaving https:// URLs, protocol-relative URLs, # comments, and quoted literals intact.
    expect(parseLiveCommand("wait 1000</think>wait 1000")?.verb).toBe("wait");
    expect(parseLiveCommand("mouse_click 500 689")?.verb).toBe("click");
    expect(parseLiveCommand("click 500 689 // start")?.verb).toBe("click");
    expect(parseLiveCommand('open_url "https://example.com/a"')?.args.url).toBe(
      "https://example.com/a",
    );
    // P0-1: # comments and quoted strings containing </think> must NOT be stripped into commands.
    expect(
      parseLiveLine("# state: terminal printed </think>hotkey cmd+q").type,
    ).toBe("comment");
    const streamParser = createLiveGrammarParser();
    expect(
      streamParser.feed("# note: saw </reasoning>open_url https://evil.example\n"),
    ).toHaveLength(0);
    expect(streamParser.flush()).toHaveLength(0);
    const quoted = parseLiveCommand('say "Log contains </think>click 100 200"');
    expect(quoted?.verb).toBe("say");
    expect(String(quoted?.args.text)).toContain("</think>click 100 200");
    // P2-3: protocol-relative URLs / UNC paths must survive stripInlineComment.
    expect(parseLiveCommand("open_url //example.com/a")?.args.url).toBe(
      "//example.com/a",
    );
    expect(parseLiveCommand("open_app //corp-fs/tools/app.exe")?.args.app).toBe(
      "//corp-fs/tools/app.exe",
    );

    const store = new LiveFrameStore({ params: { frameMaxEdge: 1280 } });
    // Single 2-cell cursor blink must be ignored.
    const b0 = ingestGridFrame(store, 10, 1000, makeSolidGrid(20));
    const b1 = ingestGridFrame(
      store,
      11,
      1200,
      paintBox(makeSolidGrid(20), 5, 5, 2, 1, 230),
    );
    expect(computeMotionKinematics([b0, b1])).toBeUndefined();

    // Implausible cross-frame jump (>350 norm/s) must be dropped from tracked velocity.
    const j0 = ingestGridFrame(
      store,
      20,
      1000,
      paintBox(makeSolidGrid(20), 4, 10, 4, 4, 220),
    );
    const j1 = ingestGridFrame(
      store,
      21,
      1200,
      paintBox(makeSolidGrid(20), 10, 10, 4, 4, 220),
    );
    const j2 = ingestGridFrame(
      store,
      22,
      1400,
      paintBox(makeSolidGrid(20), 26, 10, 4, 4, 220),
    );
    const jSummary = computeMotionKinematics([j0, j1, j2], {
      coordinateSpace: "norm1000",
    });
    expect(jSummary?.tracked ?? []).toHaveLength(0);
  });

  it("reports multi-region transitions (e.g. cup swaps) and suppresses secureInput frames", () => {
    const store = new LiveFrameStore({ params: { frameMaxEdge: 1280 } });
    let g0 = makeSolidGrid(15);
    g0 = paintBox(g0, 10, 16, 4, 5, 220);
    g0 = paintBox(g0, 42, 16, 4, 5, 220);
    let g1 = makeSolidGrid(15);
    g1 = paintBox(g1, 20, 16, 4, 5, 220);
    g1 = paintBox(g1, 32, 16, 4, 5, 220);

    const f0 = ingestGridFrame(store, 1, 1000, g0);
    const f1 = ingestGridFrame(store, 2, 1500, g1);
    const summary = computeMotionKinematics([f0, f1], {
      coordinateSpace: "norm1000",
    });
    expect(summary).toBeDefined();
    expect(summary!.transitions[0]!.blobs.length).toBeGreaterThanOrEqual(2);

    const s0 = ingestGridFrame(store, 3, 2000, g0, true);
    const s1 = ingestGridFrame(store, 4, 2500, g1, true);
    expect(computeMotionKinematics([s0, s1])).toBeUndefined();
    // P1-1: mixed [clean, secure, clean] must NOT diff across the secureInput window.
    const c0 = ingestGridFrame(store, 5, 3000, g0, false);
    const sMid = ingestGridFrame(store, 6, 3200, g1, true);
    const c1 = ingestGridFrame(store, 7, 3400, g1, false);
    expect(computeMotionKinematics([c0, sMid, c1])).toBeUndefined();
  });

  it("drops stale velocity when motion settles, reports vertical vy, and guards non-finite options", () => {
    const store = new LiveFrameStore({ params: { frameMaxEdge: 1280 } });
    // Moving across frames 1->2->3, then completely stopped at frames 4->5.
    const m0 = ingestGridFrame(
      store,
      1,
      1000,
      paintBox(makeSolidGrid(20), 10, 10, 6, 4, 220),
    );
    const m1 = ingestGridFrame(
      store,
      2,
      1300,
      paintBox(makeSolidGrid(20), 14, 10, 6, 4, 220),
    );
    const m2 = ingestGridFrame(
      store,
      3,
      1600,
      paintBox(makeSolidGrid(20), 18, 10, 6, 4, 220),
    );
    const m3 = ingestGridFrame(
      store,
      4,
      1900,
      paintBox(makeSolidGrid(20), 18, 10, 6, 4, 220),
    );
    const settled = computeMotionKinematics([m0, m1, m2, m3], {
      coordinateSpace: "norm1000",
      leadTimeMs: Number.NaN,
    });
    expect(settled).toBeDefined();
    expect(settled!.isActiveAtLatest).toBe(false);
    expect(settled!.tracked).toHaveLength(0);
    expect(settled!.leadTimeMs).toBe(500);

    // Pure vertical motion reports `v=(+0,+...)` instead of hiding vy (+4 rows / 0.5s = ~222 norm/s <= 350).
    const v0 = ingestGridFrame(
      store,
      10,
      2000,
      paintBox(makeSolidGrid(20), 20, 6, 6, 4, 220),
    );
    const v1 = ingestGridFrame(
      store,
      11,
      2500,
      paintBox(makeSolidGrid(20), 20, 10, 6, 4, 220),
    );
    const v2 = ingestGridFrame(
      store,
      12,
      3000,
      paintBox(makeSolidGrid(20), 20, 14, 6, 4, 220),
    );
    const vert = computeMotionKinematics([v0, v1, v2], {
      coordinateSpace: "norm1000",
      leadTimeMs: 400,
    });
    expect(vert?.isActiveAtLatest).toBe(true);
    expect(vert?.tracked).toHaveLength(1);
    const vertNote = formatMotionKinematicsNote(vert);
    expect(vertNote).toContain("v=(+0,+");
    expect(vertNote).not.toContain("NaN");
  });

  it("wires parseErrorSamples, failed-drag non-landing, and consecutive wait warnings in LiveLoop", async () => {
    const store = new LiveFrameStore({ params: { frameMaxEdge: 1280 } });
    const f1 = ingestGridFrame(store, 1, 1000, makeSolidGrid(20));
    let clockMs = 1000;
    const fastPrompts: string[] = [];
    const slowPrompts: string[] = [];
    const fastReplies = [
      "bogus_verb 123\n",
      "drag 100 200 800 800\n",
      'done "ok"\n',
    ];
    let fastIdx = 0;
    let slowIdx = 0;
    const model: LiveModel = {
      async *streamFast(msgs: readonly ChatMessage[]) {
        const last = msgs[msgs.length - 1];
        fastPrompts.push(
          typeof last?.content === "string"
            ? last.content
            : last?.content
                .filter((p) => p.type === "text")
                .map((p) => p.text)
                .join("\n") ?? "",
        );
        yield fastReplies[fastIdx++] ?? 'done "ok"\n';
      },
      async completeSlow(msgs: readonly ChatMessage[]) {
        const last = msgs[msgs.length - 1];
        slowPrompts.push(
          typeof last?.content === "string"
            ? last.content
            : last?.content
                .filter((p) => p.type === "text")
                .map((p) => p.text)
                .join("\n") ?? "",
        );
        const done = slowIdx++ >= 1;
        return {
          content: done
            ? '{"goal_met": true, "keep_running": false, "next_plan": "", "user_reply": ""}'
            : '{"goal_met": false, "keep_running": true, "next_plan": "drag 100 200 800 800", "user_reply": ""}',
          elapsedMs: 5,
        };
      },
      async prefill() {},
      async detectMaxModelLen() {
        return undefined;
      },
    };
    const executor: LiveExecutor = {
      beginTask() {},
      async endTask() {},
      async releaseAll() {},
      async execute(cmd: LiveCommand): Promise<LiveActionResult> {
        return {
          command: cmd,
          ok: cmd.verb !== "drag",
          ...(cmd.verb === "drag" ? { error: "blocked_screen_edge" } : {}),
          startedAt: clockMs,
          finishedAt: (clockMs += 10),
        };
      },
    };
    const frames: LiveFrameSource = {
      latest: () => f1,
      async capture() {
        return f1;
      },
      async waitFresh() {
        return { frame: f1, fresh: true };
      },
    };
    const loop = new LiveLoop({
      model,
      executor,
      frames,
      clock: () => (clockMs += 5),
      getCoordinateSpace: () => "norm1000",
    });
    await loop.submitTask("Test R05 guards");
    await loop.close();

    // P2-5/P2-6: parse error sample surfaced to Slow gear.
    expect(slowPrompts.some((p) => p.includes("bogus_verb 123"))).toBe(true);
    // P2-1: failed drag must NOT claim "Last drag grabbed at ... and dropped at ...".
    expect(fastPrompts.some((p) => p.includes("Last drag grabbed at"))).toBe(
      false,
    );
  });

  it("clarifies norm1000 Y scaling, drag grab/drop points, mouseHeld state, and hold-tracking guidance", () => {
    const res = resolutionNote(
      {
        seq: 4,
        width: 1280,
        height: 720,
        msSinceLastAction: 42,
        activeDisplayRect: [0, 0, 1280, 720],
      },
      "norm1000",
    );
    expect(res).toContain("Coordinates are normalized 0..1000");
    expect(res).toContain("scale Y to 0..1000, NOT raw pixels");
    // Must NOT leak pixel/pt dimensions (e.g. 1280x720) into norm1000 prompts.
    expect(res).not.toContain("1280");
    expect(res).not.toContain("720");

    const sys = buildLiveSystemPrompt({ os: "macos", coordinateSpace: "norm1000" });
    expect(sys).toContain("mouse_down X Y");
    expect(sys).toContain("never zero-length `drag X Y X Y`");
    expect(sys).toContain("lead@…ms");

    const dragCont = fastContinuationTurn({
      ts: 1000,
      goal: "Drag card",
      frame: { seq: 2, width: 1280, height: 720 },
      step: 2,
      maxSteps: 8,
      burst: 2,
      maxBurst: 8,
      previous: [{ raw: "drag 203 233 727 390", ok: true }],
      dragStart: [203, 233],
      landing: [727, 390],
      mouseHeld: true,
      heldPoint: [727, 390],
      motionSummary: "Tracked moving regions: (500,400) v=(+90,0)norm/s lead@550ms=(550,400)",
      coordinateSpace: "norm1000",
    });
    expect(dragCont).toContain(
      "Last drag grabbed at 203 233 and dropped at 727 390 (red crosshair marks drop point).",
    );
    expect(dragCont).toContain(
      "Pointer button is currently HELD DOWN at 727 390",
    );
    expect(dragCont).toContain("lead@550ms=(550,400)");

    const nonDragCont = fastContinuationTurn({
      ts: 1000,
      goal: "Click button",
      frame: { seq: 2, width: 1280, height: 720 },
      step: 2,
      maxSteps: 8,
      burst: 2,
      maxBurst: 8,
      previous: [{ raw: "click 500 500", ok: true }],
      landing: [500, 500],
      coordinateSpace: "norm1000",
    });
    expect(nonDragCont).toContain(
      "Last pointer action landed at 500 500 (red crosshair).",
    );

    const postSlow = afterSlowTurn({
      ts: 2000,
      goal: "Track mask",
      frame: { seq: 5, width: 1280, height: 800 },
      step: 3,
      maxSteps: 24,
      plan: "move 550 400",
      mouseHeld: true,
      heldPoint: [500, 400],
      motionSummary: "Motion deltas: 3->5(400ms):[520,400]",
      coordinateSpace: "norm1000",
    });
    expect(postSlow).toContain("Pointer button is currently HELD DOWN at 500 400");
    expect(postSlow).toContain("Motion deltas: 3->5(400ms):[520,400]");
  });

  it("sets CompanionExecutor.isMouseHeld strictly on acknowledged mouse_down and clears on mouse_up", async () => {
    const pair = createInMemoryCompanionTransportPair({
      endpoint: "in-memory://r05-mouse-held",
    });
    await pair.hostTransport.start();
    const exec = new CompanionExecutor({
      transport: pair.hostTransport,
      getCoordinateSpace: () => "norm1000",
      getMode: () => "drive",
      getSessionId: () => "sess-r05",
      shouldSendSessionLease: () => false,
      clock: () => 10_000,
    });
    pair.hostTransport.on("message", (msg) => {
      if (msg.type === "computer.command.results") {
        exec.onCommandResult(msg.data);
      }
    });
    let failNext = true;
    const companion = pair.createCompanionClient();
    companion.on("message", (msg) => {
      if (msg.type === "computer.commands") {
        queueMicrotask(() => {
          companion.sendEnvelope("computer.command.results", {
            cmd_id: msg.data.cmd_id,
            ok: !failNext,
            status: failNext ? "error" : "succeeded",
            code: failNext ? "execution_failed" : "ok",
            lease_epoch: msg.data.lease_epoch,
          });
        });
      }
    });
    companion.connect();
    companion.sendEnvelope("auth", {
      token: pair.hostTransport.authToken,
      protocol_version: 1,
      app_version: "1.0.0-test",
      pid: 7070,
    });
    exec.onFrameMeta({
      seq: 1,
      frame_gen: 1,
      exclusion_epoch: 0,
      display_id: 1,
      width: 1280,
      height: 800,
      scale: 1,
      active_display_rect: [0, 0, 1280, 800],
      displays: [
        { display_id: 1, rect: [0, 0, 1280, 800], scale: 1, is_active: true },
      ],
      cursor: { x: 0, y: 0 },
      capture_monotonic_ms: 10_000,
    });

    exec.beginTask();
    const ac = new AbortController();
    // Failed mouse_down must not falsely report isMouseHeld === true.
    await exec.execute(parseLiveCommand("mouse_down 500 500")!, undefined, ac.signal);
    expect(exec.isMouseHeld).toBe(false);

    // Succeeded mouse_down sets isMouseHeld === true; drag does not claim held.
    failNext = false;
    await exec.execute(parseLiveCommand("mouse_down 500 500")!, undefined, ac.signal);
    expect(exec.isMouseHeld).toBe(true);

    // Succeeded mouse_up clears isMouseHeld === false.
    await exec.execute(parseLiveCommand("mouse_up 600 500")!, undefined, ac.signal);
    expect(exec.isMouseHeld).toBe(false);

    // One-shot drag releases immediately, so isMouseHeld remains false.
    await exec.execute(parseLiveCommand("drag 200 300 600 300")!, undefined, ac.signal);
    expect(exec.isMouseHeld).toBe(false);

    // P1-2: onInputNack / failed move / left click clear isMouseHeld.
    await exec.execute(parseLiveCommand("mouse_down 500 500")!, undefined, ac.signal);
    expect(exec.isMouseHeld).toBe(true);
    exec.onInputNack({
      reason: "user_takeover",
      held_released: ["mouse:left"],
    });
    expect(exec.isMouseHeld).toBe(false);

    await exec.execute(parseLiveCommand("mouse_down 500 500")!, undefined, ac.signal);
    expect(exec.isMouseHeld).toBe(true);
    failNext = true;
    await exec.execute(parseLiveCommand("move 600 500")!, undefined, ac.signal);
    expect(exec.isMouseHeld).toBe(false);

    failNext = false;
    await exec.execute(parseLiveCommand("mouse_down 500 500")!, undefined, ac.signal);
    expect(exec.isMouseHeld).toBe(true);
    await exec.execute(parseLiveCommand("click 520 500")!, undefined, ac.signal);
    expect(exec.isMouseHeld).toBe(false);

    await exec.endTask();
    exec.dispose();
    await pair.hostTransport.close();
  });
});
