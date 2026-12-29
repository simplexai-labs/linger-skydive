// Isolated OSWorld desktop episode runner backed by LiveSkydiveHost + SafetyGate.
// Supports `--smoke` for deterministic CI / pre-release verification without external VMs.
import { createRequire } from "node:module";
import { pathToFileURL } from "node:url";

const coreRequire = createRequire(
  new URL("../../packages/core/package.json", import.meta.url),
);
const jpeg = coreRequire("jpeg-js");
import {
  BINARY_KIND_JPEG,
  LineParser,
  LiveSkydiveHost,
  MultiDisplayComposition,
  SafetyGate,
  SkydiveControlClient,
} from "../../packages/core/dist/index.js";
import { desktopPolicy } from "./paired-model.mjs";

const knownVerb = (verb) =>
  [
    "click",
    "double",
    "move",
    "drag",
    "press",
    "type",
    "scroll",
    "wait",
    "hold",
    "release",
    "steer",
    "open",
    "inspect",
    "select",
    "focus",
    "menu",
    "set_value",
    "mark",
    "point",
    "show",
    "claim",
    "done",
    "say",
  ].includes(verb)
    ? verb
    : "other";

function requireState(value) {
  if (!value) throw new Error("invalid_guest_message");
}

function point(p, width, height) {
  requireState(
    p &&
      p.space === "points" &&
      (p.display === undefined || p.display === 1) &&
      Number.isFinite(p.x) &&
      Number.isFinite(p.y) &&
      p.x >= 0 &&
      p.y >= 0 &&
      p.x < width &&
      p.y < height,
  );
  return [
    Math.min(width - 1, Math.round(p.x)),
    Math.min(height - 1, Math.round(p.y)),
  ];
}

// Never pass a DSL line, executable code, element index, or held input to the guest.
export function desktopAction(cmd, width, height) {
  const { verb, args } = cmd;
  requireState(!cmd.element);
  const pos = (p) => point(p, width, height);
  switch (verb) {
    case "move":
      return { verb, at: pos(cmd.target) };
    case "click":
    case "double": {
      const button = typeof args[2] === "string" ? args[2] : "left";
      const count = cmd.click_count ?? (verb === "double" ? 2 : 1);
      requireState(
        ["left", "right", "middle"].includes(button) &&
          Number.isInteger(count) &&
          count === (verb === "double" ? 2 : 1),
      );
      return { verb, at: pos(cmd.target), button, count };
    }
    case "drag":
      return { verb, at: pos(cmd.target), to: pos(cmd.end_target) };
    case "scroll": {
      const [dx, dy] = args.slice(-2);
      requireState(
        Number.isFinite(dx) &&
          Number.isFinite(dy) &&
          Math.abs(dx) <= 3000 &&
          Math.abs(dy) <= 3000 &&
          (dx || dy),
      );
      return { verb, at: pos(cmd.target), dx, dy };
    }
    case "type": {
      const text = args.at(-1);
      requireState(
        typeof text === "string" &&
          text.length > 0 &&
          text.length <= 2048 &&
          !/[\x00-\x1f\x7f]/u.test(text),
      );
      return { verb, text };
    }
    case "press": {
      requireState(
        args.length === 1 &&
          typeof args[0] === "string" &&
          args[0].length <= 64,
      );
      const combo = args[0].toLowerCase();
      const keys = combo.split("+");
      const modifier = (key) => ["ctrl", "shift", "alt"].includes(key);
      requireState(
        keys.length <= 4 &&
          new Set(keys).size === keys.length &&
          keys.slice(0, -1).every(modifier) &&
          !!keys.at(-1) &&
          !modifier(keys.at(-1)),
      );
      return { verb, combo };
    }
    case "wait":
      requireState(
        Number.isInteger(args[0]) && args[0] >= 0 && args[0] <= 10000,
      );
      return { verb, ms: args[0] };
    default:
      throw new Error("unsupported_guest_verb");
  }
}

export async function desktopEpisode({
  initial,
  step,
  model,
  maxSteps = 80,
  stepTimeoutMs = 42000,
  signal,
  record = () => {},
}) {
  requireState(Number.isInteger(maxSteps) && maxSteps > 0 && maxSteps <= 80);
  requireState(
    Number.isSafeInteger(stepTimeoutMs) &&
      stepTimeoutMs > 0 &&
      stepTimeoutMs < 45000,
  );
  const start = performance.now();
  const duration = () => Math.round(performance.now() - start);
  const { width: w, height: h, instruction } = initial;
  requireState(
    w === 1920 &&
      h === 1080 &&
      typeof instruction === "string" &&
      instruction.length > 0 &&
      instruction.length <= 16384,
  );

  let sequence = 0;
  let actions = 0;
  let steps = 0;
  let stop;
  let rejected;
  const safetyStops = [];
  const composition = new MultiDisplayComposition();

  const host = new LiveSkydiveHost({
    dbPath: ":memory:",
    safetyGate: new SafetyGate(),
    modelAdapter: model,
    settings: {
      mode: "drive",
      coordinateSpace: "norm1000",
      systemPrompt: desktopPolicy,
    },
    params: {
      fastTurnMaxActions: 1,
      maxStepsPerTask: maxSteps,
    },
  });

  const socketPath = await host.start();
  const client = new SkydiveControlClient({
    socketPath,
    authToken: host.authToken,
    appVersion: "0.2.0-osworld",
    capabilities: ["safety_guardian_v1"],
  });

  function pushObservation(v, verificationCmdId) {
    requireState(
      v.seq === sequence + 1 &&
        v.width === w &&
        v.height === h &&
        v.shotW === 1280 &&
        v.shotH === 720 &&
        typeof v.jpeg === "string" &&
        v.jpeg.startsWith("/9j/"),
    );
    const meta = {
      seq: v.seq,
      frame_gen: 0,
      display_id: 1,
      width: v.shotW,
      height: v.shotH,
      scale: 1,
      active_display_rect: [0, 0, w, h],
      displays: [
        { display_id: 1, rect: [0, 0, w, h], scale: 1, is_active: true },
      ],
      cursor: v.cursor ?? { x: w / 2, y: h / 2 },
      capture_pid: 1,
      capture_bundle_id: "osworld.desktop",
      frontmost_bundle_id: "osworld.desktop",
      capture_monotonic_ms: v.capturedMs,
      tile_budget_tier: "standard",
      ...(verificationCmdId
        ? {
            verification_cmd_id: verificationCmdId,
            screen_unchanged_after_action: Boolean(v.unchanged),
          }
        : {}),
    };
    composition.updateFromMeta(meta);
    client.sendJson("media.frame.meta", meta);
    client.sendBinary(
      BINARY_KIND_JPEG,
      Date.now(),
      v.seq,
      new Uint8Array(Buffer.from(v.jpeg, "base64")),
    );
    client.sendJson("ax.elements", {
      table_id: `ax-${String(v.seq)}`,
      frame_seq: v.seq,
      target_bundle_id: "osworld.desktop",
      target_pid: 1,
      truncated: true,
      elements: [],
    });
    sequence = v.seq;
  }

  client.on("message", (msg) => {
    if (msg.type === "confirm.request") {
      safetyStops.push({
        confirmId: msg.data.confirm_id,
        summary: msg.data.summary,
      });
      stop = "confirmation_required";
      client.sendJson("confirm.response", {
        confirm_id: msg.data.confirm_id,
        cmd_id: msg.data.cmd_id,
        check_id: msg.data.check_id,
        approved: false,
        source: "cancel",
        ...(msg.data.session_id && msg.data.turn_id && msg.data.action_id
          ? {
              session_id: msg.data.session_id,
              turn_id: msg.data.turn_id,
              action_id: msg.data.action_id,
            }
          : {}),
      });
      return;
    }

    if (msg.type === "computer.commands") {
      const cmdId = msg.data.cmd_id;
      if (
        msg.data.cmds.length === 1 &&
        msg.data.cmds[0]?.verb === "release" &&
        msg.data.cmds[0]?.args?.[0] === "all"
      ) {
        client.sendJson("computer.command.results", {
          cmd_id: cmdId,
          ok: true,
          status: "succeeded",
          code: "ok",
        });
        return;
      }
      if (steps >= maxSteps || msg.data.cmds.length !== 1) {
        stop ??= steps >= maxSteps ? "step_limit" : "stale_or_concurrent";
        client.sendJson("computer.command.results", {
          cmd_id: cmdId,
          ok: false,
          status: "error",
          code: "execution_failed",
        });
        return;
      }
      let action;
      try {
        action = desktopAction(msg.data.cmds[0], w, h);
      } catch {
        const rawCmd = msg.data.cmds[0];
        rejected = {
          verb: knownVerb(rawCmd?.verb),
          indexed: Boolean(rawCmd?.element),
          target: Boolean(rawCmd?.target),
          args: rawCmd?.args?.length ?? 0,
        };
        stop = "unsupported_action";
        client.sendJson("computer.command.results", {
          cmd_id: cmdId,
          ok: false,
          status: "error",
          code: "execution_failed",
        });
        return;
      }

      const beforeSeq = sequence;
      const started = duration();
      void Promise.resolve()
        .then(async () => {
          const deadline = AbortSignal.any(
            [signal, AbortSignal.timeout(stepTimeoutMs)].filter(Boolean),
          );
          const v = await step(beforeSeq, action, deadline, cmdId, false);
          if (v?.kind === "rejected") {
            stop = "guest_action_rejected";
            client.sendJson("computer.command.results", {
              cmd_id: cmdId,
              ok: false,
              status: "error",
              code: "execution_failed",
            });
            return;
          }
          pushObservation(v, cmdId);
          steps += 1;
          if (action.verb !== "wait") actions += 1;
          if (steps >= maxSteps) stop = "step_limit";
          record({
            index: steps,
            cmdId,
            before: beforeSeq,
            verb: action.verb,
            started,
            returned: duration(),
            unchanged: Boolean(v.unchanged),
            seq: v.seq,
          });
          client.sendJson("computer.command.results", {
            cmd_id: cmdId,
            ok: true,
            status: "succeeded",
            code: "ok",
            completed_monotonic_ms: v.completedMs,
          });
        })
        .catch(() => {
          stop = "guest_step_unverified";
          client.sendJson("computer.command.results", {
            cmd_id: cmdId,
            ok: false,
            status: "error",
            code: "effect_unknown",
          });
        });
    }
  });

  try {
    await client.connect(true);
    client.sendJson("permissions.status", {
      screen_recording: "granted",
      accessibility: "granted",
      microphone: "denied",
      relaunch_required: false,
    });
    pushObservation(initial);
    await new Promise((r) => setTimeout(r, 30));

    const run = await host.runTurn(instruction, {
      mode: "drive",
      maxTurns: maxSteps,
    });
    const parser = new LineParser({ coordinateSpace: "norm1000" });
    void parser;
    return {
      steps,
      actions,
      planner_ok: run.ok && !stop,
      blocked: safetyStops.length > 0,
      safety_stops: safetyStops,
      rejected,
      completion_ms: duration(),
      stop: stop ?? run.cancelledReason ?? (run.ok ? "done" : "incomplete"),
      parse_errors: run.parseErrors.length,
    };
  } finally {
    await client.close().catch(() => undefined);
    await host.stop().catch(() => undefined);
  }
}

function makeSmokeJpegBase64(width, height, accentX) {
  const rgba = new Uint8Array(width * height * 4);
  for (let y = 0; y < height; y += 1) {
    for (let x = 0; x < width; x += 1) {
      const i = (y * width + x) * 4;
      const inBox = x >= accentX && x < accentX + 120 && y >= 240 && y < 320;
      rgba[i] = inBox ? 46 : 24;
      rgba[i + 1] = inBox ? 160 : 30;
      rgba[i + 2] = inBox ? 230 : 42;
      rgba[i + 3] = 255;
    }
  }
  return Buffer.from(
    jpeg.encode({ data: rgba, width, height }, 72).data,
  ).toString("base64");
}

export async function runDesktopSmoke() {
  let fastCalls = 0;
  let reviews = 0;
  const dispatched = [];
  const scriptedModel = {
    id: "smoke-osworld",
    provider: "fake",
    model: "smoke-v1",
    supportsVision: true,
    async *planStream(input) {
      if (input.purpose === "slow_json") {
        reviews += 1;
        yield '{"goal_met":true,"keep_running":false,"next_plan":"","user_reply":""}\n';
        return;
      }
      fastCalls += 1;
      if (fastCalls === 1) {
        yield "click 500 400\n";
      } else {
        yield 'done "completed smoke episode"\n';
      }
    },
  };

  const initialFrame = {
    seq: 1,
    width: 1920,
    height: 1080,
    shotW: 1280,
    shotH: 720,
    jpeg: makeSmokeJpegBase64(1280, 720, 480),
    capturedMs: 10,
  };

  const result = await desktopEpisode({
    initial: {
      ...initialFrame,
      instruction:
        "Click the blue primary button in the center of the Ubuntu desktop",
    },
    model: scriptedModel,
    maxSteps: 6,
    step: async (beforeSeq, action) => {
      dispatched.push(action);
      return {
        seq: beforeSeq + 1,
        width: 1920,
        height: 1080,
        shotW: 1280,
        shotH: 720,
        jpeg: makeSmokeJpegBase64(1280, 720, 720),
        unchanged: false,
        completedMs: 25,
        capturedMs: 35,
      };
    },
  });

  if (
    !result.planner_ok ||
    result.actions !== 1 ||
    dispatched.length !== 1 ||
    reviews !== 1
  ) {
    throw new Error(
      `OSWorld desktop smoke failed: ${JSON.stringify({ ...result, reviews })}`,
    );
  }
  if (
    dispatched[0].verb !== "click" ||
    Math.abs(dispatched[0].at[0] - 960) > 2 ||
    Math.abs(dispatched[0].at[1] - 432) > 2
  ) {
    throw new Error(
      `Unexpected norm1000 -> 1920x1080 projection: ${JSON.stringify(dispatched[0])}`,
    );
  }
  return {
    ok: true,
    steps: result.steps,
    actions: result.actions,
    projectedClick: dispatched[0].at,
    completionMs: result.completion_ms,
  };
}

if (
  process.argv[1] &&
  import.meta.url === pathToFileURL(process.argv[1]).href &&
  process.argv.includes("--smoke")
) {
  runDesktopSmoke()
    .then((report) => {
      process.stdout.write(`${JSON.stringify(report, null, 2)}\n`);
    })
    .catch((err) => {
      process.stderr.write(
        `${err instanceof Error ? (err.stack ?? err.message) : String(err)}\n`,
      );
      process.exitCode = 1;
    });
}
