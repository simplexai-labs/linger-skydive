import { readdirSync, readFileSync } from "node:fs";
import path from "node:path";
import { describe, expect, it, vi } from "vitest";
import {
  BINARY_KIND_JPEG,
  FakeModelAdapter,
  SkydiveControlClient,
  SkydiveEngine,
  type HostToCompanionMessage,
} from "../packages/core/src/index.js";
import { runDemo, runDoctor } from "../packages/cli/src/commands.js";

function collectTsFiles(dir: string): string[] {
  const results: string[] = [];
  for (const entry of readdirSync(dir, { withFileTypes: true })) {
    const full = path.join(dir, entry.name);
    if (entry.isDirectory()) {
      results.push(...collectTsFiles(full));
    } else if (entry.name.endsWith(".ts")) {
      results.push(full);
    }
  }
  return results;
}

describe("SkydiveEngine E2E, invariants, and CLI checks", () => {
  it("contains zero process.env reads and zero CJK ideographs inside packages/core/src", () => {
    const coreFiles = collectTsFiles(
      path.resolve(import.meta.dirname, "../packages/core/src"),
    );
    expect(coreFiles.length).toBeGreaterThan(0);
    for (const file of coreFiles) {
      const content = readFileSync(file, "utf8");
      expect(content).not.toMatch(/process\.env\b/);
      expect(content).not.toMatch(/[\u4e00-\u9fff]/);
    }
  });

  it("pauses turn timeout during confirm.request and auto-cancels on stale_display_frame", async () => {
    const engine = new SkydiveEngine({
      turnTimeoutMs: 120,
      settings: { mode: "drive", provider: "fake" },
      modelAdapter: new FakeModelAdapter({
        scriptedLines: ["press cmd+delete", "click 500 500 left"],
      }),
    });
    const socketPath = await engine.start();
    const client = new SkydiveControlClient({
      socketPath,
      authToken: engine.authToken,
      capabilities: ["safety_guardian_v1"],
    });
    const messages: HostToCompanionMessage[] = [];
    client.on("message", (msg) => messages.push(msg));

    try {
      await client.connect(true);
      // The scripted companion represents an authorized desktop.
      client.sendJson("permissions.status", {
        screen_recording: "granted",
        accessibility: "granted",
        microphone: "denied",
        relaunch_required: false,
      });
      await new Promise((r) => setTimeout(r, 20));

      // Seed frame_gen = 1
      client.sendJson("media.frame.meta", {
        seq: 1,
        frame_gen: 1,
        display_id: 1,
        width: 1440,
        height: 900,
        scale: 2,
        active_display_rect: [0, 0, 1440, 900],
        displays: [],
        frontmost_bundle_id: "com.example.target",
        cursor: { x: 10, y: 10 },
      });
      await new Promise((r) => setTimeout(r, 20));

      const turnPromise = engine.runTurn("confirm delete");
      await new Promise((r) => setTimeout(r, 50));

      // While awaiting confirm, turn timeout must be paused (> 120ms without expiring)
      expect(engine.planner.hasPendingConfirm).toBe(true);
      expect(engine.planner.isTurnTimeoutPaused).toBe(true);

      await new Promise((r) => setTimeout(r, 110));
      expect(engine.planner.hasPendingConfirm).toBe(true);

      // Display change (frame_gen 1 -> 2) auto-cancels pending confirm and flushes C3
      client.sendJson("media.frame.meta", {
        seq: 2,
        frame_gen: 2,
        display_id: 2,
        width: 1920,
        height: 1080,
        scale: 2,
        active_display_rect: [1440, 0, 1920, 1080],
        displays: [],
        frontmost_bundle_id: "com.example.target",
        cursor: { x: 1500, y: 100 },
      });

      const result = await turnPromise;
      expect(result.ok).toBe(false);
      expect(result.cancelledReason).toBe("stale_display_frame");
      expect(result.records.some((r) => r.executed)).toBe(false);
    } finally {
      await client.close();
      await engine.stop("shutdown");
    }
  });

  it("auto-cancels pending confirm on app switch and suppresses protected-app frames", async () => {
    const engine = new SkydiveEngine({
      settings: { mode: "drive", provider: "fake" },
      modelAdapter: new FakeModelAdapter({
        scriptedLines: ["press cmd+delete", "click 300 300 left"],
      }),
    });
    const socketPath = await engine.start();
    const client = new SkydiveControlClient({
      socketPath,
      authToken: engine.authToken,
      capabilities: ["safety_guardian_v1"],
    });

    try {
      await client.connect(true);
      // The scripted companion represents an authorized desktop.
      client.sendJson("permissions.status", {
        screen_recording: "granted",
        accessibility: "granted",
        microphone: "denied",
        relaunch_required: false,
      });
      await new Promise((r) => setTimeout(r, 20));

      client.sendJson("media.frame.meta", {
        seq: 1,
        frame_gen: 1,
        display_id: 1,
        width: 1440,
        height: 900,
        scale: 2,
        active_display_rect: [0, 0, 1440, 900],
        displays: [],
        frontmost_bundle_id: "com.example.editor",
        cursor: { x: 10, y: 10 },
      });
      await new Promise((r) => setTimeout(r, 20));

      const turnPromise = engine.runTurn("confirm delete");
      await new Promise((r) => setTimeout(r, 40));
      expect(engine.planner.hasPendingConfirm).toBe(true);

      // Frontmost app switches to Keychain Access -> cancels & clears frames
      client.sendJson("media.frame.meta", {
        seq: 2,
        frame_gen: 1,
        display_id: 1,
        width: 1440,
        height: 900,
        scale: 2,
        active_display_rect: [0, 0, 1440, 900],
        displays: [],
        frontmost_bundle_id: "com.apple.keychainaccess",
        cursor: { x: 10, y: 10 },
      });
      client.sendBinary(
        BINARY_KIND_JPEG,
        Date.now(),
        2,
        new Uint8Array([0xff, 0xd8]),
      );

      const result = await turnPromise;
      expect(result.ok).toBe(false);
      expect(result.cancelledReason).toBe("protected_app");
      expect(engine.frameRing.size).toBe(0);
    } finally {
      await client.close();
      await engine.stop("shutdown");
    }
  });

  it("auto-cancels pending confirm on non-protected app switch and computer.input.nack", async () => {
    const engine = new SkydiveEngine({
      settings: { mode: "drive", provider: "fake" },
      modelAdapter: new FakeModelAdapter({
        scriptedLines: ["press cmd+delete", "click 300 300 left"],
      }),
    });
    const socketPath = await engine.start();
    const client = new SkydiveControlClient({
      socketPath,
      authToken: engine.authToken,
      capabilities: ["safety_guardian_v1"],
    });

    try {
      await client.connect(true);
      // The scripted companion represents an authorized desktop.
      client.sendJson("permissions.status", {
        screen_recording: "granted",
        accessibility: "granted",
        microphone: "denied",
        relaunch_required: false,
      });
      await new Promise((r) => setTimeout(r, 20));

      client.sendJson("media.frame.meta", {
        seq: 1,
        frame_gen: 1,
        display_id: 1,
        width: 1440,
        height: 900,
        scale: 2,
        active_display_rect: [0, 0, 1440, 900],
        displays: [],
        frontmost_bundle_id: "com.example.editor",
        cursor: { x: 10, y: 10 },
      });
      await new Promise((r) => setTimeout(r, 20));

      const turn1 = engine.runTurn("confirm delete");
      await new Promise((r) => setTimeout(r, 40));
      expect(engine.planner.hasPendingConfirm).toBe(true);

      // Switching frontmost app to Safari during confirm auto-cancels confirm and flushes C3
      client.sendJson("media.frame.meta", {
        seq: 2,
        frame_gen: 1,
        display_id: 1,
        width: 1440,
        height: 900,
        scale: 2,
        active_display_rect: [0, 0, 1440, 900],
        displays: [],
        frontmost_bundle_id: "com.apple.Safari",
        cursor: { x: 10, y: 10 },
      });

      const res1 = await turn1;
      expect(res1.ok).toBe(false);
      expect(res1.cancelledReason).toBe("app_switch");
      expect(res1.records.some((r) => r.executed)).toBe(false);

      // Now test computer.input.nack (escape_killswitch & user_takeover)
      const turn2 = engine.runTurn("confirm delete 2");
      await new Promise((r) => setTimeout(r, 40));
      expect(engine.planner.hasPendingConfirm).toBe(true);

      client.sendJson("computer.input.nack", {
        reason: "escape_killswitch",
        held_released: ["cmd"],
      });
      const res2 = await turn2;
      expect(res2.ok).toBe(false);
      expect(res2.cancelledReason).toBe("escape_killswitch");
      expect(res2.records.some((r) => r.executed)).toBe(false);

      const turn3 = engine.runTurn("confirm delete 3");
      await new Promise((r) => setTimeout(r, 40));
      client.sendJson("computer.input.nack", {
        reason: "user_takeover",
        held_released: [],
      });
      const res3 = await turn3;
      expect(res3.ok).toBe(false);
      expect(res3.cancelledReason).toBe("user_takeover");
    } finally {
      await client.close();
      await engine.stop("shutdown");
    }
  });

  it("resolves point #N bounds, blocks stripped AXSecureTextField #N, and flushes C3 on confirm denial", async () => {
    const engine = new SkydiveEngine({
      settings: { mode: "drive", provider: "fake" },
    });
    const socketPath = await engine.start();
    const client = new SkydiveControlClient({
      socketPath,
      authToken: engine.authToken,
      capabilities: ["safety_guardian_v1"],
    });
    const messages: HostToCompanionMessage[] = [];
    client.on("message", (msg) => messages.push(msg));

    try {
      await client.connect(true);
      await new Promise((r) => setTimeout(r, 20));

      client.sendJson("ax.elements", {
        table_id: "tbl-sec",
        frame_seq: 1,
        target_bundle_id: "com.example.editor",
        target_pid: 42,
        truncated: false,
        elements: [
          {
            n: 1,
            role: "AXButton",
            name: "Submit",
            bounds: [100, 200, 80, 40],
            actions: ["AXPress"],
          },
          {
            n: 2,
            role: "AXSecureTextField",
            name: "Password",
            value: "secret",
            bounds: [100, 260, 120, 30],
            actions: [],
          },
        ],
      });
      await new Promise((r) => setTimeout(r, 20));

      engine.setModelAdapter(
        new FakeModelAdapter({
          scriptedLines: ['point #1 "Click Submit"', 'type #2 "injected"'],
        }),
      );
      const res1 = await engine.runTurn("point and test secure", {
        requiresVision: false,
      });
      expect(res1.ok).toBe(false);
      expect(res1.errorCode).toBe("command_failed");
      await new Promise((r) => setTimeout(r, 25));
      const inkMsg = messages.find((m) => m.type === "ink.draw");
      expect(inkMsg?.type).toBe("ink.draw");
      if (inkMsg?.type === "ink.draw") {
        expect(inkMsg.data.rect).toEqual([140, 220, 1, 1]);
      }
      const blockedSecure = res1.records.find((r) => r.command.verb === "type");
      expect(blockedSecure?.verdict.outcome).toBe("block");
      expect(blockedSecure?.verdict.reason).toBe("secure_input");

      // Deny confirm -> flushes C3 (click)
      messages.length = 0;
      engine.setModelAdapter(
        new FakeModelAdapter({
          scriptedLines: ["press cmd+delete", "click 300 300 left"],
        }),
      );
      const denyListener = (msg: HostToCompanionMessage): void => {
        if (msg.type === "confirm.request") {
          client.sendJson("confirm.response", {
            confirm_id: msg.data.confirm_id,
            approved: false,
            session_id: msg.data.session_id,
            turn_id: msg.data.turn_id,
            action_id: msg.data.action_id,
          });
        }
      };
      client.on("message", denyListener);
      const res2 = await engine.runTurn("confirm then click", {
        requiresVision: false,
      });
      client.off("message", denyListener);
      expect(res2.records.some((r) => r.executed)).toBe(false);
    } finally {
      await client.close();
      await engine.stop("shutdown");
    }
  });

  it("isolates superseded runTurn state, cleans up on mid-stream error, and preserves concurrent setModelAdapter during runDryRunCheck", async () => {
    const engine = new SkydiveEngine({
      awaitCommandResults: true,
      settings: { mode: "drive", provider: "fake" },
    });
    const labels: Array<{ state: string; label: string }> = [];
    const socketPath = await engine.start();
    const client = new SkydiveControlClient({
      socketPath,
      authToken: engine.authToken,
      capabilities: ["safety_guardian_v1"],
    });
    client.on("message", (msg: HostToCompanionMessage) => {
      if (msg.type === "computer.label.updated") {
        labels.push({ state: msg.data.state, label: msg.data.label });
      }
      if (msg.type === "computer.commands") {
        // Leave Turn 1's click 111 111 suspended so Turn 2 supersedes it; ack all others
        if (
          client.isConnected &&
          msg.data.cmds[0]?.line !== "click 111 111 left"
        ) {
          client.sendJson("computer.command.results", {
            cmd_id: msg.data.cmd_id,
            ok: true,
          });
        }
      }
    });

    try {
      await client.connect(true);
      await new Promise((r) => setTimeout(r, 20));

      engine.setModelAdapter({
        id: "supersede-fake",
        provider: "fake",
        model: "supersede-fake",
        supportsVision: true,
        async *planStream(input) {
          if (input.userText === "turn 1") {
            yield 'click 111 111 left\ndone "t1"\n';
          } else {
            yield 'click 222 222 left\ndone "t2"\n';
          }
        },
      });
      const t1 = engine.runTurn("turn 1", { requiresVision: false });
      await new Promise((r) => setTimeout(r, 25));

      const t2 = engine.runTurn("turn 2", { requiresVision: false });

      const [r1, r2] = await Promise.all([t1, t2]);
      expect(r1.ok).toBe(false);
      expect(r1.cancelledReason).toBe("superseded_by_new_turn");
      expect(r2.ok).toBe(true);

      // Mid-stream planStream failure must cancel pending confirm
      engine.setModelAdapter({
        id: "err-stream",
        provider: "fake",
        model: "err",
        supportsVision: true,
        async *planStream() {
          yield "press cmd+delete\n";
          await new Promise((r) => setTimeout(r, 20));
          throw new Error("stream_boom");
        },
      });
      const errRes = await engine.runTurn("mid-stream error", {
        requiresVision: false,
      });
      expect(errRes.ok).toBe(false);
      expect(errRes.error).toContain("stream_boom");
      expect(engine.planner.hasPendingConfirm).toBe(false);

      // Concurrent setModelAdapter during runDryRunCheck must not be clobbered
      const newAdapter = new FakeModelAdapter({
        id: "new-adapter",
        scriptedLines: ["wait 10"],
      });
      const dryRunPromise = engine.runDryRunCheck("check");
      engine.setModelAdapter(newAdapter);
      await dryRunPromise;
      expect(engine.planner.getModelAdapter()).toBe(newAdapter);
    } finally {
      await client.close();
      await engine.stop("shutdown");
    }
    expect(labels.length).toBeGreaterThan(0);
  });

  it("transitions getBuddyState() from paused to idle immediately on escape_killswitch nack", async () => {
    const engine = new SkydiveEngine({
      settings: { mode: "drive", provider: "fake" },
    });
    const socketPath = await engine.start();
    const client = new SkydiveControlClient({
      socketPath,
      authToken: engine.authToken,
    });

    try {
      await client.connect(true);
      await new Promise((r) => setTimeout(r, 20));

      client.sendJson("launcher.state", {
        visible: true,
        working: false,
        state: "paused",
        settings_ready: true,
      });
      await new Promise((r) => setTimeout(r, 20));
      expect(engine.getBuddyState()).toBe("paused");

      client.sendJson("computer.input.nack", {
        reason: "escape_killswitch",
        held_released: ["cmd"],
      });
      await new Promise((r) => setTimeout(r, 20));
      expect(engine.getBuddyState()).toBe("idle");
      expect(engine.getStatus().state).toBe("visible");

      client.sendJson("computer.input.nack", {
        reason: "user_takeover",
        held_released: [],
      });
      await new Promise((r) => setTimeout(r, 20));
      // Stray physical activity cannot revive a turn after an explicit stop.
      expect(engine.getBuddyState()).toBe("idle");
    } finally {
      await client.close();
      await engine.stop("shutdown");
    }
  });

  it("does not reopen a hidden launcher when work finishes or authorize a microphone during return", async () => {
    const engine = new SkydiveEngine({
      settings: { mode: "drive", provider: "fake" },
    });
    const client = new SkydiveControlClient({
      socketPath: await engine.start(),
      authToken: engine.authToken,
      capabilities: ["mic_control"],
    });
    try {
      await client.connect(true);
      client.sendJson("launcher.state", {
        visible: false,
        working: true,
        returning: true,
        state: "working",
        settings_ready: true,
      });
      await vi.waitFor(() => expect(engine.getStatus().state).toBe("working"));
      expect(engine.controlCompanionMic("start")).toBe(false);
      engine.stopSession();
      expect(engine.getStatus().state).toBe("returning");
      expect(engine.controlCompanionMic("start")).toBe(false);
      client.sendJson("launcher.state", {
        visible: false,
        working: false,
        returning: false,
        state: "done",
        settings_ready: true,
      });
      await vi.waitFor(() => expect(engine.getStatus().state).toBe("closed"));
      engine.open();
      expect(engine.getStatus().state).toBe("visible");
      expect(engine.controlCompanionMic("start")).toBe(true);
    } finally {
      await client.close();
      await engine.stop("shutdown");
    }
  });

  it("runs CLI demo and doctor cleanly", async () => {
    const demoReport = await runDemo();
    expect(demoReport.ok).toBe(true);
    expect(demoReport.checks.every((c) => c.ok)).toBe(true);

    const doctorReport = runDoctor({});
    expect(doctorReport.ok).toBe(true);
  });

  it("rejects a delayed submission after the user switches to guide", async () => {
    let calls = 0;
    const engine = new SkydiveEngine({
      settings: {
        mode: "drive",
        provider: "fake",
        instantCommandsEnabled: false,
      },
      modelAdapter: new FakeModelAdapter({
        scriptedLines: () => {
          calls++;
          return ['done "stale"'];
        },
      }),
    });
    const socketPath = await engine.start();
    const client = new SkydiveControlClient({
      socketPath,
      authToken: engine.authToken,
    });
    try {
      const ready = new Promise((resolve) =>
        engine.once("companionAuthenticated", resolve),
      );
      await client.connect(true);
      await ready;
      engine.updateSetting("mode", "guide");
      const result = new Promise((resolve) =>
        engine.once("turnCompleted", resolve),
      );
      client.sendJson("input.text", {
        mode: "drive",
        text: "Use the previous screen",
      });
      expect(await result).toMatchObject({
        ok: false,
        cancelledReason: "mode_changed",
      });
      expect(engine.getStatus().mode).toBe("guide");
      expect(calls).toBe(0);
    } finally {
      await client.close();
      await engine.stop();
    }
  });

  it("waits for the submitted background process and its new crop before planning", async () => {
    const seen: number[] = [];
    const engine = new SkydiveEngine({
      settings: {
        mode: "background",
        provider: "fake",
        instantCommandsEnabled: false,
      },
      modelAdapter: new FakeModelAdapter({
        scriptedLines: (input) => {
          seen.push(input.frameJpeg?.[0] ?? -1);
          return ['done "Checked the selected window"'];
        },
      }),
    });
    const socketPath = await engine.start();
    const client = new SkydiveControlClient({
      socketPath,
      authToken: engine.authToken,
    });
    const bundle = "com.example.editor";
    function image(seq: number, pid: number, ts: number) {
      client.sendJson("media.frame.meta", {
        seq,
        frame_gen: seq > 1 ? 2 : 1,
        display_id: 1,
        width: 800,
        height: 400,
        scale: 1,
        active_display_rect: [seq > 1 ? 80 : 0, 0, 800, 400],
        displays: [],
        cursor: { x: 10, y: 10 },
        capture_monotonic_ms: ts,
        capture_pid: pid,
        capture_bundle_id: bundle,
        frontmost_bundle_id: "com.example.other",
      });
      client.sendBinary(
        BINARY_KIND_JPEG,
        Date.now() / 1000,
        seq,
        new Uint8Array([seq]),
      );
    }
    try {
      await client.connect(true);
      const done = new Promise((resolve) =>
        engine.once("turnCompleted", resolve),
      );
      image(1, 42, 101);
      client.sendJson("input.text", {
        mode: "background",
        text: "Check the active window",
        target_pid: 43,
        target_bundle_id: bundle,
        submitted_monotonic_ms: 200,
      });
      image(2, 43, 198);
      image(3, 42, 202);
      image(4, 43, 205);
      expect(await done).toMatchObject({ ok: true });
      expect(seen).toEqual([4]);
    } finally {
      await client.close();
      await engine.stop();
    }
  });

  it("runs multi-turn observe->act->feedback->inspect->done loop and maps drag end_target accurately", async () => {
    const seenInputs: Array<{
      turnNumber?: number;
      feedback?: readonly string[];
      hasInspect?: boolean;
    }> = [];
    let stepCalls = 0;

    const engine = new SkydiveEngine({
      awaitCommandResults: true,
      settleTimeoutMs: 40,
      settings: {
        mode: "drive",
        provider: "fake",
        coordinateSpace: "norm1000",
      },
      modelAdapter: new FakeModelAdapter({
        scriptedLines: (input) => {
          stepCalls += 1;
          seenInputs.push({
            turnNumber: input.turnNumber,
            feedback: input.feedback,
            hasInspect: input.inspectJpeg !== undefined,
          });
          if (stepCalls === 1) {
            return ["drag 100 200 800 600", "click 500 500 left"];
          }
          if (stepCalls === 2) {
            return ["inspect 200 200 300 300"];
          }
          return ['done "Multi-turn complete"'];
        },
      }),
    });

    const socketPath = await engine.start();
    const client = new SkydiveControlClient({
      socketPath,
      authToken: engine.authToken,
    });
    const dispatchedCmds: HostToCompanionMessage[] = [];

    client.on("message", (msg: HostToCompanionMessage) => {
      if (msg.type === "computer.commands") {
        dispatchedCmds.push(msg);
        const cmd = msg.data.cmds[0];
        if (cmd?.verb === "drag") {
          // Simulate a failure on drag so turn 1 halts remaining batch and feeds error to turn 2
          client.sendJson("computer.command.results", {
            cmd_id: msg.data.cmd_id,
            ok: false,
            error: "stale_target",
          });
        } else if (cmd?.verb === "inspect") {
          client.sendJson("computer.command.results", {
            cmd_id: msg.data.cmd_id,
            ok: true,
            crop_jpeg_base64: Buffer.from([0xff, 0xd8, 0xff, 0xd9]).toString(
              "base64",
            ),
          });
        } else {
          client.sendJson("computer.command.results", {
            cmd_id: msg.data.cmd_id,
            ok: true,
          });
        }
      }
    });

    try {
      await client.connect(true);
      await new Promise((r) => setTimeout(r, 20));
      client.sendJson("media.frame.meta", {
        seq: 1,
        frame_gen: 1,
        display_id: 1,
        width: 1280,
        height: 800,
        scale: 2,
        active_display_rect: [0, 0, 1440, 900],
        displays: [],
        frontmost_bundle_id: "com.example.editor",
        cursor: { x: 10, y: 10 },
      });
      await new Promise((r) => setTimeout(r, 20));

      const result = await engine.runTurn("Perform multi-turn workflow", {
        requiresVision: false,
        maxTurns: 5,
      });

      expect(result.ok).toBe(true);
      expect(result.doneSummary).toBe("Multi-turn complete");
      expect(result.telemetry?.turnsUsed).toBe(3);
      expect(
        seenInputs[1]?.feedback?.some((f) => f.includes("stale_target")),
      ).toBe(true);
      expect(seenInputs[2]?.hasInspect).toBe(true);

      // Verify drag end_target was mapped to global points (800/1000 * 1440 = 1152, 600/1000 * 900 = 540)
      const dragMsg = dispatchedCmds.find(
        (m) =>
          m.type === "computer.commands" && m.data.cmds[0]?.verb === "drag",
      );
      expect(dragMsg?.type).toBe("computer.commands");
      if (dragMsg?.type === "computer.commands") {
        expect(dragMsg.data.cmds[0]?.target?.x).toBe(144);
        expect(dragMsg.data.cmds[0]?.target?.y).toBe(180);
        expect(dragMsg.data.cmds[0]?.end_target?.x).toBe(1152);
        expect(dragMsg.data.cmds[0]?.end_target?.y).toBe(540);
      }
    } finally {
      await client.close();
      await engine.stop("shutdown");
    }
  });

  it("retries one empty model output and then forwards multi-turn history", async () => {
    const observedHistoryLengths: number[] = [];
    const observedFeedback: Array<readonly string[] | undefined> = [];
    let callCount = 0;

    const engine = new SkydiveEngine({
      awaitCommandResults: false,
      settleTimeoutMs: 20,
      settings: { mode: "drive", provider: "fake" },
      modelAdapter: new FakeModelAdapter({
        scriptedLines: (input) => {
          callCount += 1;
          observedHistoryLengths.push(input.history?.length ?? 0);
          observedFeedback.push(input.feedback);
          if (callCount === 1) {
            return [""];
          }
          if (callCount === 2) {
            return ["click 400 300 left"];
          }
          return ['done "Recovered after empty turn"'];
        },
      }),
    });

    const socketPath = await engine.start();
    const client = new SkydiveControlClient({
      socketPath,
      authToken: engine.authToken,
    });
    try {
      await client.connect(true);
      await new Promise((r) => setTimeout(r, 20));
      const result = await engine.runTurn("Test empty turn retry", {
        requiresVision: false,
        maxTurns: 5,
      });

      expect(result.ok).toBe(true);
      expect(result.doneSummary).toBe("Recovered after empty turn");
      expect(callCount).toBe(3);
      expect(observedHistoryLengths).toEqual([0, 0, 1]);
      expect(
        observedFeedback[1]?.some((msg) => msg.includes("empty_action")),
      ).toBe(true);
    } finally {
      await client.close();
      await engine.stop("shutdown");
    }
  });

  it("stops after the single empty-action validation retry", async () => {
    let callCount = 0;
    const engine = new SkydiveEngine({
      awaitCommandResults: false,
      settings: { mode: "drive", provider: "fake" },
      modelAdapter: new FakeModelAdapter({
        scriptedLines: () => {
          callCount += 1;
          return [""];
        },
      }),
    });

    const socketPath = await engine.start();
    const client = new SkydiveControlClient({
      socketPath,
      authToken: engine.authToken,
    });
    try {
      await client.connect(true);
      const result = await engine.runTurn("Test repeated empty output", {
        requiresVision: false,
        maxTurns: 5,
      });

      expect(result.ok).toBe(false);
      expect(result.errorCode).toBe("empty_response");
      expect(callCount).toBe(2);
      expect(result.telemetry?.emptyActionCount).toBe(2);
      expect(result.telemetry?.validationRetryCount).toBe(1);
    } finally {
      await client.close();
      await engine.stop("shutdown");
    }
  });

  it("repairs an unquoted done word without enabling any acting command", async () => {
    const engine = new SkydiveEngine({
      awaitCommandResults: false,
      settings: { mode: "drive", provider: "fake" },
      modelAdapter: new FakeModelAdapter({
        scriptedLines: ["done Q7M4"],
      }),
    });
    const socketPath = await engine.start();
    const client = new SkydiveControlClient({
      socketPath,
      authToken: engine.authToken,
    });
    try {
      await client.connect(true);
      const result = await engine.runTurn("read the code", {
        requiresVision: false,
        maxTurns: 1,
      });
      expect(result.ok).toBe(true);
      expect(result.doneSummary).toBe("Q7M4");
      expect(result.records.map((record) => record.command.verb)).toEqual([
        "done",
      ]);
    } finally {
      await client.close();
      await engine.stop("shutdown");
    }
  });

  it("toggles enabled via updateSetting and resolves delayed permission prompts", async () => {
    const engine = new SkydiveEngine({
      awaitCommandResults: false,
      settings: { mode: "drive", provider: "fake" },
    });

    const socketPath = await engine.start();
    const client = new SkydiveControlClient({
      socketPath,
      authToken: engine.authToken,
    });

    client.on("message", (msg: HostToCompanionMessage) => {
      if (msg.type === "permissions.prompt") {
        setTimeout(() => {
          client.sendJson("permissions.status", {
            screen_recording: "granted",
            accessibility: "granted",
            microphone: "granted",
            relaunch_required: false,
          });
        }, 60);
      }
    });

    try {
      await client.connect(true);
      await new Promise((r) => setTimeout(r, 20));
      expect(engine.getStatus().enabled).toBe(true);

      const disabled = engine.updateSetting("enabled", "false");
      expect(disabled.ok).toBe(true);
      expect(engine.getStatus().enabled).toBe(false);
      expect(engine.getStatus().state).toBe("closed");

      const invalid = engine.updateSetting("enabled", "maybe");
      expect(invalid.ok).toBe(false);

      const reenabled = engine.updateSetting("enabled", "true");
      expect(reenabled.ok).toBe(true);
      expect(engine.getStatus().enabled).toBe(true);

      const perms = await engine.requestPermission("microphone", "prompt");
      expect(perms.microphone).toBe("granted");
    } finally {
      await client.close();
      await engine.stop("shutdown");
    }
  });

  it("keeps launcher state closed on connect, defaults to Option+Space & native voice_stt_mode, keeps companion alive on user_stop, ignores mic PCM when voiceMode is off, and falls back to text-only when screen recording is denied", async () => {
    let sawFallbackNotice = false;
    const engine = new SkydiveEngine({
      awaitCommandResults: false,
      settings: {
        mode: "drive",
        provider: "fake",
        opensWithVoice: true,
        voiceMode: "off",
      },
      modelAdapter: new FakeModelAdapter({
        scriptedLines: (input) => {
          if (
            input.systemPrompt?.includes(
              "Screen Recording permission is currently not granted",
            )
          ) {
            sawFallbackNotice = true;
          }
          return [
            'say "Hello! Grant Screen Recording to let me see your screen."',
            'done "Replied without screen"',
          ];
        },
      }),
    });

    const socketPath = await engine.start();
    const client = new SkydiveControlClient({
      socketPath,
      authToken: engine.authToken,
      capabilities: ["mic_control", "turn_cancel"],
    });
    const hostMsgs: HostToCompanionMessage[] = [];
    client.on("message", (msg: HostToCompanionMessage) => {
      hostMsgs.push(msg);
    });

    try {
      await client.connect(true);
      await vi.waitFor(() =>
        expect(hostMsgs.some((msg) => msg.type === "session.created")).toBe(
          true,
        ),
      );

      // Truthful initial state: closed on connect (not lying "visible"), Option+Space & voice_stt_mode: "native"
      expect(engine.getStatus().state).toBe("closed");
      const created = hostMsgs.find((m) => m.type === "session.created");
      expect(created?.type).toBe("session.created");
      if (created?.type === "session.created") {
        expect(created.data.visible).toBe(false);
        expect(created.data.voice_stt_mode).toBe("native");
        expect(created.data.launcher_shortcut).toBe("Option+Space");
      }
      // Must NOT auto-start mic while hidden when voiceMode is "off"
      expect(hostMsgs.some((m) => m.type === "mic.control")).toBe(false);

      // VoiceSessionController drops PCM cleanly when voiceMode is "off" (zero buffering/cap spam)
      engine.voice.handleAudioStart(24_000);
      engine.voice.handleMicPcm16(new Uint8Array(1920).fill(0x20), 1);
      expect(engine.voice.bufferedBytes).toBe(0);

      // Explicit open() starts mic for native SFSpeechRecognizer when opensWithVoice=true
      engine.open({ x: 100, y: 200 }, true);
      await new Promise((r) => setTimeout(r, 25));
      expect(engine.getStatus().state).toBe("visible");
      expect(
        hostMsgs.some(
          (m) => m.type === "mic.control" && m.data.action === "start",
        ),
      ).toBe(true);

      // stopSession("user_stop") cancels without sending session.stop (keeps companion & hotkey alive)
      engine.stopSession("user_stop");
      await new Promise((r) => setTimeout(r, 25));
      expect(hostMsgs.some((m) => m.type === "session.stop")).toBe(false);

      // Text input while screen_recording is denied falls back to text-only reply (no "No complete screen frame available" crash)
      client.sendJson("permissions.status", {
        screen_recording: "denied",
        accessibility: "denied",
        microphone: "granted",
        relaunch_required: false,
      });
      await new Promise((r) => setTimeout(r, 20));
      const res = await engine.runTurn("Hello Skydive", {
        targetPid: 1234,
        submittedMonotonicMs: 999_999,
      });
      expect(res.ok).toBe(true);
      expect(sawFallbackNotice).toBe(true);
      expect(res.doneSummary).toBe("Replied without screen");
    } finally {
      await client.close();
      await engine.stop("shutdown");
    }
  });

  it("pauses locally without model requests during secure_input/protected_app suppression, exposes reused Linger xAI key hint, and surfaces voice errors to the HUD", async () => {
    const observedSystemPrompts: string[] = [];
    const engine = new SkydiveEngine({
      awaitCommandResults: false,
      settings: { mode: "drive", provider: "fake", voiceMode: "xai-live" },
      getReusedVoiceKeyProvider: () => "xai",
      voiceConfigResolver: () => ({
        voiceMode: "xai-live",
        handsFree: true,
        configError: "xai_missing_api_key",
      }),
      modelAdapter: new FakeModelAdapter({
        scriptedLines: (input) => {
          observedSystemPrompts.push(input.systemPrompt ?? "");
          return [
            'say "Click outside the password field to continue."',
            'done "Privacy pause explained"',
          ];
        },
      }),
    });

    const socketPath = await engine.start();
    const client = new SkydiveControlClient({
      socketPath,
      authToken: engine.authToken,
      capabilities: ["mic_control", "turn_cancel"],
    });
    const hostMsgs: HostToCompanionMessage[] = [];
    client.on("message", (msg: HostToCompanionMessage) => {
      hostMsgs.push(msg);
    });

    try {
      await client.connect(true);
      await new Promise((r) => setTimeout(r, 25));

      // Verify reused Linger Voice xAI key hint is surfaced on voiceMode setting.
      const voiceModeControl = engine
        .getSettings()
        .flatMap((s) => s.controls)
        .find((c) => c.id === "voiceMode");
      expect(voiceModeControl?.hint).toContain("[Reusing Linger Voice Key]");

      // Verify voice config error surfaces an explicit error label on the HUD.
      await engine.reconfigureVoice();
      await new Promise((r) => setTimeout(r, 20));
      expect(
        hostMsgs.some(
          (m) =>
            m.type === "computer.label.updated" &&
            m.data.state === "error" &&
            m.data.label.includes("xAI"),
        ),
      ).toBe(true);

      // Grant screen recording, then simulate secure_input privacy suppression (password field focused).
      client.sendJson("permissions.status", {
        screen_recording: "granted",
        accessibility: "granted",
        microphone: "granted",
        relaunch_required: false,
      });
      client.sendJson("media.frame.meta", {
        seq: 1,
        frame_gen: 1,
        display_id: 1,
        width: 1440,
        height: 900,
        scale: 2,
        active_display_rect: [0, 0, 1440, 900],
        displays: [],
        frontmost_bundle_id: "com.google.Chrome",
        secure_input: true,
        cursor: { x: 10, y: 10 },
      });
      await new Promise((r) => setTimeout(r, 25));

      const secureRes = await engine.runTurn("Help me play", {
        targetPid: 4321,
        submittedMonotonicMs: 999_999,
      });
      expect(secureRes.cancelledReason).toBe("secure_input");
      expect(secureRes.error).toContain("password field");
      expect(observedSystemPrompts).toEqual([]);

      // Simulate protected_app suppression (System Settings frontmost).
      client.sendJson("media.frame.meta", {
        seq: 2,
        frame_gen: 1,
        display_id: 1,
        width: 1440,
        height: 900,
        scale: 2,
        active_display_rect: [0, 0, 1440, 900],
        displays: [],
        frontmost_bundle_id: "com.apple.systempreferences",
        secure_input: false,
        cursor: { x: 10, y: 10 },
      });
      await new Promise((r) => setTimeout(r, 25));

      const protectedRes = await engine.runTurn("Can you see my screen?");
      expect(protectedRes.cancelledReason).toBe("protected_app");
      expect(protectedRes.error).toContain("protected app");
      expect(observedSystemPrompts).toEqual([]);
    } finally {
      await client.close();
      await engine.stop("shutdown");
    }
  });
});
