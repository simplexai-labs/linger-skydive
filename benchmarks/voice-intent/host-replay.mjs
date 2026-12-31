// Real Host, loop and classifier. In-memory companion, synthetic AX and receipts.
// The stream holds the same foreground task open during user follow-ups.
import { readFileSync } from "node:fs";
import { setTimeout as delay } from "node:timers/promises";
import { LiveSkydiveHost } from "../../packages/core/dist/live/host.js";
import { createInMemoryCompanionTransportPair } from "../../packages/core/dist/transport/companion-transport.js";
import { voiceIntentFromEnv } from "../../packages/core/dist/voice/jev-intent.js";
import { BINARY_KIND_JPEG } from "../../packages/core/dist/protocol/types.js";
import * as jpeg from "../../packages/core/dist/live/jpeg-codec.js";
import { followups } from "./followups.mjs";
import { interrupted } from "./interrupted.mjs";
import { playFollowUp } from "./cases.mjs";
const rows = playFollowUp.utterances;
const recorded = process.env.REPLAY_SCORES
  ? readFileSync(process.env.REPLAY_SCORES, "utf8")
      .trim()
      .split("\n")
      .map((line) => JSON.parse(line))
      .filter((r) => r.cache && r.rep === 0 && r.id.startsWith("playFollowUp-"))
  : undefined;
const classifier = recorded
  ? async (input) => recorded[rows.indexOf(input.utterance)]
  : voiceIntentFromEnv(process.env);
if (!classifier && !process.env.BASELINE_ONLY)
  throw Error("Configure SKYDIVE_JEV_BASE_URL");
async function replay(arm, trial, scenario) {
  const takeover = scenario?.group === "interrupted";
  const { hostTransport, createCompanionClient } =
    createInMemoryCompanionTransportPair();
  const stats = {
    arm,
    trial,
    ...(scenario && {
      scenario: scenario.id,
      group: scenario.group,
      starts: [],
      finished: [],
      operations: [],
      choices: [],
      fallbacks: 0,
    }),
    recorded: !!recorded,
    started: 0,
    commands: 0,
    receipt: 0,
    tts: 0,
    decisions: [],
    replies: [],
  };
  let proceed;
  const pending = new Promise((resolve) => {
    proceed = resolve;
  });
  let t;
  const host = new LiveSkydiveHost({
    transport: hostTransport,
    voiceIntent: arm === "jev" ? classifier : false,
    dbPath: ":memory:",
    targetOs: "macos",
    enableHostDirectOpen: false,
    enableLocalScreenCaptureFallback: false,
    settings: {
      mode: "drive",
      voiceMode: "local-live",
      spokenRepliesEnabled: false,
    },
    sttAdapter: {
      id: "disabled",
      async transcribe() {
        throw Error("no mic");
      },
    },
    logger: {
      info(event, f) {
        if (
          scenario &&
          (event === "skydive.voice.intent" ||
            event === "skydive.voice.transition")
        )
          stats.choices.push(f.choice);
        if (event === "skydive.voice.triage")
          stats.decisions.push({
            decision: f.decision,
            ms: performance.now() - t,
          });
      },
      warn(event) {
        if (scenario && event === "skydive.voice.intent_fallback")
          stats.fallbacks++;
      },
      error() {},
    },
    liveModel: {
      async *streamFast() {
        if (takeover && stats.started === 2) {
          yield 'done "routed"\n';
          return;
        }
        if (scenario && stats.started === 2) {
          // Production limits each Fast step to one action. Advance the
          // scripted search only after the preceding simulated receipt.
          const ops = stats.operations.filter(
            (x) => x.task === stats.starts[1]?.taskId && x.ok,
          );
          if (!ops.some((x) => x.verb === "type"))
            yield 'type "technology news"\n';
          else if (!ops.some((x) => x.verb === "press")) yield "press Enter\n";
          else yield 'done "submitted"\n';
          return;
        }
        yield "click 160 100\n";
        await pending;
        yield scenario ? 'done "浏览器已打开。"\n' : 'done "finished"\n';
      },
      async completeSlow() {
        await pending;
        if (
          scenario &&
          !takeover &&
          stats.started === 2 &&
          !stats.operations.some((x) => x.verb === "press" && x.ok)
        ) {
          return {
            content:
              '{"task_completed":false,"should_continue":true,"next_action_plan":"Submit the query"}',
            elapsedMs: 1,
          };
        }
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
  const client = createCompanionClient();
  client.on("message", (msg) => {
    if (msg.type === "say") {
      stats.replies.push({ text: msg.data.text, ms: performance.now() - t });
      if (msg.data.speak) stats.tts++;
    }
    if (msg.type === "computer.commands") {
      stats.commands++;
      if (scenario) {
        queueMicrotask(() =>
          client.sendEnvelope("computer.command.results", {
            cmd_id: msg.data.cmd_id,
            ok: true,
            status: "succeeded",
            code: "ok",
          }),
        );
        return;
      }
      queueMicrotask(() =>
        client.sendEnvelope("computer.command.results", {
          cmd_id: msg.data.cmd_id,
          ok: false,
          code: "cancelled",
          status: "skipped",
          error: "cancelled",
        }),
      );
    }
  });
  host.loop.on((e) => {
    if (e.type === "task.started") {
      stats.started++;
      if (scenario)
        stats.starts.push({
          taskId: e.taskId,
          goal: e.text,
          ms: performance.now() - t,
        });
    }
    if (scenario && e.type === "task.completed")
      stats.finished.push({
        id: e.taskId,
        status: e.status,
        ms: performance.now() - t,
      });
    if (scenario && e.type === "command.result")
      stats.operations.push({
        task: e.taskId,
        verb: e.result.command.verb,
        ok: e.result.ok,
      });

    if (e.type === "command.result" && e.result.command.verb === "click")
      stats.receipt++;
  });
  async function until(f) {
    for (let i = 0; i < 500; i++) {
      if (f()) return;
      await delay(5);
    }
    throw Error("timed out " + JSON.stringify(stats));
  }
  await host.start();
  try {
    client.connect();
    client.sendEnvelope("auth", {
      token: host.authToken,
      protocol_version: 1,
      protocol_minor: 1,
      app_version: "simulation",
      pid: process.pid,
      capabilities: ["protocol.v1.1", "lease.actuator_epoch"],
    });
    client.sendEnvelope("permissions.status", {
      screen_recording: "granted",
      microphone: "granted",
      accessibility: "granted",
      relaunch_required: false,
    });
    const bundle = "com.example.demo";
    const rect = [0, 0, 320, 200];
    client.sendEnvelope("media.frame.meta", {
      seq: 1,
      frame_gen: 1,
      display_id: 1,
      width: 320,
      height: 200,
      scale: 1,
      active_display_rect: rect,
      displays: [{ display_id: 1, rect, scale: 1, is_active: true }],
      frontmost_bundle_id: bundle,
      capture_pid: 4242,
      capture_bundle_id: bundle,
      cursor: { x: 1, y: 1 },
    });
    client.sendBinary(
      BINARY_KIND_JPEG,
      Date.now(),
      1,
      jpeg.encode({
        width: 320,
        height: 200,
        data: Buffer.alloc(320 * 200 * 4, 127),
      }).data,
    );
    client.sendEnvelope("ax.elements", {
      table_id: "mock",
      frame_seq: 1,
      target_pid: 4242,
      target_bundle_id: bundle,
      truncated: false,
      elements: [
        {
          n: 1,
          name: takeover ? "Control" : scenario ? "Browser" : "Play",
          role: "AXButton",
          bounds: [80, 60, 180, 120],
          actions: ["AXPress"],
        },
      ],
    });
    await delay(60);
    if (scenario) {
      const { goal, utterance } = scenario.input;
      t = performance.now();
      const say = (text) =>
        client.sendEnvelope("input.text", { source: "voice", text });
      if (takeover) {
        const first = host.runTurn(goal, { fromSpeech: true });
        await until(() => stats.receipt === 1);
        client.sendEnvelope("computer.input.nack", {
          reason: "user_takeover",
          scope: "pointer",
          held_released: [],
        });
        proceed();
        const outcome = await first;
        stats.at = performance.now() - t;
        say(utterance);
        await until(() => stats.decisions.length > 0);
        const decision = stats.decisions[0].decision;
        if (decision === "new_task")
          await until(() => stats.finished.length === 2);
        else await delay(70);
        stats.expectedRoute = scenario.expectedRoute;
        stats.passed =
          outcome.cancelledReason === "nack:user_takeover" &&
          decision === scenario.expectedRoute &&
          stats.commands === 1 &&
          stats.fallbacks === 0 &&
          stats.tts === 0 &&
          (decision === "new_task"
            ? stats.started === 2 && stats.starts[1].goal === utterance
            : stats.started === 1);
        console.log(JSON.stringify(stats));
        return;
      }
      say(goal);
      await until(() => stats.receipt > 0);
      if (scenario.group === "after") {
        proceed();
        await until(() => stats.finished.length >= 1);
        await delay(30);
      }
      stats.at = performance.now() - t;
      say(utterance);
      await until(() => stats.decisions.length >= 2);
      stats.earlyStart = stats.started > 1 && stats.finished.length === 0;
      proceed();
      if (["queue_task", "new_task"].includes(stats.decisions.at(-1).decision))
        await until(() => stats.finished.length >= 2);
      else await delay(120);
      const [first, second] = stats.starts;
      stats.passed =
        stats.started === 2 &&
        first.goal === goal &&
        second.goal === utterance &&
        stats.finished[0]?.status === "completed" &&
        stats.finished[0]?.ms <= second.ms &&
        stats.finished[1]?.status === "completed" &&
        stats.operations
          .filter((x) => x.task === second.taskId && x.ok)
          .map((x) => x.verb)
          .join(",") === "type,press" &&
        stats.operations.filter((x) => x.task === second.taskId).length === 2 &&
        stats.commands === 3 &&
        stats.fallbacks === 0;
      console.log(JSON.stringify(stats));
      return;
    }
    const turn = host.runTurn(playFollowUp.goal, { fromSpeech: true });
    await until(() => stats.receipt > 0);
    for (const row of [...rows, rows[2]]) {
      const n = stats.decisions.length;
      t = performance.now();
      client.sendEnvelope("input.text", { source: "voice", text: row });
      await until(() => stats.decisions.length > n);
    }
    stats.active = host.loop.hasActiveTask;
    stats.amendments = host.loop.activeGoalAmendments.length;
    console.log(JSON.stringify(stats));
    host.stopSession("user_stop");
    proceed();
    await turn;
  } finally {
    proceed();
    await host.stop();
  }
}
for (let i = 0; i < Number(process.env.REPS || 1); i++) {
  if (process.env.INTERRUPTED) {
    if (recorded || !classifier)
      throw Error("Interruptions require the real classifier");
    for (const row of interrupted().filter((r) => r.input.status === "stopped"))
      await replay("jev", i, row);
    continue;
  }
  if (process.env.FOLLOW_UPS) {
    if (recorded || !classifier)
      throw Error("Follow-ups require the real classifier");
    for (const row of followups().slice(0, 6)) await replay("jev", i, row);
    continue;
  }
  await replay("main", i);
  if (!process.env.BASELINE_ONLY) await replay("jev", i);
}
