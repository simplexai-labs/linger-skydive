// One PlannerLoop per isolated OSWorld episode. No local input adapter.
import {
  LineParser,
  PlannerLoop,
  FrameRing,
  MultiDisplayComposition,
  DisplayFrameFence,
  GuardianClassifier,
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
      p.display === 1 &&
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
      const button = args[2] ?? "left",
        count = cmd.click_count ?? (verb === "double" ? 2 : 1);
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
      const text = args[0];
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
  const ending = new AbortController();
  const composition = new MultiDisplayComposition(),
    ring = new FrameRing(12);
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
  const bundle = "osworld.desktop";
  const safetyStops = [];
  let rejected;
  let sequence = 0,
    actions = 0,
    steps = 0,
    pending,
    blocked,
    stop,
    closed = false;
  function observe(v, id) {
    requireState(
      v.seq === sequence + 1 &&
        v.width === w &&
        v.height === h &&
        v.shotW === 1280 &&
        v.shotH === 720 &&
        v.jpeg?.startsWith("/9j/") &&
        v.jpeg.length < 8192000 &&
        Number.isFinite(v.capturedMs),
    );
    if (id)
      requireState(
        typeof v.unchanged === "boolean" &&
          Number.isFinite(v.completedMs) &&
          v.capturedMs >= v.completedMs,
      );
    const meta = {
      seq: v.seq,
      frame_gen: 1,
      display_id: 1,
      width: v.shotW,
      height: v.shotH,
      scale: 1,
      active_display_rect: [0, 0, w, h],
      displays: [{ display_id: 1, rect: [0, 0, w, h], scale: 1 }],
      cursor: v.cursor ?? { x: w / 2, y: h / 2 },
      // Let the planner derive the resolution tier (920 tiles). This guest
      // cannot accept an additional request for a zoomed image.
      capture_pid: 1,
      capture_bundle_id: bundle,
      frontmost_bundle_id: bundle,
      capture_monotonic_ms: v.capturedMs,
      ...(id
        ? {
            verification_cmd_id: id,
            screen_unchanged_after_action: v.unchanged,
          }
        : {}),
    };
    composition.updateFromMeta(meta);
    ring.pushMeta(meta);
    ring.pushJpeg(v.seq, Date.now(), Buffer.from(v.jpeg, "base64"));
    sequence = v.seq;
  }
  observe(initial);
  // The VM consumes one observation per command. Buffer a single model
  // response so a second line, a late transport error or a truncated prefix
  // cannot retroactively invalidate an input we have already dispatched.
  const guestModel = {
    id: model.id,
    provider: model.provider,
    model: model.model,
    supportsVision: model.supportsVision,
    release: (s) => model.release?.(s),
    async *planStream(input, signal) {
      requireState(!closed && !stop);
      let reply = "";
      for await (const part of model.planStream(input, signal)) {
        reply += part;
        if (reply.length > 16384) {
          stop = "invalid_guest_command";
          throw new Error(stop);
        }
      }
      signal?.throwIfAborted();
      input.taskSignal?.throwIfAborted();
      input.generationSignal?.throwIfAborted();
      const line = reply.trim();
      const parser = new LineParser({ coordinateSpace: "norm1000" });
      const outcomes = [...parser.push(line), ...parser.flush()];
      if (
        !line ||
        /[\r\n]/u.test(line) ||
        outcomes.length !== 1 ||
        !outcomes[0].ok ||
        outcomes[0].command.line !== line
      ) {
        stop = "invalid_guest_command";
        throw new Error(stop);
      }
      const cmd = outcomes[0].command;
      if (
        ![
          "click",
          "double",
          "drag",
          "move",
          "scroll",
          "type",
          "press",
          "wait",
          "done",
        ].includes(cmd.verb) ||
        cmd.elementIndex !== undefined ||
        (["click", "double", "drag", "move", "scroll"].includes(cmd.verb) &&
          !cmd.targetPoint) ||
        (cmd.verb === "type" && /[\x00-\x1f\x7f]/u.test(cmd.text)) ||
        (cmd.verb === "click" && cmd.clickCount !== 1) ||
        (cmd.verb === "double" &&
          (cmd.clickCount !== 2 || !/^double\s/iu.test(line)))
      ) {
        rejected = {
          verb: knownVerb(cmd.verb),
          indexed: cmd.elementIndex !== undefined,
          target: !!cmd.targetPoint,
          args: cmd.args.length,
        };
        stop = "unsupported_action";
        throw new Error(stop);
      }
      yield line + "\n";
    },
  };
  const planner = new PlannerLoop({
    composition,
    model: guestModel,
    frameRing: ring,
    safetyGate: new GuardianClassifier(),
    fence: new DisplayFrameFence(composition),
    awaitCommandResults: true,
    commandResultTimeoutMs: 45000,
    settleTimeoutMs: 1200,
    turnTimeoutMs: 30 * 60 * 1000,
    onSecurityBlocked: () => {
      blocked = true;
    },
    sink: {
      sendLabelUpdated() {},
      sendSafetyStarted() {},
      sendSafetyFinished(_id, verdict, _check, state) {
        if (state === "allowed") return;
        blocked = true;
        safetyStops.push({
          rule: verdict.rule,
          outcome: verdict.outcome,
          state,
          // A reason suffix may include a label or user input.
          unlabelled: verdict.reason === "unlabelled_sensitive_action",
        });
      },
      sendSay() {},
      sendInkClear() {},
      sendInkDraw() {},
      sendConfirmRequest() {
        blocked = true;
        stop = "confirmation_required";
        queueMicrotask(() => planner.cancelActiveTurn("review_cancelled"));
      },
      sendCommands(data) {
        if (
          closed ||
          pending ||
          stop ||
          signal?.aborted ||
          steps >= maxSteps ||
          data.frame_gen !== 1 ||
          data.mode !== "drive" ||
          data.frame_seq !== sequence ||
          data.cmds.length !== 1
        ) {
          stop ??= steps >= maxSteps ? "step_limit" : "stale_or_concurrent";
          return false;
        }
        let action;
        try {
          action = desktopAction(data.cmds[0], w, h);
        } catch {
          const cmd = data.cmds[0];
          rejected = {
            verb: knownVerb(cmd.verb),
            indexed: !!cmd.element,
            target: !!cmd.target,
            args: cmd.args?.length ?? 0,
          };
          stop = "unsupported_action";
          return false;
        }
        const id = data.cmd_id;
        const before = sequence;
        const started = duration();
        pending = Promise.resolve()
          .then(async () => {
            requireState(!closed && !signal?.aborted);
            const deadline = AbortSignal.any(
              [
                ending.signal,
                signal,
                AbortSignal.timeout(stepTimeoutMs),
              ].filter(Boolean),
            );
            let interrupt;
            const stopped = new Promise((_, reject) => {
              interrupt = () => reject(deadline.reason);
              deadline.addEventListener("abort", interrupt, { once: true });
            });
            let v;
            try {
              deadline.throwIfAborted();
              v = await Promise.race([
                step(before, action, deadline, id),
                stopped,
              ]);
              deadline.throwIfAborted();
            } finally {
              deadline.removeEventListener("abort", interrupt);
            }
            if (closed) return;
            if (
              v.kind === "rejected" &&
              v.seq === before &&
              v.steps === steps &&
              v.ok === false &&
              v.not_dispatched === true &&
              v.controller_calls === 0
            ) {
              pending = undefined;
              stop = "guest_action_rejected";
              planner.handleCommandResult({
                cmd_id: id,
                ok: false,
                status: "error",
                code: "execution_failed",
              });
              planner.cancelActiveTurn("review_cancelled");
              return;
            }
            requireState(
              v.kind !== "rejected" &&
                v.seq === before + 1 &&
                v.steps === steps + 1 &&
                v.ok === true,
            );
            observe(v, id);
            ++steps;
            if (action.verb !== "wait") actions++;
            if (steps === maxSteps) stop = "step_limit";
            record({
              index: steps,
              cmdId: id,
              before,
              verb: action.verb,
              started,
              returned: duration(),
              unchanged: v.unchanged,
              seq: v.seq,
            });
            pending = undefined;
            planner.handleCommandResult({
              cmd_id: id,
              ok: true,
              status: "succeeded",
              completed_monotonic_ms: v.completedMs,
            });
          })
          .catch(() => {
            pending = undefined;
            stop = "guest_step_unverified";
            if (!closed)
              planner.handleCommandResult({
                cmd_id: id,
                ok: false,
                status: "error",
                code: "effect_unknown",
              });
          });
        return true;
      },
    },
  });
  const cancel = () => {
    closed = true;
    planner.cancelActiveTurn("cancelled");
  };
  signal?.throwIfAborted();
  signal?.addEventListener("abort", cancel, { once: true });
  try {
    const run = await planner.runTurn({
      memoryTaskId: 1,
      userText: instruction,
      mode: "drive",
      coordinateSpace: "norm1000",
      requiresVision: true,
      maxTurns: maxSteps,
      systemPrompt: desktopPolicy,
      enableLiveTyping: false,
    });
    // A textual stop can be a request for help. Never treat it as evidence
    // that the guest changed. The official judge runs independently.
    const done = run.records.findLast((r) => r.command.verb === "done");
    const declared = done
      ? done.command.line.trim().toLowerCase() !== "done"
        ? "text"
        : "bare"
      : undefined;
    const blockedCommand = run.records.findLast(
      (r) => !r.executed && ["block", "confirm"].includes(r.verdict.outcome),
    );
    if (run.ok && !stop) {
      if (!actions) stop = "unverified_completion";
      else if (declared === "text") stop = "text_stop";
    }
    const tr = run.telemetry;
    const label = run.errorCode ?? run.cancelledReason;
    const reason = /^[a-z0-9_]{1,65}$/iu.test(label ?? "") ? label : undefined;
    return {
      steps,
      actions,
      planner_ok: run.ok && !stop,
      declaration: declared,
      blocked_verb: blockedCommand
        ? knownVerb(blockedCommand.command.verb)
        : undefined,
      blocked: !!blocked,
      safety_stops: safetyStops,
      rejected,
      completion_ms: duration(),
      stop: stop ?? reason ?? (run.ok ? "done" : "incomplete"),
      parse_errors: tr?.parseErrorCount ?? run.parseErrors.length,
      empty_actions: tr?.emptyActionCount ?? null,
      retries: tr?.validationRetryCount ?? null,
      rounds:
        tr?.steps?.map((s) => ({
          frame: s.frameSeq,
          unchanged: s.unchangedSteps,
          screen_static: s.screenUnchangedAfterAction,
          receipt: s.firstAckMs,
          model: s.modelMs,
          alternative: s.alternativeRequired,
          first: s.firstDeltaMs,
          dispatch: s.firstDispatchMs,
        })) ?? [],
    };
  } finally {
    closed = true;
    signal?.removeEventListener("abort", cancel);
    ending.abort();
    if (pending) await pending;
    ring.clearSensitive();
  }
}
