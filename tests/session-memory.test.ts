import { spawnSync } from "node:child_process";
import { once } from "node:events";
import {
  mkdtempSync,
  readFileSync,
  readdirSync,
  rmSync,
  statSync,
  writeFileSync,
} from "node:fs";
import os from "node:os";
import path from "node:path";
import { describe, expect, it, onTestFinished, vi } from "vitest";
import {
  ATTACHMENT_BYTES,
  HISTORY_RETENTION_MS,
  BINARY_KIND_JPEG,
  BINARY_KIND_MIC_PCM16,
  BOOTSTRAP_BYTES,
  buildFencedPlannerPrompt,
  FakeModelAdapter,
  SessionMemory,
  SkydiveControlClient,
  SkydiveEngine,
  type HostToCompanionMessage,
  type MediaFrameMetaData,
  type PlannerTurnInput,
  type TurnRunResult,
} from "../packages/core/src/index.js";
import { runMemoryCommand } from "../packages/core/src/storage/commands.js";

function temporaryStore() {
  const storagePath = mkdtempSync(path.join(os.tmpdir(), "skydive-memory-"));
  onTestFinished(() => rmSync(storagePath, { recursive: true, force: true }));
  return { storagePath };
}

// Transpile only the store into a private fixture. An independent process
// then exercises the same sources even on a clean checkout without dist/.
function runStoreProcess(options: { storagePath: string }, script: string) {
  const src = path.resolve(import.meta.dirname, "../packages/core/src/storage");
  writeFileSync(
    path.join(options.storagePath, "package.json"),
    '{"type":"module"}',
  );
  return spawnSync(
    process.execPath,
    [
      "--input-type=module",
      "-e",
      `
      import ts from "typescript";
      import { readFileSync,writeFileSync } from "node:fs";
      import {pathToFileURL} from "node:url";
      const [src,dir]=process.argv.slice(1);
      for(const name of ["session-memory","virtual-files","account-database"]){
        const source=readFileSync(src+"/"+name+".ts","utf8");
        writeFileSync(dir+"/"+name+".js",ts.transpileModule(source,{compilerOptions:{target:ts.ScriptTarget.ES2022,module:ts.ModuleKind.ESNext}}).outputText);
      }
      const {SessionMemory}=await import(pathToFileURL(dir+"/session-memory.js"));
      ${script}
    `,
      src,
      options.storagePath,
    ],
    { encoding: "utf8", timeout: 8000 },
  );
}

function probeWriter(options: { storagePath: string }) {
  const child = runStoreProcess(
    options,
    `
    try {
      const other = new SessionMemory({storagePath:dir});
      console.log(other.history()[0].outcome);
      other.close();
    } catch (error) {
      console.log(error.message);
    }
  `,
  );
  expect(child.status, child.stderr).toBe(0);
  return child.stdout.trim();
}

function writerState(file: string, change?: string) {
  const sqlite = process.getBuiltinModule("node:sqlite");
  const db = new sqlite.DatabaseSync(file);
  try {
    if (change) db.exec(change);
    return db
      .prepare(
        "SELECT revision,writer_epoch,h.* FROM history_session AS h JOIN state USING(singleton)",
      )
      .get();
  } finally {
    db.close();
  }
}

function observation(seq: number, timestamp = seq * 100): MediaFrameMetaData {
  return {
    seq,
    frame_gen: 1,
    display_id: 1,
    active_display_rect: [0, 0, 1024, 768],
    width: 1024,
    height: 768,
    scale: 1,
    frontmost_bundle_id: "com.example.neutral",
    cursor: { x: 0, y: 0 },
    displays: [],
    capture_monotonic_ms: timestamp,
    tile_budget_tier: "standard",
  };
}

async function connect(engine: SkydiveEngine) {
  const socketPath = await engine.start();
  const client = new SkydiveControlClient({
    socketPath,
    authToken: engine.authToken,
    capabilities: [
      "safety_guardian_v1",
      "guardian_patch_v1",
      "click_pacing_v1",
      "turn_cancel",
      "hold_epoch",
      "speech_hold_v2",
    ],
  });
  const ready = once(engine, "companionAuthenticated");
  await client.connect(true);
  await ready;
  return client;
}

// These peers intentionally withhold the original action receipt. A distinct
// successful release-all only proves that no keyboard or pointer input is held.
function acknowledgeCleanupOnly(client: SkydiveControlClient): void {
  client.on("message", (msg: HostToCompanionMessage) => {
    if (
      msg.type !== "computer.commands" ||
      msg.data.cmds.length !== 1 ||
      msg.data.cmds[0]?.line !== "release all"
    )
      return;
    expect(msg.data.stream_updates).toBeUndefined();
    client.sendJson("computer.command.results", {
      cmd_id: msg.data.cmd_id,
      ok: true,
      status: "succeeded",
      code: "ok",
      observed: { via: "release_all" },
      held_modifiers: [],
    });
  });
}

function leaveUncertainAction(engine: SkydiveEngine) {
  const memory = engine.memory!;
  const original = memory.beginTurn("Original task");
  memory.beforeDispatch("pending-one", "click 400 300");
  memory.beforeDispatch("pending-two", "type");
  memory.endTurn(original, "incomplete");
  return original;
}

function pushFrame(engine: SkydiveEngine, seq: number, time?: number) {
  const meta = observation(seq, time);
  engine.composition.updateFromMeta(meta);
  engine.frameRing.pushMeta(meta);
  engine.frameRing.pushJpeg(seq, Date.now(), new Uint8Array([seq]));
}

describe("unverified user override", () => {
  it("requires an explicit stop, preserves the original history and survives restart and small talk", async () => {
    const dir = temporaryStore();
    const engine = new SkydiveEngine({
      ...dir,
      settings: { mode: "drive", provider: "fake" },
    });
    const original = leaveUncertainAction(engine);
    try {
      engine.setEnabled(false);
      engine.clearMemory();
      expect(engine.memory!.pendingActions()).toHaveLength(2);
      engine.server.emit("message", {
        type: "ui.action",
        data: { action: "stop" },
      });
      expect(engine.memory!.pendingActions()).toEqual([]);
      engine.memory!.acknowledge("pending-one", true);
      expect(engine.history()).toMatchObject([
        {
          id: original.id,
          outcome: "incomplete",
          pending: [],
          executedCommands: [],
          notes: [
            "unverified_before_user_override",
            "unverified_before_user_override",
          ],
        },
      ]);
    } finally {
      await engine.stop();
    }
    const calls: PlannerTurnInput[] = [];
    const next = new SkydiveEngine({
      ...dir,
      settings: { mode: "drive", provider: "fake" },
      modelAdapter: new FakeModelAdapter({
        scriptedLines(input) {
          calls.push(input);
          return ['done "OK"'];
        },
      }),
    });
    try {
      expect((await next.runTurn("hi", { fromEditor: true })).ok).toBe(true);
      expect(calls[0]?.sessionContext).not.toContain(
        "unverified_before_user_override",
      );
      expect(
        (await next.runTurn("Continue", { requiresVision: false }))
          .cancelledReason,
      ).toBe("effect_unknown");
      expect(calls).toHaveLength(1);
    } finally {
      await next.stop();
    }
  });

  it.each(["fromEditor", "fromSpeech"] as const)(
    "requires a new visual observation for %s before bypassing the pending lock",
    async (source) => {
      const calls: PlannerTurnInput[] = [];
      const engine = new SkydiveEngine({
        ...temporaryStore(),
        settings: { mode: "drive", provider: "fake" },
        modelAdapter: new FakeModelAdapter({
          scriptedLines(input) {
            calls.push(input);
            return ['done "Observed"'];
          },
        }),
      });
      const client = await connect(engine);
      const sent: string[] = [];
      client.on("message", (msg: HostToCompanionMessage) => {
        sent.push(msg.type);
        if (msg.type === "computer.inspect.request") {
          pushFrame(engine, 2, 90);
          pushFrame(engine, 3, 300);
        }
      });
      try {
        leaveUncertainAction(engine);
        pushFrame(engine, 1, 100);
        const result = await engine.runTurn("Check current state", {
          [source]: true,
          requiresVision: false,
          scriptedInstantLines: ["press w"],
        });
        expect(result.ok).toBe(true);
        expect(engine.memory!.pendingActions()).toEqual([]);
        expect(calls[0]?.frameMeta?.seq).toBe(3);
        expect(calls[0]?.sessionContext).toContain(
          "unverified_before_user_override",
        );
        expect(calls[0]?.sessionContext).not.toContain("click 400 300");
        expect(sent).not.toContain("computer.commands");
        expect(
          (
            await engine.runTurn("Check again", {
              fromEditor: true,
              requiresVision: true,
            })
          ).ok,
        ).toBe(true);
        expect(calls[1]?.sessionContext).not.toContain(
          "unverified_before_user_override",
        );
        expect(engine.history()[0]).toMatchObject({
          notes: [
            "unverified_before_user_override",
            "unverified_before_user_override",
          ],
          executedCommands: [],
        });
      } finally {
        await client.close();
        await engine.stop();
      }
    },
  );

  it("does not consume the prompt when the next observation is cancelled", async () => {
    const engine = new SkydiveEngine({
      ...temporaryStore(),
      settings: { mode: "drive", provider: "fake" },
      modelAdapter: new FakeModelAdapter({ scriptedLines: ['done "OK"'] }),
    });
    const client = await connect(engine);
    try {
      leaveUncertainAction(engine);
      pushFrame(engine, 1);
      const inspect = vi.spyOn(engine.server, "sendJson");
      const turn = engine.runTurn("Check current state", {
        fromEditor: true,
        requiresVision: true,
      });
      await vi.waitFor(
        () =>
          expect(
            inspect.mock.calls.some(
              ([type]) => type === "computer.inspect.request",
            ),
          ).toBe(true),
        { timeout: 400 },
      );
      engine.stopSession();
      expect((await turn).ok).toBe(false);
      expect(
        (await engine.runTurn("Continue", { requiresVision: false }))
          .cancelledReason,
      ).toBe("effect_unknown");
    } finally {
      await client.close();
      await engine.stop();
    }
  });

  it("keeps live receipts gated and allows a new typed request only after the timeout", async () => {
    const engine = new SkydiveEngine({
      ...temporaryStore(),
      commandResultTimeoutMs: 220,
      settings: {
        mode: "drive",
        provider: "fake",
        instantCommandsEnabled: false,
      },
      modelAdapter: new FakeModelAdapter({
        scriptedLines(input) {
          return input.userText === "Old"
            ? ["click 30 40", "done"]
            : ['done "Hello"'];
        },
      }),
    });
    const client = await connect(engine);
    acknowledgeCleanupOnly(client);
    try {
      const turn = engine.runTurn("Old", { requiresVision: false });
      await vi.waitFor(() =>
        expect(engine.memory!.pendingActions()).toHaveLength(1),
      );
      engine.stopSession();
      expect(engine.memory!.pendingActions()).toHaveLength(1);
      const next = engine.runTurn("hi", { fromEditor: true });
      expect(engine.memory!.pendingActions()).toHaveLength(1);
      await turn;
      expect((await next).ok).toBe(true);
      expect(engine.memory!.pendingActions()).toHaveLength(0);
      expect(engine.history()[0]).toMatchObject({
        notes: ["unverified_before_user_override"],
        executedCommands: [],
      });
    } finally {
      await client.close();
      await engine.stop();
    }
  });
});

describe("account-scoped task memory", () => {
  it("hands only typed user prompts to an authenticated editor after restarting and clears the editor immediately", async () => {
    const storage = temporaryStore();
    const makeEngine = () =>
      new SkydiveEngine({
        ...storage,
        settings: { mode: "dry-run", provider: "fake" },
        modelAdapter: new FakeModelAdapter({
          scriptedLines: ['done "model reply"'],
        }),
      });
    const original = makeEngine();
    const sender = await connect(original);
    try {
      const finished = once(original, "turnCompleted");
      sender.sendJson("input.text", { text: "First request", source: "typed" });
      await finished;
      original.memory!.recordConversation("Spoken request", "Spoken reply");
    } finally {
      await sender.close();
      await original.stop();
    }
    const restored = makeEngine();
    const editor = new SkydiveControlClient({
      socketPath: await restored.start(),
      authToken: restored.authToken,
      capabilities: ["launcher_history_v1"],
    });
    const prompts: (readonly string[])[] = [];
    editor.on("message", (message: HostToCompanionMessage) => {
      if (message.type === "launcher.history")
        prompts.push(message.data.prompts);
    });
    try {
      await editor.connect(true);
      await vi.waitFor(() => expect(prompts).toEqual([["First request"]]));
      restored.clearMemory();
      await vi.waitFor(() => expect(prompts).toEqual([["First request"], []]));
    } finally {
      await editor.close();
      await restored.stop();
    }
  });

  it.each([
    "turn_timeout",
    "command_result_timeout",
    "provider_reconfigured",
  ] as const)(
    "stops native execution on %s without accepting a missing receipt",
    async (reason) => {
      const engine = new SkydiveEngine({
        ...temporaryStore(),
        settings: {
          mode: "drive",
          provider: "fake",
          instantCommandsEnabled: false,
        },
        turnTimeoutMs: reason === "turn_timeout" ? 220 : 2200,
        commandResultTimeoutMs:
          reason === "command_result_timeout" ? 170 : 1800,
        modelAdapter: new FakeModelAdapter({
          scriptedLines: ['type "sample"', 'done "ok"'],
        }),
      });
      const client = await connect(engine);
      acknowledgeCleanupOnly(client);
      const events: string[] = [];
      let commandId: string | undefined;
      client.on("message", (msg: HostToCompanionMessage) => {
        if (
          msg.type === "computer.commands" &&
          msg.data.cmds.some((cmd) => cmd.verb === "type")
        ) {
          commandId = msg.data.cmd_id;
          events.push("typing");
        }
        if (msg.type === "turn.cancel") events.push(msg.data.reason);
      });
      try {
        const turn = engine.runTurn("Enter sample", { requiresVision: false });
        await vi.waitFor(() => expect(commandId).toBeDefined());
        if (reason === "provider_reconfigured")
          engine.setModelAdapter(
            new FakeModelAdapter({ scriptedLines: ["done"] }),
          );
        const result = await turn;
        expect(result.ok).toBe(false);
        expect(result.cancelledReason ?? result.errorCode).toEqual(reason);
        await vi.waitFor(() => expect(events).toEqual(["typing", reason]));
        expect(engine.memory!.pendingActions()).toHaveLength(1);
        client.sendJson("computer.command.results", {
          cmd_id: commandId!,
          ok: true,
        });
        await vi.waitFor(() =>
          expect(engine.memory!.pendingActions()).toHaveLength(0),
        );
        expect(events).toEqual(["typing", reason]);
      } finally {
        await client.close();
        await engine.stop();
      }
    },
  );

  it.each(["move", "release"] as const)(
    "keeps uncertain %s receipts pending across restart during held-button drags",
    async (step) => {
      const store = temporaryStore();
      const engine = new SkydiveEngine({
        ...store,
        settings: {
          mode: "drive",
          provider: "fake",
          instantCommandsEnabled: false,
        },
        modelAdapter: new FakeModelAdapter({
          scriptedLines: [
            "move 50 50",
            "hold mouse left",
            "move 110 80",
            "release mouse",
            "done",
          ],
        }),
      });
      const client = await connect(engine);
      const seen: string[] = [];
      client.on("message", (msg: HostToCompanionMessage) => {
        if (msg.type === "confirm.request") {
          client.sendJson("confirm.response", {
            confirm_id: msg.data.confirm_id,
            session_id: msg.data.session_id,
            turn_id: msg.data.turn_id,
            action_id: msg.data.action_id,
            cmd_id: msg.data.cmd_id,
            check_id: msg.data.check_id,
            source: "tab",
            approved: true,
          });
          return;
        }
        if (msg.type !== "computer.commands") return;
        const cmd = msg.data.cmds[0];
        if (!cmd) return;
        seen.push(cmd.line);
        const uncertain =
          seen.includes("hold mouse left") &&
          cmd.verb === step &&
          cmd.args?.[0] !== "all";
        client.sendJson("computer.command.results", {
          cmd_id: msg.data.cmd_id,
          ok: !uncertain,
          ...(uncertain ? { code: "effect_unknown" as const } : {}),
        });
      });
      try {
        const turn = await engine.runTurn("Drag the item", {
          requiresVision: false,
          maxTurns: 1,
        });
        expect(seen).toContain(
          step === "move" ? "move 110 80" : "release mouse",
        );
        expect(turn.ok).toBe(false);
        await vi.waitFor(() => expect(seen.at(-1)).toBe("release all"));
        expect(engine.memory!.pendingActions()).toHaveLength(1);
      } finally {
        await client.close();
        await engine.stop();
      }
      const resumed = new SkydiveEngine(store);
      try {
        expect(resumed.memory!.pendingActions()).toHaveLength(1);
      } finally {
        await resumed.stop();
      }
    },
  );

  it("drops cached and late screen frames after screen permission is revoked", async () => {
    const prompts: PlannerTurnInput[] = [];
    const engine = new SkydiveEngine({
      ...temporaryStore(),
      settings: {
        mode: "drive",
        provider: "fake",
        instantCommandsEnabled: false,
      },
      modelAdapter: new FakeModelAdapter({
        scriptedLines: (p) => {
          prompts.push(p);
          return ['done "ok"'];
        },
      }),
    });
    const client = await connect(engine);
    const status = (screen_recording: "granted" | "denied") =>
      client.sendJson("permissions.status", {
        screen_recording,
        accessibility: "granted",
        microphone: "denied",
        relaunch_required: false,
      });
    const frame = (seq: number) => {
      client.sendJson("media.frame.meta", observation(seq));
      client.sendBinary(
        BINARY_KIND_JPEG,
        Date.now(),
        seq,
        new Uint8Array([seq, 1]),
      );
    };
    try {
      status("granted");
      frame(1);
      await vi.waitFor(() =>
        expect(engine.frameRing.latestComplete()?.seq).toBe(1),
      );
      status("denied");
      frame(2);
      const drained = once(engine, "permissions");
      status("denied");
      await drained;
      await engine.runTurn("Can you see the screen?");
      expect(engine.frameRing.latestComplete()).toBeUndefined();
      expect(prompts).toHaveLength(1);
      expect(prompts[0]?.frameJpeg).toBeUndefined();
      expect(prompts[0]?.axElements).toBeUndefined();
      expect(prompts[0]?.requiresVision).toBe(false);
      status("granted");
      frame(3);
      await vi.waitFor(() =>
        expect(engine.frameRing.latestComplete()?.seq).toBe(3),
      );
    } finally {
      await client.close();
      await engine.stop();
    }
  });

  it("drops delayed microphone samples and transcripts across pause and mute", async () => {
    const engine = new SkydiveEngine({
      ...temporaryStore(),
      settings: { mode: "drive", provider: "fake" },
      modelAdapter: new FakeModelAdapter({ scriptedLines: ["done"] }),
    });
    const client = await connect(engine);
    const samples: number[] = [];
    engine.on("micAudio", (frame) => samples.push(frame.seq));
    try {
      for (const state of [
        "listening",
        "paused",
        "muted",
        "paused",
        "listening",
      ] as const) {
        client.sendJson("mic.state", { state });
        const seq = state === "listening" ? 21 : 22;
        client.sendBinary(
          BINARY_KIND_MIC_PCM16,
          Date.now(),
          seq,
          new Uint8Array([0, 0, 0, 0]),
        );
        if (seq === 22)
          client.sendJson("input.text", {
            source: "voice",
            text: "must not execute",
          });
      }
      await vi.waitFor(() => expect(samples).toEqual([21, 21]));
      expect(engine.history()).toEqual([]);
      expect(engine.getCompanionMicState()).toBe("listening");
    } finally {
      await client.close();
      await engine.stop();
    }
  });

  it.each([
    ["elapsed", undefined, undefined],
    ["cancelled", "review_cancelled", undefined],
    ["takeover before review cancellation", "review_cancelled", "before"],
    ["takeover after review cancellation", "review_cancelled", "after"],
    ["takeover during ordinary input", "cancelled", "before"],
  ] as const)(
    "handles timed review and shared control when %s",
    async (_scenario, code, takeover) => {
      const seen: number[] = [],
        commands: string[] = [];
      const memoryAtReview: number[] = [];
      const review = code !== "cancelled";
      const initial = review ? "confirm 500 120,240 : click" : "move 120 240";
      const shouldResume = code !== "review_cancelled";
      class MovingTarget extends FakeModelAdapter {
        override async *planStream(input: PlannerTurnInput) {
          const n = input.frameJpeg?.[0] ?? 0;
          seen.push(n);
          if (n === 1) {
            yield review ? `${initial}\nclick 120 240\ndone\n` : `${initial}\n`;
          } else if (n === 3) {
            yield "click 640 240\n";
          } else yield 'done "checked"\n';
        }
      }
      const engine = new SkydiveEngine({
        ...temporaryStore(),
        settings: {
          mode: "drive",
          provider: "fake",
          instantCommandsEnabled: false,
        },
        modelAdapter: new MovingTarget(),
        awaitCommandResults: true,
      });
      const client = await connect(engine);
      const frame = (seq: number, time: number, resume = false) => {
        client.sendJson("media.frame.meta", {
          ...observation(seq, time),
          capture_pid: 31,
          ...(resume ? { interruption_revision: 7, resume_ready: true } : {}),
        });
        client.sendBinary(
          BINARY_KIND_JPEG,
          Date.now(),
          seq,
          new Uint8Array([seq, 1]),
        );
      };
      const notifyTakeover = () =>
        client.sendJson("computer.input.nack", {
          reason: "user_takeover",
          scope: "keyboard",
          held_released: [],
          interrupt_monotonic_ms: 200,
          interruption_revision: 7,
        });
      client.on("message", (message: HostToCompanionMessage) => {
        if (message.type !== "computer.commands") return;
        const cmd = message.data.cmds[0];
        if (!cmd) return;
        commands.push(cmd.line);
        if (cmd.line === initial) {
          if (review)
            memoryAtReview.push(engine.memory!.pendingActions().length);
          frame(2, 199);
          if (takeover === "before") notifyTakeover();
          client.sendJson("computer.command.results", {
            cmd_id: message.data.cmd_id,
            ok: code === undefined,
            completed_monotonic_ms: 200,
            ...(code ? { code, error: code, status: "skipped" as const } : {}),
          });
          if (takeover === "after") notifyTakeover();
          if (takeover) frame(3, 201, true);
          else if (!code) setTimeout(() => frame(3, 201), 25);
        } else {
          client.sendJson("computer.command.results", {
            cmd_id: message.data.cmd_id,
            ok: true,
            completed_monotonic_ms: 300,
          });
          frame(4, 301);
        }
      });
      try {
        frame(1, 100);
        await vi.waitFor(() =>
          expect(engine.frameRing.latestComplete()?.seq).toBe(1),
        );
        const result = await engine.runTurn(
          "Preview then click the moved target",
          { requiresVision: true, maxTurns: 3 },
        );
        if (takeover) {
          await vi.waitFor(() =>
            expect(
              engine.frameRing.latestComplete()?.seq,
            ).toBeGreaterThanOrEqual(3),
          );
        }
        expect(commands).toEqual(
          shouldResume ? [initial, "click 640 240"] : [initial],
        );
        expect(seen).toEqual(shouldResume ? [1, 3, 4] : [1]);
        expect(result.ok).toBe(shouldResume);
        if (!shouldResume)
          expect(result.cancelledReason).toBe("command_cancelled");
        if (review) expect(memoryAtReview).toEqual([0]);
      } finally {
        await client.close();
        await engine.stop();
      }
    },
  );

  it.each(["same", "other", "readonly"] as const)(
    "revalidates a delayed action against a fresh %s surface without replaying its prefix",
    async (surface) => {
      const inputFrames: number[] = [];
      const sent: string[] = [];
      let firstReceipt!: () => void;
      const dispatched = new Promise<void>((resolve) => {
        firstReceipt = resolve;
      });
      let feedback = "";
      let scans = 0;
      class DelayedAdapter extends FakeModelAdapter {
        override async *planStream(input: PlannerTurnInput) {
          inputFrames.push(input.frameJpeg?.[0] ?? 0);
          if (inputFrames.length > 1) {
            feedback = input.feedback?.join(" ") || "";
            yield 'done "Focus moved"\n';
            return;
          }
          if (surface !== "readonly") {
            yield "click 40 40\n";
            await dispatched;
            await new Promise((r) => setTimeout(r, 20));
          }
          input.onRateLimited?.();
          yield surface === "readonly"
            ? 'done "Read only"\n'
            : 'type "Wrong field"\ndone\n';
        }
      }
      const engine = new SkydiveEngine({
        settings: {
          mode: "drive",
          provider: "fake",
          instantCommandsEnabled: false,
        },
        modelAdapter: new DelayedAdapter(),
        awaitCommandResults: true,
      });
      const client = await connect(engine);
      const frame = (seq: number, pid = 31) => {
        client.sendJson("media.frame.meta", {
          ...observation(seq),
          capture_pid: pid,
        });
        client.sendBinary(
          BINARY_KIND_JPEG,
          Date.now(),
          seq,
          new Uint8Array([seq, 1]),
        );
      };
      client.on("message", (message: HostToCompanionMessage) => {
        if (message.type === "computer.commands") {
          sent.push(...message.data.cmds.map((c) => c.verb));
          client.sendJson("computer.command.results", {
            cmd_id: message.data.cmd_id,
            ok: true,
          });
          firstReceipt();
        }
        if (message.type === "computer.inspect.request") {
          scans++;
          frame(2, surface === "other" ? 32 : 31);
        }
      });
      try {
        frame(1);
        await vi.waitFor(() =>
          expect(engine.frameRing.latestComplete()?.seq).toBe(1),
        );
        const result = await engine.runTurn("Check the entry field", {
          requiresVision: true,
          maxTurns: 3,
        });
        expect(result.telemetry?.rateLimited).toBe(true);
        expect(sent).toEqual(surface === "readonly" ? [] : ["click"]);
        expect(result.ok).toBe(surface !== "other");
        expect(scans).toBe(surface === "readonly" ? 0 : 1);
        expect(inputFrames).toEqual(surface === "same" ? [1, 2] : [1]);
        if (surface === "same") expect(feedback).toContain("click 40 40");
      } finally {
        await client.close();
        await engine.stop();
      }
    },
  );
  it("recalls a visible say message even without a persistent store", async () => {
    const prompts: PlannerTurnInput[] = [];
    const engine = new SkydiveEngine({
      settings: { mode: "drive", provider: "fake" },
      modelAdapter: new FakeModelAdapter({
        scriptedLines: (input) => {
          prompts.push(input);
          return prompts.length === 1
            ? ['say "Sapphire"', "done"]
            : ['done "Sapphire"'];
        },
      }),
    });
    const client = await connect(engine);
    try {
      await engine.runTurn("Name this color", { requiresVision: false });
      await engine.runTurn("What did you just say?");
      expect(prompts[1]?.sessionHistory?.[0]?.summary?.value).toBe("Sapphire");
      const prompt = buildFencedPlannerPrompt(prompts[1]!);
      expect(prompt.user.match(/Sapphire/g)).toHaveLength(1);
      expect(prompt.system).not.toContain("Sapphire");
      expect(prompts[1]?.purpose).toBe("answer_only");
    } finally {
      await client.close();
      await engine.stop();
    }
  });

  it.each([
    "ok",
    "effect_unknown",
    "superseded",
    "typed",
    "typed_superseded",
  ] as const)(
    "cancels the old batch before waiting for its %s receipt",
    async (code) => {
      const calls: string[] = [];
      const engine = new SkydiveEngine({
        ...temporaryStore(),
        commandResultTimeoutMs: 1500,
        settings: {
          mode: "drive",
          provider: "fake",
          instantCommandsEnabled: false,
        },
        modelAdapter: new FakeModelAdapter({
          scriptedLines: (input) => {
            calls.push(input.userText);
            return calls.length === 1
              ? ["click 40 40", "click 60 60", "done"]
              : ['done "New plan"'];
          },
        }),
      });
      const client = await connect(engine);
      acknowledgeCleanupOnly(client);
      const ids: string[] = [];
      let cancel = false;
      client.on("message", (msg: HostToCompanionMessage) => {
        if (
          msg.type === "computer.commands" &&
          msg.data.cmds.some((c) => c.verb === "click")
        )
          ids.push(msg.data.cmd_id);
        if (msg.type === "turn.cancel") cancel = true;
      });
      try {
        const old = engine.runTurn("Old", { requiresVision: false });
        await vi.waitFor(() => expect(ids.length).toBe(1));
        const correction = engine.runTurn("New", {
          requiresVision: false,
          fromEditor: code.startsWith("typed"),
        });
        await vi.waitFor(() => expect(cancel).toBe(true));
        expect(calls).toEqual(["Old"]);
        const last = code.endsWith("superseded")
          ? engine.runTurn("Latest", {
              requiresVision: false,
              fromSpeech: code === "typed_superseded",
            })
          : undefined;
        client.sendJson("computer.command.results", {
          cmd_id: ids[0]!,
          ok: code !== "effect_unknown",
          code: code === "effect_unknown" ? code : "ok",
        });
        expect((await old).ok).toBe(false);
        expect(ids.length).toBe(1);
        const result = await correction;
        if (last) {
          expect(result.cancelledReason).toBe("superseded_by_new_turn");
          expect((await last).ok).toBe(true);
          expect(calls).toEqual(["Old", "Latest"]);
        } else if (code === "effect_unknown") {
          expect(result.cancelledReason).toBe("effect_unknown");
          expect(calls).toEqual(["Old"]);
        } else {
          expect(result.ok).toBe(true);
          expect(calls).toEqual(["Old", "New"]);
        }
        if (code.startsWith("typed")) {
          expect(engine.memory!.pendingActions()).toEqual([]);
          expect(engine.memory!.unverifiedCursor).toBeUndefined();
          expect(engine.history()[0]?.executedCommands).toHaveLength(1);
          expect(engine.history()[0]?.notes ?? []).not.toContain(
            "unverified_before_user_override",
          );
        }
      } finally {
        await client.close();
        await engine.stop();
      }
    },
  );

  it("does not copy a protected answer into history on a mid-answer grant", async () => {
    let finish!: () => void;
    const pending = new Promise<void>((r) => {
      finish = r;
    });
    const inputs: PlannerTurnInput[] = [];
    const engine = new SkydiveEngine({
      settings: { mode: "drive", provider: "fake" },
      modelAdapter: {
        provider: "fake",
        model: "paused",
        id: "paused",
        supportsVision: true,
        async *planStream(input) {
          inputs.push(input);
          if (inputs.length === 1) await pending;
          yield 'done "Private answer"\n';
        },
      },
    });
    const client = await connect(engine);
    try {
      const blocked = once(engine, "inputNack");
      client.sendJson("computer.input.nack", {
        reason: "secure_input",
        held_released: [],
      });
      await blocked;
      const status = once(engine, "permissions");
      const permissions = {
        accessibility: "granted",
        microphone: "granted",
        relaunch_required: false,
      } as const;
      client.sendJson("permissions.status", {
        ...permissions,
        screen_recording: "denied",
        text_only_safe: true,
      });
      await status;
      const first = engine.runTurn("Private question", { fromEditor: true });
      await vi.waitFor(() => expect(inputs).toHaveLength(1));
      const frame = once(engine, "frame");
      client.sendJson("permissions.status", {
        ...permissions,
        screen_recording: "granted",
      });
      client.sendJson("media.frame.meta", observation(1));
      client.sendBinary(BINARY_KIND_JPEG, Date.now(), 1, new Uint8Array([1]));
      await frame;
      finish();
      expect((await first).ok).toBe(true);
      expect((await engine.runTurn("hi", { fromEditor: true })).ok).toBe(true);
      expect(inputs).toHaveLength(2);
      expect(inputs[1]?.sessionHistory).toBeUndefined();
      expect(inputs[1]?.sessionContext).toBeUndefined();
    } finally {
      finish();
      await client.close();
      await engine.stop();
    }
  });

  it("accepts only typed answers after an explicit native recheck without screen recording", async () => {
    const inputs: PlannerTurnInput[] = [];
    const engine = new SkydiveEngine({
      ...temporaryStore(),
      settings: { mode: "drive", provider: "fake" },
      modelAdapter: new FakeModelAdapter({
        scriptedLines: (input) => {
          inputs.push(input);
          return ['done "Hello"'];
        },
      }),
    });
    const client = await connect(engine);
    leaveUncertainAction(engine);
    const previous = engine.history();
    let actions = 0;
    client.on("message", (msg: HostToCompanionMessage) => {
      if (msg.type === "computer.commands") actions++;
    });
    try {
      async function nack() {
        const event = once(engine, "inputNack");
        client.sendJson("computer.input.nack", {
          reason: "secure_input",
          held_released: [],
        });
        await event;
      }
      await nack();
      for (const safe of [false, true]) {
        const status = once(engine, "permissions");
        client.sendJson("permissions.status", {
          screen_recording: "denied",
          accessibility: "granted",
          microphone: "granted",
          relaunch_required: false,
          ...(safe ? { text_only_safe: true } : {}),
        });
        await status;
        expect(engine.getPermissions().text_only_safe).toBeUndefined();
        const turn = once(engine, "turnCompleted");
        client.sendJson("input.text", { text: "press space", source: "typed" });
        expect((await turn)[0].ok).toBe(safe);
      }
      const voice = once(engine, "turnCompleted");
      client.sendJson("input.text", { text: "press space", source: "voice" });
      expect((await voice)[0].ok).toBe(false);
      expect((await engine.runTurn("hi", { fromSpeech: true })).ok).toBe(false);
      expect((await engine.runTurn("hi")).ok).toBe(false);
      expect(engine.history()).toEqual(previous);
      expect(engine.memory!.pendingActions()).toHaveLength(2);
      expect(inputs[0]?.sessionContext).toBeUndefined();
      await nack();
      expect((await engine.runTurn("How are you?")).ok).toBe(false);
      expect(inputs).toHaveLength(1);
      expect(inputs[0]?.purpose).toBe("answer_only");
      expect(actions).toBe(0);
    } finally {
      await client.close();
      await engine.stop();
    }
  });
  it.each([
    ['done "Blue"', "上一条你读到的是什么？"],
    ["done Blue", "上一条你读到的是什么？"],
    ["done Blue", "你读到的颜色是什么？只回答原来的颜色。"],
  ])(
    "keeps recall text-only across restart and disallows desktop actions after %s",
    async (reply, question) => {
      const dir = temporaryStore();
      const first = new SessionMemory(dir);
      first.recordConversation("Read the invitation", "Blue");
      first.close();
      const inputs: PlannerTurnInput[] = [];
      const engine = new SkydiveEngine({
        ...dir,
        settings: { mode: "drive", provider: "fake" },
        modelAdapter: new FakeModelAdapter({
          scriptedLines: (input) => {
            inputs.push(input);
            return inputs.length === 1 ? [reply] : ["click 50 30"];
          },
        }),
      });
      const client = await connect(engine);
      try {
        client.sendJson("media.frame.meta", observation(1));
        client.sendBinary(
          BINARY_KIND_JPEG,
          Date.now(),
          1,
          new Uint8Array([1, 2, 3]),
        );
        await vi.waitFor(() => expect(engine.composition.frameSeq).toBe(1));
        const answer = await engine.runTurn(question, {
          requiresVision: true,
        });
        expect(answer.doneSummary).toBe("Blue");
        expect(inputs[0]?.sessionContext).toContain("Blue");
        expect(inputs[0]?.frameJpeg).toBeUndefined();
        expect(inputs[0]?.axElements).toBeUndefined();
        const denied = await engine.runTurn("What did you just say?");
        expect(denied.ok).toBe(false);
        expect(denied.records).toEqual([]);
      } finally {
        await client.close();
        await engine.stop();
      }
    },
  );

  it("retains verbatim history, notes, pauses and settings, isolated by account", async () => {
    const options = temporaryStore();
    const engine = new SkydiveEngine({
      ...options,
      settings: {
        mode: "drive",
        provider: "fake",
        instantCommandsEnabled: false,
      },
      modelAdapter: new FakeModelAdapter({
        scriptedLines: [
          'say "First answer"',
          'note "Keep observations here"',
          'files write "root/preferences.md" "Prefer large text"',
          'say "Second answer"',
          'done "Saved"',
        ],
      }),
    });
    const raw = "  My private question\nwith punctuation  ";
    const result = await engine.runTurn(raw, { requiresVision: false });
    expect(result.ok).toBe(true);
    expect(engine.history()).toMatchObject([
      {
        userText: raw,
        outcome: "completed",
        replies: ["First answer", "Second answer"],
        summary: "Saved",
      },
    ]);
    expect(engine.memory?.files.read("task/1/notes.md")).toContain(
      "Keep observations",
    );
    expect(engine.memory?.files.read("root/preferences.md")).toBe(
      "Prefer large text",
    );
    engine.appNotes.addNote("Example.app", "Use focus mode");
    expect(engine.updateSetting("pointerQuietPeriodMs", "380").ok).toBe(true);
    const active = engine.memory!.beginTurn("Paused task");
    engine.memory!.noteTakeover();
    engine.memory!.endTurn(active, "paused_by_user");
    const file = engine.memory!.path;
    expect(statSync(file).mode & 0o777).toBe(0o600);
    expect(statSync(file + ".key").mode & 0o777).toBe(0o600);
    await engine.stop();
    for (const member of readdirSync(options.storagePath)) {
      const database = readFileSync(path.join(options.storagePath, member));
      for (const sample of [
        raw,
        "First answer",
        "Keep observations",
        "Use focus mode",
        "Prefer large text",
      ]) {
        expect(database.includes(Buffer.from(sample))).toBe(false);
      }
    }
    const inputs: PlannerTurnInput[] = [];
    const resumed = new SkydiveEngine({
      ...options,
      modelAdapter: new FakeModelAdapter({
        scriptedLines: (input) => {
          inputs.push(input);
          return ['say "Resumed"', 'done "Finished"'];
        },
      }),
    });
    try {
      expect(resumed.getSettingsState().pointerQuietPeriodMs).toBe(380);
      expect(resumed.appNotes.getNotesForApp("Example")).toEqual([
        "Use focus mode",
      ]);
      expect(resumed.listTasks().map((t) => t.stopReason)).toEqual([
        "paused",
        "success",
      ]);
      expect(resumed.history()[1]).toMatchObject({
        interrupted: true,
        outcome: "paused_by_user",
      });
      resumed.activateTask(active.taskId);
      await resumed.runTurn("Continue", { requiresVision: false });
      for (const sample of [
        "First answer",
        "Second answer",
        "Keep observations",
        "Prefer large text",
        "PAUSED when user",
      ]) {
        expect(inputs[0]?.sessionContext).toContain(sample);
      }
      const other = new SessionMemory(temporaryStore());
      expect(other.history()).toEqual([]);
      expect(other.files.list()).toEqual([]);
      other.close();
      resumed.clearMemory();
      expect(resumed.history()).toEqual([]);
      expect(resumed.memory?.files.list()).toEqual([]);
      expect(resumed.appNotes.listAll()).toEqual([]);
      expect(resumed.listTasks()).toEqual([]);
    } finally {
      await resumed.stop();
    }
    const empty = new SessionMemory(options);
    expect(empty.settings?.pointerQuietPeriodMs).toBe(380);
    expect(empty.readAppNotes()).toEqual([]);
    expect(empty.history()).toEqual([]);
    empty.clearMemory({ resetSettings: true });
    expect(empty.settings).toBeUndefined();
    empty.close();
  });

  it("restores saved settings ahead of defaults and synchronizes reset with the companion", async () => {
    const options = temporaryStore();
    const first = new SkydiveEngine({
      ...options,
      settingsDefaults: { mode: "dry-run", provider: "fake" },
    });
    expect(first.updateSetting("mode", "guide").ok).toBe(true);
    expect(first.updateSetting("pointerQuietPeriodMs", "380").ok).toBe(true);
    expect(first.updateSetting("displayFrameRate", "6").ok).toBe(true);
    await first.stop();
    const resumed = new SkydiveEngine({
      ...options,
      settingsDefaults: {
        mode: "drive",
        pointerQuietPeriodMs: 500,
        provider: "fake",
      },
      settings: { displayFrameRate: 8 },
    });
    const client = await connect(resumed);
    const messages: HostToCompanionMessage[] = [];
    client.on("message", (message) => messages.push(message));
    try {
      expect(resumed.getSettingsState()).toMatchObject({
        mode: "guide",
        pointerQuietPeriodMs: 380,
        displayFrameRate: 8,
      });
      resumed.resetAll();
      expect(resumed.getSettingsState()).toMatchObject({
        mode: "drive",
        pointerQuietPeriodMs: 500,
        displayFrameRate: 8,
      });
      await vi.waitFor(() =>
        expect(messages).toContainEqual(
          expect.objectContaining({
            type: "settings.response",
            data: expect.objectContaining({
              mode: "drive",
              frame_rate: 8,
              quiet_periods: expect.objectContaining({ pointer_ms: 500 }),
            }),
          }),
        ),
      );
      expect(resumed.memory?.settings).toBeUndefined();
    } finally {
      await client.close();
      await resumed.stop();
    }
  });

  it("pages stable history cursors, bounds explicit attachments and expires media after 30 days", () => {
    const options = temporaryStore();
    const now = Date.now();
    const clock = vi.spyOn(Date, "now").mockReturnValue(now);
    onTestFinished(() => {
      clock.mockRestore();
    });
    const store = new SessionMemory(options);
    const sample = Buffer.alloc(ATTACHMENT_BYTES, 7);
    sample.write("test-only-private-attachment");
    for (const question of ["One", "Two", "Three"])
      store.recordConversation(question, "Answer");
    const page = store.historyPage({ limit: 2 });
    expect(page.items.map((i) => i.userText)).toEqual(["Two", "Three"]);
    const turn = store.beginTurn("Unknown result");
    const pending = store.beforeDispatch("cmd1", "click")!;
    store.endTurn(turn, "incomplete");
    const media = store.addAttachment(1, "image/jpeg", sample);
    const unresolved = store.addAttachment(
      turn.id,
      "audio/wav",
      Buffer.from("private-audio"),
    );
    expect(() =>
      store.addAttachment(1, "audio/wav", new Uint8Array(0)),
    ).toThrow("INVALID_ATTACHMENT");
    expect(() =>
      store.addAttachment(1, "audio/wav", new Uint8Array(ATTACHMENT_BYTES + 1)),
    ).toThrow("INVALID_ATTACHMENT");
    expect(() => store.addAttachment(999, "image/jpeg", sample)).toThrow(
      "HISTORY_WINDOW_NOT_FOUND",
    );
    const previous = store.historyPage({ before: page.nextBefore, limit: 2 });
    expect(previous.items).toMatchObject([
      { userText: "One", attachments: [media] },
    ]);
    expect(previous.nextBefore).toBeUndefined();
    const file = store.path;
    store.close();
    const raw = readFileSync(file);
    expect(raw.includes("test-only-private-attachment")).toBe(false);
    expect(raw.includes("private-audio")).toBe(false);
    const loaded = new SessionMemory(options);
    try {
      const chunks = [...loaded.attachmentChunks(media.id, 256 * 1024)];
      expect(chunks).toHaveLength(32);
      expect(Buffer.concat(chunks).equals(sample)).toBe(true);
      expect(loaded.context()).not.toContain("private-audio");
      clock.mockReturnValue(now + HISTORY_RETENTION_MS);
      expect(loaded.readAttachment(media.id)).toBeUndefined();
      expect(loaded.pruneExpiredHistory()).toBe(3);
      expect(loaded.history()).toMatchObject([
        { pending: ["click"], attachments: [] },
      ]);
      expect(loaded.listTasks()).toHaveLength(1);
      expect(loaded.readAttachment(unresolved.id)).toBeUndefined();
      expect(() => [...loaded.attachmentChunks(unresolved.id)]).toThrow(
        "ATTACHMENT_UNAVAILABLE",
      );
      loaded.resolveAction(pending, "not_executed");
      loaded.clearMemory();
      expect(loaded.history()).toMatchObject([
        { pending: [], attachments: [] },
      ]);
      expect(loaded.listTasks()).toMatchObject([{ stopReason: "paused" }]);
      expect(loaded.pruneExpiredHistory()).toBe(1);
      expect(loaded.listTasks()).toEqual([]);
    } finally {
      loaded.close();
    }
  });

  it("clears only shared notes and completed tasks, retaining paused work and outstanding receipts after restart", () => {
    const options = temporaryStore();
    const memory = new SessionMemory(options);
    memory.files.write("root/preferences.md", "shared");
    const finished = memory.requestTask("finished", 71);
    memory.files.write("task/" + finished.id + "/notes.md", "done note");
    memory.endTurn(memory.beginTurn("completed", finished.id), "completed");
    const paused = memory.requestTask("paused", 72);
    const item = memory.beginTurn("pause here", paused.id);
    memory.note("keep");
    memory.endTurn(item, "paused_by_user");
    const interrupted = memory.beginTurn("interrupted");
    const receipt = memory.beforeDispatch("sent-once", "save")!;
    memory.endTurn(interrupted, "unexpectedExit");
    const queued = memory.requestTask("queued");
    const open = memory.beginTurn("editing");
    memory.clearMemory();
    expect(() => memory.resolveAlias(71)).toThrow("UNKNOWN_VOICE_ALIAS");
    expect(memory.resolveAlias(72)).toBe(paused.id);
    expect(memory.currentTaskId).toBe(open.taskId);
    memory.close();
    const reloaded = new SessionMemory(options);
    try {
      expect(reloaded.history().map((t) => t.userText)).toEqual([
        "pause here",
        "interrupted",
        "editing",
      ]);
      expect(reloaded.getTask(queued.id)).toMatchObject({
        state: "done",
        stopReason: "appQuit",
        hidden: false,
      });
      expect(reloaded.getTask(open.taskId).stopReason).toBe("appQuit");
      expect(reloaded.getTask(interrupted.taskId).stopReason).toBe(
        "unexpectedExit",
      );
      expect(reloaded.pendingActions()).toMatchObject([
        { id: receipt, summary: "save" },
      ]);
      expect(reloaded.files.list()).toEqual([]);
      expect(reloaded.files.list("task/" + finished.id)).toEqual([]);
      expect(reloaded.files.list("task/" + paused.id)).toHaveLength(1);
      expect(reloaded.files.read("task/" + paused.id + "/notes.md")).toContain(
        "keep",
      );
      expect(() => reloaded.activateTask(interrupted.taskId)).toThrow();
    } finally {
      reloaded.close();
    }
  });

  it("keeps the reachable note graph including cycles but drops it after unlinking", () => {
    const memory = new SessionMemory(temporaryStore());
    try {
      memory.recordConversation("First", "done");
      memory.recordConversation("Second", "done");
      const paused = memory.beginTurn("paused");
      memory.files.write("task/1/a.md", "See task/2/b.md");
      memory.files.write("task/2/b.md", "See task/1/a.md");
      memory.note("See task/1/a.md");
      memory.endTurn(paused, "stopped");
      memory.clearMemory();
      expect(memory.listTasks()).toHaveLength(3);
      memory.files.write("task/3/notes.md", "No dependencies");
      memory.clearMemory();
      expect(memory.listTasks()).toMatchObject([{ id: 3 }]);
    } finally {
      memory.close();
    }
  });

  it("allows an interrupted writer to close without overwriting recovery", () => {
    const options = temporaryStore();
    const stale = new SessionMemory(options);
    stale.beginTurn("Writer A");
    const current = new SessionMemory(options);
    try {
      expect(() => stale.close()).not.toThrow();
      expect(current.history()[0]?.outcome).toBe("unexpectedExit");
    } finally {
      current.close();
    }
  });

  it("prioritizes root preferences and resumes a selected task outside the recent window", () => {
    const store = new SessionMemory();
    try {
      const active = store.beginTurn("Original task");
      store.noteReply("Pick up this previous response");
      store.note("Original note");
      store.endTurn(active, "paused_by_user");
      for (let i = 0; i < 30; ++i)
        store.recordConversation("Later " + i, "Reply " + i);
      expect(store.context()).not.toContain("Original task");
      store.activateTask(active.taskId);
      expect(store.context()).toContain("Original task");
      expect(store.context()).toContain("Pick up this previous response");
      expect(store.context()).toContain("Original note");
      store.files.write("root/preferences.md", "Prefer dark mode");
      store.files.write("root/memory.md", "Remember this");
      for (const limit of [350, 400, 500, 700, 1024, 2048]) {
        const snapshot = store.bootstrap(limit);
        expect(Buffer.byteLength(JSON.stringify(snapshot))).toBeLessThanOrEqual(
          limit,
        );
        expect(snapshot.files.map((f) => f.path)).toEqual(
          expect.arrayContaining(["root/preferences.md", "root/memory.md"]),
        );
        expect(snapshot.tasks.length + snapshot.deferredTasks.length).toBe(31);
      }
    } finally {
      store.close();
    }
  });

  it("rejects stale writers and orders duplicate or delayed receipts by dispatch", () => {
    const options = temporaryStore();
    const first = new SessionMemory(options);
    const turn = first.beginTurn("One two");
    const id = first.beforeDispatch("a", "first")!;
    first.beforeDispatch("b", "second");
    first.beforeDispatch("c", "skipped");
    first.acknowledge("b", true);
    first.acknowledge("b", false);
    first.acknowledge("c", false);
    first.acknowledge("never-sent", true);
    expect(first.pendingActions()).toMatchObject([{ id, summary: "first" }]);
    first.endTurn(turn, "completed");
    expect(first.history()[0]).toMatchObject({
      outcome: "incomplete",
      executedCommands: ["second"],
      pending: ["first"],
    });
    const second = new SessionMemory(options);
    try {
      expect(() => first.files.write("root/blocked", "x")).toThrow(
        "WRITER_EPOCH_STALE",
      );
      second.acknowledge("a", true);
      expect(second.hasPendingActions()).toBe(true);
      expect(() => second.activateTask(turn.taskId)).toThrow(
        "ACTION_RESULT_UNKNOWN",
      );
      second.resolveAction(id, "executed");
      second.resolveAction(id, "executed");
      expect(second.history()[0]?.executedCommands).toEqual([
        "first",
        "second",
      ]);
      expect(second.hasPendingActions()).toBe(false);
      second.activateTask(turn.taskId);
    } finally {
      first.close();
      second.close();
    }
  });

  it("refuses a live process's account without disturbing its queued tasks or receipts", () => {
    const options = temporaryStore();
    const memory = new SessionMemory(options);
    try {
      const turn = memory.beginTurn("First process");
      const queued = memory.requestTask("Still waiting");
      const pending = memory.beforeDispatch("one", "sent once");
      const before = writerState(memory.path);
      expect(probeWriter(options)).toContain("ACCOUNT_WRITER_BUSY");
      expect(writerState(memory.path)).toEqual(before);
      expect(memory.getTask(turn.taskId).state).toBe("active");
      expect(memory.getTask(queued.id).state).toBe("queued");
      expect(memory.pendingActions()).toMatchObject([{ id: pending }]);
      memory.acknowledge("one", true);
      expect(memory.history()[0]).toMatchObject({
        outcome: "active",
        executedCommands: ["sent once"],
        pending: [],
      });
    } finally {
      memory.close();
    }
    expect(probeWriter(options)).toBe("appQuit");
  });

  it("checks a legacy v4 owner's PID before adding a process marker", () => {
    const options = temporaryStore();
    const initial = new SessionMemory(options);
    initial.beginTurn("Existing task");
    initial.close();
    const legacy = writerState(
      initial.path,
      `ALTER TABLE history_session DROP COLUMN writer_process;
       UPDATE history_session SET writer_pid=${process.pid}`,
    );
    expect(probeWriter(options)).toContain("ACCOUNT_WRITER_BUSY");
    expect(writerState(initial.path)).toEqual(legacy);
    writerState(initial.path, "UPDATE history_session SET writer_pid=NULL");
    expect(probeWriter(options)).toBe("appQuit");
    expect(writerState(initial.path)).toMatchObject({
      writer_pid: null,
      writer_process: null,
    });
  });

  it.skipIf(process.platform !== "darwin")(
    "recognizes a recycled PID by its original process start time",
    () => {
      const options = temporaryStore();
      const initial = new SessionMemory(options);
      initial.beginTurn("Existing task");
      initial.close();
      writerState(
        initial.path,
        `UPDATE history_session SET writer_pid=${process.pid},
      writer_process='ps:lstart:Thu Jan  1 00:00:01 1970'`,
      );
      expect(probeWriter(options)).toBe("appQuit");
    },
  );

  it("recovers after SIGKILL without replay or stale authorization", () => {
    const options = temporaryStore();
    const child = runStoreProcess(
      options,
      `
      const store=new SessionMemory({storagePath:dir});
      store.beginTurn("Before crash");
      store.requestTask("Queued before crash");
      store.note("persistent");
      store.noteReply("Partial reply");
      store.beforeDispatch("c1","verify button");
      process.kill(process.pid,"SIGKILL");
    `,
    );
    expect(child.signal, child.stderr).toBe("SIGKILL");
    const recovered = new SessionMemory(options);
    try {
      expect(recovered.history()[0]).toMatchObject({
        userText: "Before crash",
        outcome: "unexpectedExit",
        replies: ["Partial reply"],
        pending: ["verify button"],
      });
      expect(recovered.getTask(1)).toMatchObject({
        state: "done",
        stopReason: "unexpectedExit",
        hidden: false,
      });
      expect(recovered.files.read("task/1/notes.md")).toBe("persistent\n");
      expect(recovered.getTask(2)).toMatchObject({
        state: "done",
        stopReason: "unexpectedExit",
        hidden: false,
      });
      expect(() => recovered.activateTask(1)).toThrow("ACTION_RESULT_UNKNOWN");
      recovered.resolveAction(
        recovered.pendingActions()[0]!.id,
        "not_executed",
      );
      expect(recovered.activateTask(1).state).toBe("active");
      expect(recovered.history()[0]?.executedCommands).toEqual([]);
    } finally {
      recovered.close();
    }
  });

  it("keeps virtual operations atomic, supports task aliases and paginates the 7 MiB bootstrap", () => {
    const store = new SessionMemory();
    try {
      const handle = store.beginTurn("Active task");
      store.requestTask("Queue this", 9);
      expect(store.resolveAlias(9)).toBe(2);
      const task = (...args: string[]) =>
        JSON.parse(runMemoryCommand(store, "task", args)) as unknown;
      expect(task("title", "@9", "Renamed")).toMatchObject({
        title: "Renamed",
      });
      expect(task("finish", "@9")).toMatchObject({ stopReason: "success" });
      expect(task("dismiss", "@9")).toMatchObject({
        hidden: true,
        stopReason: "success",
      });
      expect(store.listTasks()).toHaveLength(1);
      expect(task("queue", "@9")).toMatchObject({
        hidden: false,
        state: "queued",
      });
      expect(store.listTasks({ state: "queued" })).toHaveLength(1);
      const command = (...args: string[]) =>
        JSON.parse(runMemoryCommand(store, "files", args)) as unknown;
      command("write", "current/a", "one\ntwo\n");
      command("append", "current/a", "three\n");
      expect(command("read", "current/a", "1", "1")).toBe("two");
      expect(command("list", "current")).toEqual(["task/1/a"]);
      expect(command("search", "current", "three")).toEqual([
        { path: "task/1/a", line: 3, text: "three" },
      ]);
      command(
        "patch",
        JSON.stringify([
          {
            op: "update",
            path: "current/a",
            moveTo: "current/b",
            chunks: [{ anchor: "one", lines: ["-two", "+new"] }],
          },
          { op: "add", path: "root/c", text: "added" },
        ]),
      );
      expect(store.files.read("task/1/b")).toBe("one\nnew\nthree\n");
      expect(() =>
        store.files.patch([
          { op: "delete", path: "root/c" },
          { op: "delete", path: "root/missing" },
        ]),
      ).toThrow();
      expect(store.files.read("root/c")).toBe("added");
      for (const name of [
        "task/0/a",
        "task/9999/file",
        "root/../secret",
        "root//x",
        "/etc/passwd",
        "root/x\\file",
      ]) {
        expect(() => store.files.write(name, "bad")).toThrow();
      }
      store.files.write("root/large", "a".repeat(BOOTSTRAP_BYTES));
      store.files.write("root/memory.md", "Keep this");
      const snapshot = store.bootstrap();
      expect(Buffer.byteLength(JSON.stringify(snapshot))).toBeLessThanOrEqual(
        BOOTSTRAP_BYTES,
      );
      expect(snapshot.deferredFiles).toEqual(["root/large"]);
      expect(snapshot.files[0]?.path).toBe("root/memory.md");
      expect(snapshot.tasks[0]?.id).toBe(handle.taskId);
      expect(store.files.read("root/large").length).toBe(BOOTSTRAP_BYTES);
    } finally {
      store.close();
    }
  });
});

describe("memory at the companion boundary", () => {
  it("returns virtual reads to the next model step without native dispatch", async () => {
    const calls: PlannerTurnInput[] = [];
    const engine = new SkydiveEngine({
      ...temporaryStore(),
      settings: {
        mode: "drive",
        provider: "fake",
        instantCommandsEnabled: false,
      },
      modelAdapter: new FakeModelAdapter({
        scriptedLines: (input) => {
          calls.push(input);
          return calls.length === 1
            ? ['files read "root/reference.md"']
            : ['say "Answer from file"', 'done "Read"'];
        },
      }),
    });
    try {
      engine.memory!.files.write("root/reference.md", "Read me on demand");
      const result = await engine.runTurn("Recall the reference", {
        requiresVision: false,
        maxTurns: 2,
      });
      expect(result.ok).toBe(true);
      expect(calls).toHaveLength(2);
      expect(buildFencedPlannerPrompt(calls[0]!).user).toContain("files read");
      expect(calls[0]?.sessionContext ?? "").not.toContain("Read me on demand");
      expect(calls[1]?.feedback?.join(" ")).toContain("Read me on demand");
      expect(engine.memory?.hasPendingActions()).toBe(false);
      expect(engine.history()[0]?.executedCommands).toEqual([]);
    } finally {
      await engine.stop();
    }
  });

  it.each(["ok", "effect_unknown", "secure_input", "protected_app"] as const)(
    "uses the native %s receipt exactly once",
    async (code) => {
      const engine = new SkydiveEngine({
        ...temporaryStore(),
        awaitCommandResults: false,
        settings: {
          mode: "drive",
          provider: "fake",
          instantCommandsEnabled: false,
        },
        modelAdapter: new FakeModelAdapter({
          scriptedLines: ["click 30 40 left", 'done "Finished"'],
        }),
      });
      const client = await connect(engine);
      const labels: string[] = [];
      const failures: string[] = [];
      let dispatched = 0;
      client.on("message", (packet: HostToCompanionMessage) => {
        if (
          packet.type === "computer.label.updated" &&
          packet.data.state === "error"
        )
          failures.push(packet.data.label);
        if (
          packet.type === "computer.label.updated" &&
          packet.data.label.includes("Verify the previous action")
        )
          labels.push(packet.data.state);
        if (packet.type !== "computer.commands") return;
        dispatched++;
        const receipt = { cmd_id: packet.data.cmd_id, ok: code === "ok", code };
        client.sendJson("computer.command.results", receipt);
        client.sendJson("computer.command.results", receipt);
      });
      try {
        await engine.runTurn("Press once", {
          requiresVision: false,
          maxTurns: 2,
        });
        expect(dispatched).toBe(1);
        expect(engine.history()[0]?.executedCommands).toEqual(
          code === "ok" ? ["click 30 40 left"] : [],
        );
        expect(engine.memory?.hasPendingActions()).toBe(
          code === "effect_unknown",
        );
        if (code === "effect_unknown")
          await vi.waitFor(() =>
            expect(failures).toContain(
              "Action not confirmed. Check the screen before continuing.",
            ),
          );
        if (code !== "ok") {
          expect((await engine.runTurn("Do not replay")).cancelledReason).toBe(
            code,
          );
          expect(engine.history()).toHaveLength(1);
          if (code === "effect_unknown")
            await vi.waitFor(() => expect(labels).toEqual(["error"]));
        }
      } finally {
        await client.close();
        await engine.stop();
      }
    },
  );

  it("requires a real receipt in drive mode, even with optimistic legacy options", async () => {
    const options = temporaryStore();
    const engine = new SkydiveEngine({
      ...options,
      awaitCommandResults: false,
      settings: {
        mode: "drive",
        provider: "fake",
        instantCommandsEnabled: false,
      },
      modelAdapter: new FakeModelAdapter({
        scriptedLines: ["click 30 40 left", 'done "Finished"'],
      }),
    });
    const client = await connect(engine);
    const packets: HostToCompanionMessage[] = [];
    client.on("message", (msg: HostToCompanionMessage) => packets.push(msg));
    try {
      const running = engine.runTurn("Press it", {
        requiresVision: false,
        maxTurns: 1,
      });
      await vi.waitFor(() =>
        expect(packets.some((m) => m.type === "computer.commands")).toBe(true),
      );
      expect(engine.memory?.pendingActions()).toHaveLength(1);
      expect(engine.history()[0]?.executedCommands).toEqual([]);
      await client.close();
      await running;
      expect(engine.memory?.pendingActions()).toHaveLength(1);
      expect(engine.history()[0]?.executedCommands).toEqual([]);
    } finally {
      await engine.stop();
    }
    const restarted = new SkydiveEngine({
      ...options,
      settings: { mode: "drive", provider: "fake" },
    });
    try {
      const check = await restarted.runTurn("Do it again", {
        requiresVision: false,
      });
      expect(check.cancelledReason).toBe("effect_unknown");
      expect(restarted.history()).toHaveLength(1);
      restarted.memory!.resolveAction(
        restarted.memory!.pendingActions()[0]!.id,
        "executed",
      );
      expect(restarted.history()[0]?.executedCommands).toEqual([
        "click 30 40 left",
      ]);
    } finally {
      await restarted.stop();
    }
  });

  it.each([
    "clear",
    "escape_killswitch",
    "audio.clear",
    "cancel_audio",
    "hide",
    "launcher_close",
    "mute",
    "mode",
    "speech",
    "typed",
  ] as const)(
    "discards delayed voice classification after %s",
    async (reason) => {
      let complete!: (text: string) => void;
      const deferred = new Promise<string>((resolve) => {
        complete = resolve;
      });
      const classify = vi.fn(() => deferred);
      const model = vi.fn(() => ["done"]);
      const engine = new SkydiveEngine({
        ...temporaryStore(),
        settings: {
          mode: "drive",
          provider: "fake",
          instantCommandsEnabled: false,
        },
        modelAdapter: new FakeModelAdapter({ scriptedLines: model }),
        voiceRouterModel: { classify },
      });
      const client = await connect(engine);
      try {
        engine.memory!.recordConversation(
          "Existing question",
          "Existing answer",
        );
        client.sendJson("input.text", {
          text: "Pending question",
          source: "voice",
        });
        await vi.waitFor(() => expect(classify).toHaveBeenCalledTimes(1));
        if (reason === "clear") engine.clearMemory();
        else if (reason === "mode") engine.updateSetting("mode", "guide");
        else if (reason === "typed") {
          const done = once(engine, "turnCompleted");
          client.sendJson("input.text", {
            text: "New question",
            source: "typed",
          });
          await done;
        } else if (reason === "speech") {
          const holds: number[] = [];
          client.on("message", (msg: HostToCompanionMessage) => {
            if (msg.type === "computer.hold" && !msg.data.held)
              holds.push(msg.data.speech_seq!);
          });
          client.sendJson("voice.speech_onset", { seq: 36 });
          await vi.waitFor(() => expect(holds).toEqual([36]));
        } else if (reason === "hide") {
          engine.open();
          engine.hide();
          engine.open();
        } else if (reason === "launcher_close") {
          engine.open();
          client.sendJson("launcher.state", {
            visible: false,
            working: false,
            returning: true,
            state: "idle",
            settings_ready: true,
          });
          await vi.waitFor(() =>
            expect(engine.getStatus().state).toBe("returning"),
          );
          engine.open();
        } else if (reason === "cancel_audio" || reason === "mute") {
          const received = once(engine, "micState");
          if (reason === "cancel_audio")
            client.sendJson("input.audio.end", {
              commit: false,
              sample_rate: 24000,
            });
          client.sendJson("mic.state", {
            state: reason === "mute" ? "muted" : "off",
          });
          await received;
        } else if (reason === "audio.clear") {
          const received = once(engine, "audioClear");
          client.sendJson("audio.clear", { reason: "escape" });
          await received;
        } else {
          const received = once(engine, "inputNack");
          client.sendJson("computer.input.nack", { reason, held_released: [] });
          await received;
        }
        complete('{"intent":"look"}');
        await new Promise<void>((resolve) => setImmediate(resolve));
        if (reason === "typed") {
          expect(model).toHaveBeenCalledTimes(1);
          return;
        }
        expect(model).not.toHaveBeenCalled();
        expect(engine.history()).toHaveLength(reason === "clear" ? 0 : 1);
        expect(engine.listTasks()).toHaveLength(reason === "clear" ? 0 : 1);
      } finally {
        complete('{"intent":"ignore"}');
        await client.close();
        await engine.stop();
      }
    },
  );

  it("drops protected targets and fences a delayed voice decision across privacy recovery", async () => {
    const decisions: string[] = [];
    const model = vi.fn(() => ['done "Should never run"']);
    let signal: AbortSignal | undefined;
    let complete!: (text: string) => void;
    const route = new Promise<string>((resolve) => {
      complete = resolve;
    });
    const classify = vi.fn(
      async (_payload: string, _prompt: string, abort?: AbortSignal) => {
        signal = abort;
        return route;
      },
    );
    const engine = new SkydiveEngine({
      ...temporaryStore(),
      settings: {
        mode: "drive",
        provider: "fake",
        instantCommandsEnabled: false,
      },
      modelAdapter: new FakeModelAdapter({ scriptedLines: model }),
      voiceRouterModel: { classify },
    });
    const client = await connect(engine);
    engine.on("voiceRouteDecision", () => decisions.push("decision"));
    engine.on("micAudio", () => decisions.push("audio"));
    try {
      const blocked = once(engine, "turnCompleted");
      client.sendJson("input.text", {
        source: "voice",
        text: "Sensitive target",
        target_bundle_id: "com.apple.keychainaccess",
      });
      await blocked;
      expect(classify).not.toHaveBeenCalled();
      client.sendJson("input.text", {
        source: "voice",
        text: "Ordinary speech",
      });
      await vi.waitFor(() => expect(classify).toHaveBeenCalledTimes(1));
      client.sendJson("media.frame.meta", {
        ...observation(1),
        capture_bundle_id: "com.apple.systempreferences",
      });
      await vi.waitFor(() => expect(signal?.aborted).toBe(true));
      expect(() =>
        engine.memory!.files.write("root/memory.md", "sensitive"),
      ).toThrow("MEMORY_PRIVACY_HOLD");
      client.sendBinary(
        BINARY_KIND_MIC_PCM16,
        Date.now(),
        1,
        new Uint8Array([0, 1]),
      );
      client.sendJson("media.frame.meta", observation(2));
      client.sendBinary(
        BINARY_KIND_JPEG,
        Date.now(),
        2,
        new Uint8Array([1, 2]),
      );
      await vi.waitFor(() =>
        expect(engine.frameRing.latestComplete()?.seq).toBe(2),
      );
      expect(engine.memory!.files.get("root/memory.md")).toBeUndefined();
      expect(
        engine.memory!.files.write("root/memory.md", "allowed").revision,
      ).toBe(1);
      complete('{"intent":"look"}');
      await new Promise<void>((resolve) => setImmediate(resolve));
      expect(decisions).toEqual([]);
      expect(model).not.toHaveBeenCalled();
      expect(engine.history()).toEqual([]);
    } finally {
      complete('{"intent":"ignore"}');
      await client.close();
      await engine.stop();
    }
  });

  it.each(["secure_input", "protected_app"] as const)(
    "latches %s until a fresh standard frame, not metadata or stale bytes",
    async (reason) => {
      const options = temporaryStore();
      const requests: PlannerTurnInput[] = [];
      const engine = new SkydiveEngine({
        ...options,
        settings: {
          mode: "drive",
          provider: "fake",
          instantCommandsEnabled: false,
        },
        modelAdapter: new FakeModelAdapter({
          scriptedLines: (input) => {
            requests.push(input);
            return ['say "Answer"', 'done "OK"'];
          },
        }),
      });
      const client = await connect(engine);
      const transcripts: string[] = [];
      engine.on("voiceTranscript", (text: string) => transcripts.push(text));
      try {
        const greeting = await engine.runTurn("Initial", {
          requiresVision: false,
        });
        expect(greeting.ok).toBe(true);
        client.sendJson("media.frame.meta", observation(1));
        client.sendBinary(
          BINARY_KIND_JPEG,
          Date.now(),
          1,
          new Uint8Array([1, 2]),
        );
        await vi.waitFor(() =>
          expect(engine.frameRing.latestComplete()?.seq).toBe(1),
        );
        const secret = "never-feed-this";
        client.sendJson("computer.input.nack", {
          reason,
          interrupt_monotonic_ms: 250,
          held_released: [],
        });
        await vi.waitFor(() => expect(engine.frameRing.size).toBe(0));
        const late: boolean[] = [];
        client.on("message", (msg: HostToCompanionMessage) => {
          if (msg.type === "computer.hold" && msg.data.speech_seq === 999)
            late.push(msg.data.held);
        });
        client.sendJson("voice.speech_onset", { seq: 999 });
        await vi.waitFor(() => expect(late).toEqual([false]));
        expect((await engine.runTurn(secret)).cancelledReason).toBe(reason);
        const done = once(engine, "turnCompleted");
        client.sendJson("input.text", { source: "voice", text: secret });
        const [voice] = (await done) as [TurnRunResult];
        expect(voice.cancelledReason).toBe(reason);
        client.sendBinary(
          BINARY_KIND_MIC_PCM16,
          Date.now(),
          3,
          new Uint8Array([2, 3]),
        );
        client.sendJson("media.frame.meta", observation(2));
        client.sendBinary(
          BINARY_KIND_JPEG,
          Date.now(),
          2,
          new Uint8Array([2, 3]),
        );
        client.sendJson("media.frame.meta", observation(3));
        await vi.waitFor(() => expect(engine.composition.frameSeq).toBe(3));
        expect((await engine.runTurn(secret)).cancelledReason).toBe(reason);
        expect(requests).toHaveLength(1);
        expect(transcripts).toEqual([]);
        expect(engine.history()).toHaveLength(1);
        client.sendBinary(
          BINARY_KIND_JPEG,
          Date.now(),
          3,
          new Uint8Array([3, 4]),
        );
        await vi.waitFor(() =>
          expect(engine.frameRing.latestComplete()?.seq).toBe(3),
        );
        expect(
          (await engine.runTurn("Next", { requiresVision: false })).ok,
        ).toBe(true);
        expect(requests).toHaveLength(2);
        expect(JSON.stringify(requests)).not.toContain(secret);
        expect(JSON.stringify(engine.history())).not.toContain(secret);
        expect(engine.history()).toHaveLength(2);
      } finally {
        await client.close();
        await engine.stop();
      }
    },
  );
});

describe("editor task continuity", () => {
  it("reuses the paused working set only on an explicit continuation and resets for a new request", async () => {
    const calls: PlannerTurnInput[] = [];
    const engine = new SkydiveEngine({
      ...temporaryStore(),
      settings: {
        mode: "drive",
        provider: "fake",
        instantCommandsEnabled: false,
      },
      awaitCommandResults: true,
      maxTurns: 8,
      settleTimeoutMs: 80,
      modelAdapter: new FakeModelAdapter({
        scriptedLines: (input) => {
          calls.push(input);
          return calls.length <= 6 ? ["press tab"] : ['done "observed"'];
        },
      }),
    });
    const client = await connect(engine);
    let seq = 1;
    function update(cmd?: string) {
      client.sendJson("media.frame.meta", {
        ...observation(seq),
        ...(cmd
          ? { verification_cmd_id: cmd, screen_unchanged_after_action: true }
          : {}),
      });
      client.sendBinary(
        BINARY_KIND_JPEG,
        Date.now() / 1000,
        seq,
        new Uint8Array(512).fill(seq),
      );
      seq++;
    }
    client.on("message", (msg: HostToCompanionMessage) => {
      if (msg.type !== "computer.commands") return;
      client.sendJson("computer.command.results", {
        cmd_id: msg.data.cmd_id,
        ok: true,
        status: "succeeded",
        completed_monotonic_ms: (seq - 1) * 100 + 10,
      });
      if (msg.data.cmds[0]?.verb === "press") update(msg.data.cmd_id);
    });
    async function submit(text: string): Promise<TurnRunResult> {
      const pending = once(engine, "turnCompleted");
      client.sendJson("input.text", { source: "typed", text });
      return (await pending)[0];
    }
    try {
      update();
      await vi.waitFor(() =>
        expect(engine.frameRing.latestComplete()?.seq).toBe(1),
      );
      const paused = await submit(
        "Navigate this list and choose the right entry",
      );
      expect(paused.errorCode).toBe("stagnant_ui_loop");
      const selected = calls[0]!.memoryTaskId!;
      expect(engine.memory!.getTask(selected).stopReason).toBe("paused");
      await submit("What did you just say?");
      expect(engine.memory!.getTask(selected).stopReason).toBe("paused");
      const resumed = await submit("\u7ee7\u7eed");
      expect(calls.at(-1)?.memoryTaskId).toBe(calls[0]?.memoryTaskId);
      expect(calls.at(-1)?.history).toHaveLength(6);
      expect(resumed.telemetry?.sideEffectEpoch).toBe(6);
      await submit("What did you just say?");
      expect(calls.at(-1)?.memoryTaskId).toBe(calls[0]?.memoryTaskId);
      await submit("Find my calendar");
      expect(calls.at(-1)?.memoryTaskId).not.toBe(calls[0]?.memoryTaskId);
      expect(calls.at(-1)?.history).toBeUndefined();
      engine.clearMemory();
      await submit("resume");
      expect(calls.at(-1)?.history).toBeUndefined();
    } finally {
      await client.close();
      await engine.stop();
    }
  });
});

describe("privacy boundaries on disk", () => {
  it("rejects private text settings, applies reduced permissions immediately and saves only after recovery", async () => {
    const options = temporaryStore();
    const engine = new SkydiveEngine({
      ...options,
      settings: { provider: "fake", mode: "drive" },
    });
    const client = await connect(engine);
    try {
      expect(engine.updateSetting("mode", "drive").ok).toBe(true);
      const nack = once(engine, "inputNack");
      client.sendJson("computer.input.nack", {
        reason: "secure_input",
        held_released: [],
      });
      await nack;
      expect(engine.updateSetting("systemPrompt", "do not retain").ok).toBe(
        false,
      );
      expect(engine.updateSetting("mode", "guide")).toMatchObject({
        ok: false,
        error: expect.stringContaining("session"),
      });
      expect(engine.memory!.settings?.mode).toBe("drive");
      expect(engine.updateSetting("mode", "drive").ok).toBe(false);
      client.sendJson("media.frame.meta", observation(20));
      client.sendBinary(
        BINARY_KIND_JPEG,
        Date.now() / 1000,
        20,
        new Uint8Array([1, 2]),
      );
      await vi.waitFor(() =>
        expect(engine.memory!.settings?.mode).toBe("guide"),
      );
    } finally {
      await client.close();
      await engine.stop();
    }
    const reopened = new SessionMemory(options);
    try {
      expect(reopened.settings?.mode).toBe("guide");
      expect(reopened.settings?.systemPrompt).not.toContain("do not retain");
    } finally {
      reopened.close();
    }
  });

  it("does not write during a hold, defers only known receipt ids, and drops private notes", () => {
    const options = temporaryStore();
    const memory = new SessionMemory(options);
    try {
      const turn = memory.beginTurn("test privacy");
      memory.files.write("root/preferences.md", "A".repeat(1220));
      memory.files.write("root/memory.md", "\u4e2d");
      expect(memory.contextForTurn().longMemoryBytes).toBe(1203);
      memory.beforeDispatch("before", "click 30 40");
      memory.setPrivacyHold(true);
      const capture = () =>
        readdirSync(options.storagePath)
          .filter((file) => !file.endsWith("-shm"))
          .map((file) => readFileSync(path.join(options.storagePath, file)));
      const before = capture();
      memory.note("private note");
      memory.noteTakeover();
      memory.noteReply("private reply");
      memory.recordConversation("private turn", "private result");
      expect(memory.contextForTurn()).toEqual({ longMemoryBytes: 0 });
      expect(() =>
        memory.files.patch([
          { op: "add", path: "root/other.md", text: "private file" },
        ]),
      ).toThrow("MEMORY_PRIVACY_HOLD");
      expect(() =>
        memory.files.append("root/memory.md", "private append"),
      ).toThrow("MEMORY_PRIVACY_HOLD");
      expect(() => memory.renameTask(turn.taskId, "private rename")).toThrow(
        "MEMORY_PRIVACY_HOLD",
      );
      memory.acknowledge("before", true);
      memory.acknowledge("before", false);
      memory.acknowledge("unknown", true);
      memory.endTurn(turn, "stopped", "private summary");
      expect(memory.hasPendingActions()).toBe(true);
      expect(capture()).toEqual(before);
      memory.setPrivacyHold(false);
      expect(memory.hasPendingActions()).toBe(false);
      expect(memory.history()).toHaveLength(1);
      expect(memory.history()[0]?.executedCommands).toEqual(["click 30 40"]);
      expect(memory.context()).not.toContain("private");
      expect(memory.files.read("root/memory.md")).toEqual("\u4e2d");
    } finally {
      memory.close();
    }
  });

  it("closing a suspended account preserves unresolved actions without recording the private response", () => {
    const options = temporaryStore();
    const memory = new SessionMemory(options);
    const turn = memory.beginTurn("test close");
    memory.beforeDispatch("a", "press tab");
    memory.setPrivacyHold(true);
    memory.endTurn(turn, "completed", "private response");
    memory.close();
    const reopened = new SessionMemory(options);
    try {
      expect(reopened.pendingActions().length).toBe(1);
      expect(reopened.context()).not.toContain("private response");
      expect(reopened.history()[0]?.outcome).not.toBe("completed");
    } finally {
      reopened.close();
    }
  });
});
