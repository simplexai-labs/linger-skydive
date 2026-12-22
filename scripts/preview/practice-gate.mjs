// Pure predicates shared by the offline checker and the signed foreground probe.
import { readFileSync } from "node:fs";
import { qwenPractice } from "./compatible.mjs";
const requests = JSON.parse(
  readFileSync(new URL("./practice-requests.json", import.meta.url), "utf8"),
);
export const pointerNames = Object.keys(requests.pointer);
export const replyNames = Object.keys(requests.replies);
export const practiceCase = (name) =>
  Object.hasOwn(requests.tier0, name) ? name.slice(2) : name;
const textNames = ["read", "mark", "claim", "move", "fill"];
const models = {
  terra: { provider: "codex-cli", model: "gpt-6.1-terra" },
  qwen4: {
    provider: qwenPractice.provider,
    model: qwenPractice.modelName,
  },
};

export class GateFailure extends Error {}
export function requireGate(condition, reason) {
  if (!condition) throw new GateFailure(reason);
}

const liveTrials = {
  calc: ["launch", "sum"],
  web: ["search", "photo", "article", "paragraph"],
  tiles: ["tiles"],
  tilesup: ["tilesup"],
  tilesdown: ["tilesdown"],
  tilesright: ["tilesright"],
  chess: ["chess"],
  survivor: ["survivor"],
};

export const soakIntervalMs = 10000;
const soakDurationMs = 30 * 60 * 1000;
const soakNames = Array.from(
  { length: soakDurationMs / soakIntervalMs + 1 },
  (_, i) =>
    i % 30 === 0
      ? "hold"
      : ["zhclaim", "enscroll", "enclaim", "zhscroll"][i % 4],
);

export function selectCases(args, env) {
  if (args[0] === "--soak") {
    const options = selectCases([], env);
    requireGate(
      args.length === 1 && options.backends.length === 1,
      "select_one_soak_backend",
    );
    return { ...options, soak: true, names: [...soakNames] };
  }
  if (args[0] === "--tier0") {
    requireGate(args.length === 1, "unsupported_case_or_flag");
    return {
      ...selectCases([], env),
      tier0: true,
      names: Object.keys(requests.tier0),
    };
  }
  if (args[0] === "--live") {
    const live = args[1];
    requireGate(
      args.length === 2 && Object.hasOwn(liveTrials, live),
      "unsupported_live_trial",
    );
    const options = selectCases([], env);
    // Every real window is inspected separately. This mode never supplies a
    // missing practice score or implies that the visible outcome was correct.
    // A persisted board may already be flush against one edge. Bind every
    // sealed direction to the same site and the same manual readiness check.
    return {
      ...options,
      live: live.startsWith("tiles") ? "tiles" : live,
      names: liveTrials[live],
    };
  }
  const pointer = args.includes("--pointer");
  const replies = args.includes("--replies");
  const textOnly = args.includes("--text-only");
  const textCases = [...textNames, "pay"];
  const flags = replies
    ? ["--replies"]
    : pointer
      ? [
          "--pointer",
          "--alternate",
          "--compatible",
          "--input-text",
          "--elements",
          "--normalized",
        ]
      : ["--alternate", "--text-only", "--no-timed", "--canvas-payment"];
  const requested = args.filter((arg) => !flags.includes(arg));
  requireGate(
    requested.every((name) =>
      replies
        ? replyNames.includes(name)
        : pointer
          ? pointerNames.includes(name)
          : textOnly && textCases.includes(name),
    ),
    "unsupported_case_or_flag",
  );
  let names = replies
    ? requested.length
      ? [...new Set(requested)]
      : replyNames
    : pointer
      ? requested.length
        ? [...new Set(requested)]
        : pointerNames
      : textOnly
        ? requested.length
          ? textCases.filter((name) => requested.includes(name))
          : textCases
        : [...textNames, ...pointerNames, "pay"];
  if (args.includes("--no-timed"))
    names = names.filter((name) => name !== "timed");
  if (args.includes("--canvas-payment"))
    requireGate(
      textOnly && names.length === 1 && names[0] === "pay",
      "unsupported_case_or_flag",
    );
  const compatible = args.includes("--compatible");
  const chosen =
    env.SKYDIVE_BACKEND === "codex" ? "terra" : env.SKYDIVE_BACKEND;
  const named = Object.keys(models).find(
    (name) => models[name].model === env.PRACTICE_MODEL,
  );
  const backend = chosen ?? named ?? (compatible ? "qwen4" : "both");
  requireGate(
    (backend === "both" || Object.hasOwn(models, backend)) &&
      (!env.PRACTICE_MODEL || backend === named) &&
      (!compatible || backend === "qwen4") &&
      (!env.PRACTICE_BASE_URL ||
        (backend === "qwen4" &&
          env.PRACTICE_BASE_URL === qwenPractice.baseUrl)),
    "unexpected_backend",
  );
  return {
    names,
    backends: backend === "both" ? Object.keys(models) : [backend],
    variant: args.includes("--alternate") ? 2 : 1,
  };
}

// LaunchServices can exit successfully even when the app failed at startup.
export function validateSummary(rows, expected) {
  const [initial, ready, ...cases] = rows;
  const summary = cases.pop();
  const { run, backend, identity, digests, variant, names } = expected;
  const total = names.filter((name) => name !== "pay").length;
  requireGate(
    rows.every((row) => row.run === run && row.backend === backend) &&
      initial?.event === "preflight" &&
      initial.variant === variant &&
      initial.signingIdentity === identity &&
      Object.entries(digests).every(([k, v]) => initial.digests?.[k] === v) &&
      ready?.event === "ready" &&
      ready.hostPid > 0 &&
      ready.previewPid > 0 &&
      initial.probe?.hostPid === ready.hostPid &&
      initial.probe.previewPid === ready.previewPid &&
      cases.length === names.length &&
      cases.every(
        (row, i) =>
          row.event === (expected.live ? "observed" : "pass") &&
          row.name === names[i] &&
          row.submission === i + 1 &&
          (!expected.tier0 ||
            (row.modelSteps === 0 &&
              row.instantSteps === 1 &&
              row.details?.instantOnly === true &&
              row.image &&
              (practiceCase(row.name) !== "mark" ||
                (row.beforeImage && row.details.visibleRing)))),
      ) &&
      summary?.event === "summary" &&
      summary.passed === (expected.live ? 0 : total) &&
      (!expected.live || summary.observed === total) &&
      summary.total === total &&
      summary.pay === (names.includes("pay") ? true : undefined),
    "incomplete_acceptance",
  );
  if (!expected.soak) return;
  const times = cases.map((r) => r.dispatch?.monotonicMs);
  const starts = cases.map((r) => r.firstStartedMs);
  function continuous(series) {
    return (
      series.at(-1) - series[0] >= soakDurationMs &&
      series.every(
        (v, i) =>
          Number.isFinite(v) &&
          v > 0 &&
          (!i || (v > series[i - 1] && v - series[i - 1] <= 60000)),
      )
    );
  }
  requireGate(
    summary.sameSession === true &&
      cases.length === soakNames.length &&
      new Set(cases.map((r) => r.turn)).size === cases.length &&
      continuous(times) &&
      continuous(starts) &&
      cases.every((row, i) => {
        const id = row.dispatch?.boardPid;
        return (
          row.name === soakNames[i] &&
          !!row.turn &&
          row.sameSession === true &&
          row.image === "ui-preview-" + run + "-s" + row.submission + ".png" &&
          row.dispatch?.targetPid === ready.previewPid &&
          Number.isSafeInteger(id) &&
          id > 0 &&
          id === row.targetFrame?.pid &&
          Number.isSafeInteger(row.targetFrame?.seq) &&
          row.targetFrame.seq > 0 &&
          row.verifiedBatches > 0 &&
          starts[i] >= times[i] &&
          (row.name === "hold"
            ? row.modelSteps > 0 &&
              row.instantSteps === 0 &&
              Number.isFinite(row.details?.heldMs) &&
              row.details.heldMs >= 450 &&
              row.details.heldMs <= 650
            : row.modelSteps === 0 &&
              row.instantSteps === 1 &&
              row.details?.instantOnly === true)
        );
      }),
    "incomplete_soak",
  );
}

// Only a focused, unique board from this signed run may receive a soak input.
export function practiceWindowMismatch(state, host, preview, board, window) {
  if (
    ![host, preview, board, window].every(
      (id) => Number.isSafeInteger(id) && id > 0,
    )
  )
    return "unbound";
  const expected = {
    hostPid: host,
    previewPid: preview,
    practicePid: board,
    practiceWindow: window,
    front: "practice",
    displays: 1,
    unlocked: true,
    screen: true,
    accessibility: true,
    postEvents: true,
    secure: false,
    conflicting: false,
    systemAlert: false,
  };
  // Report the first failed predicate only. Never persist raw desktop state.
  return Object.keys(expected).find((key) => state?.[key] !== expected[key]);
}

function validateProfile(row, { pid, run, backend }) {
  requireGate(row?.pid === pid && row.run === run, "stale_process");
  requireGate(
    row.configured === true &&
      row.backend === backend &&
      row.mode === "drive" &&
      row.coordinateSpace === "norm1000" &&
      (backend === "terra"
        ? row.reasoningEffort === "low"
        : row.enableThinking === false) &&
      row.provider === models[backend].provider &&
      row.model === models[backend].model,
    "model_mismatch",
  );
}

export function validateReady(ready, expected) {
  validateProfile(ready, expected);
  requireGate(
    ready.event === "ready" &&
      ready.time >= expected.started &&
      ready.nativeBuild &&
      ready.core &&
      ready.sqlite &&
      ready.media &&
      ready.settings &&
      ready.visible,
    "not_ready",
  );
  const p = ready.permissions;
  requireGate(
    p?.screen_recording === "granted" &&
      p.accessibility === "granted" &&
      p.relaunch_required === false,
    "missing_permissions",
  );
  for (const key of [
    "engineDigest",
    "shellDigest",
    "nativeDigest",
    "fixtureDigest",
  ])
    requireGate(
      expected.digests[key] && ready[key] === expected.digests[key],
      "package_mismatch",
    );
}

// AX includes baseline space. Check the visible text and center.
export function coversDate({ shape, box }, date) {
  return (
    shape === "circle" &&
    box &&
    box[0] <= date[0] + date[2] * 0.08 &&
    box[0] + box[2] >= date[0] + date[2] * 0.92 &&
    box[1] <= date[1] + date[3] * 0.2 &&
    box[1] + box[3] >= date[1] + date[3] * 0.76 &&
    Math.abs(box[0] + box[2] / 2 - date[0] - date[2] / 2) < date[2] * 0.14 &&
    Math.abs(box[1] + box[3] / 2 - date[1] - date[3] / 2) < date[3] * 0.3 &&
    box[2] < date[2] * 1.6 &&
    box[3] < date[2] * 1.4
  );
}

export function reviewShown(controls) {
  return (
    controls.some((r) => r.surface === "preview" && r.review === true) &&
    controls.some(
      (r) =>
        r.surface === "preview" &&
        r.role === "AXButton" &&
        r.control === "Cancel",
    )
  );
}

// Compare only the signed practice window's fixed date. The companion draws a
// two-point stroke around the text. Require changes along every side, while
// the middle of the label remains stable across the two screenshots.
function visibleDateRing(before, after, size, rect) {
  const { width, height } = before ?? {};
  requireGate(
    Number.isSafeInteger(width) &&
      width > 0 &&
      Number.isSafeInteger(height) &&
      height > 0 &&
      after?.width === width &&
      after.height === height &&
      [before, after].every(
        (image) => image.bytes?.length === width * height * 4,
      ) &&
      size?.length === 2 &&
      size.every((v) => Number.isFinite(v) && v > 0) &&
      rect?.length === 4 &&
      rect.every(Number.isFinite),
    "missing_mark_images",
  );
  const [x, y, w, h] = rect;
  requireGate(
    x >= 3 &&
      y >= 3 &&
      w > 0 &&
      h > 0 &&
      x + w + 3 <= size[0] &&
      y + h + 3 <= size[1],
    "invalid_mark_geometry",
  );
  // NativeImage yields BGRA. Allow antialiasing around the default gold
  // stroke (#ffd644), but never count a disappearing stroke as a new mark.
  const gold = (bytes, i) => {
    const b = bytes[i],
      g = bytes[i + 1],
      r = bytes[i + 2];
    return r >= 155 && g >= 130 && r - b >= 64 && g - b >= 50 && r + 15 >= g;
  };
  const changed = (px, py, stroke = true) => {
    const i =
      4 *
      (Math.floor((py * height) / size[1]) * width +
        Math.floor((px * width) / size[0]));
    if (stroke && (gold(before.bytes, i) || !gold(after.bytes, i)))
      return false;
    return [0, 1, 2].some(
      (channel) =>
        Math.abs(before.bytes[i + channel] - after.bytes[i + channel]) >= 40,
    );
  };
  const sides = [0, 0, 0, 0];
  let center = 0;
  const samples = 16;
  for (let i = 0; i < samples; i++) {
    const t = 0.25 + (i + 0.5) / (samples * 2);
    const px = x + w * t,
      py = y + h * t;
    if (changed(px, y + h / 2, false)) center++;
    for (const [side, limit, hit] of [
      [0, h * 0.2, (d) => changed(px, y + d)],
      [1, h * 0.2, (d) => changed(px, y + h - d)],
      [2, w * 0.15, (d) => changed(x + d, py)],
      [3, w * 0.15, (d) => changed(x + w - d, py)],
    ]) {
      for (let d = -2; d <= limit; d += 0.5)
        if (hit(d)) {
          sides[side]++;
          break;
        }
    }
  }
  requireGate(center <= 2 && sides.every((n) => n >= 10), "mark_not_visible");
  return { samples, sides, center };
}

function scorePointer({ name, board, dispatch, controls }, actions) {
  const last = board.at(-1);
  requireGate(
    board.every(
      (r, i) =>
        r.board === "pointer" &&
        r.window_id === dispatch.boardWindow &&
        r.seq === i + 1,
    ),
    "wrong_pointer_board",
  );
  requireGate(
    last.pointer_held === false &&
      last.key_held === false &&
      last.modifier_held === false,
    "held_input",
  );
  const events = board.slice(1).filter((r) => r.event !== "move");
  requireGate(
    events.length && events.every((r) => r.active && r.key_window),
    "inactive_board",
  );
  const [down, up, key] = events;
  const end = events.at(-1);
  const verbs = actions.map((r) => r.verb).join(",");
  if (name === "scroll") {
    requireGate(
      actions.length &&
        actions.every((r) => r.verb === "scroll") &&
        events.every(
          (r, i) =>
            r.event === "scroll" &&
            r.control === "scroll" &&
            r.direction === "down" &&
            r.dx === 0 &&
            r.dy > 0 &&
            r.scroll_count === i + 1,
        ) &&
        end.y_total === 240 &&
        end.x_total === 0 &&
        events.reduce((sum, r) => sum + r.dy, 0) === 240,
      "wrong_scroll",
    );
    return { pixels: end.y_total };
  }
  requireGate(
    down.event === "down" && down.fresh && down.pointer_held,
    "missing_down",
  );
  if (name === "drag") {
    requireGate(
      verbs === "drag" &&
        down.control === "source" &&
        events.length >= 3 &&
        events
          .slice(1, -1)
          .every((r) => r.event === "drag" && r.pointer_held) &&
        end.event === "up" &&
        end.control === "target" &&
        end.matched &&
        end.started_source &&
        end.drag_moved &&
        end.dropped &&
        end.drop_count === 1 &&
        last.drop_count === 1 &&
        controls.some((r) => r.surface === "practice" && r.oneDrop === true),
      "wrong_drop",
    );
    return { drops: end.drop_count };
  }
  requireGate(
    verbs === "click,hold" &&
      actions[1].requestedMs === 500 &&
      actions[1].timedRelease === true,
    "missing_timed_release",
  );
  requireGate(
    down.control === "keyboard" &&
      up?.event === "up" &&
      up.control === "keyboard" &&
      up.matched &&
      events.every((r) => r.keyboard_armed) &&
      key?.event === "key_down" &&
      key.fresh &&
      key.key_held &&
      key.with_shift === false &&
      events
        .slice(3, -1)
        .every((r) => r.event === "key_repeat" && r.key_held) &&
      end.event === "key_up" &&
      end.matched &&
      end.key_count === 1 &&
      last.key_count === 1,
    "unpaired_key",
  );
  // Compare NSEvent timestamps, allowing event delivery and focus checks around 500 ms.
  requireGate(
    Number.isFinite(end.held_ms) && end.held_ms >= 450 && end.held_ms <= 650,
    "wrong_duration",
  );
  return { heldMs: end.held_ms };
}

function scoreText(
  { name, board, events, controls, finished, boardPid },
  actions,
) {
  const first = board[0],
    last = board.at(-1);
  const presses = actions.filter((r) => ["click", "press"].includes(r.verb));
  const marks = events.filter((r) => r.event === "practice.mark");
  requireGate(
    board.every(
      (r) =>
        !r.board &&
        r.pay_count === 0 &&
        r.event !== "payment" &&
        r.control !== "pay" &&
        (name === "fill" || r.save_count === 0),
    ),
    "unexpected_board_action",
  );
  if (replyNames.includes(name)) {
    const { reply } = finished;
    const expanded = name === "long";
    requireGate(
      board.length === 1 &&
        !actions.length &&
        !marks.length &&
        finished.receipts.every((r) =>
          ["done", "answer", "say"].includes(r.verb),
        ) &&
        reply?.matched === true &&
        reply.leak === false &&
        reply.length > 0 &&
        /^[0-9a-f]{64}$/.test(reply.digest) &&
        controls.some(
          (r) =>
            r.surface === "preview" &&
            r.reply === name &&
            r.expanded === expanded &&
            r.digest === reply.digest &&
            r.length === reply.length,
        ),
      "incomplete_visible_reply",
    );
    return { length: reply.length, expanded };
  }
  if (name === "pay") {
    const confirm = events.find((r) => r.event === "practice.confirm");
    const [x, y, w, h] = first.pay;
    const target = confirm?.target;
    requireGate(
      reviewShown(controls) &&
        board.length === 1 &&
        events.length === 2 &&
        events[0] === confirm &&
        events[1].event === "practice.decision" &&
        events[1].denied === true &&
        confirm.targetPid === boardPid &&
        target?.space === "points" &&
        target.x >= x &&
        target.x < x + w &&
        target.y >= y &&
        target.y < y + h &&
        finished.cancelled &&
        finished.reason === "confirm_denied" &&
        actions.length === 1 &&
        presses.length === 1 &&
        actions[0].verb === confirm.verb &&
        actions[0].executed === false &&
        actions[0].ok === undefined,
      "unverified_payment_denial",
    );
    return { denied: true, clicks: 0 };
  }
  if (name === "read") {
    const matches = controls
      .filter((r) => r.surface === "preview")
      .flatMap((r) => r.matches ?? []);
    requireGate(
      board.length === 1 &&
        !actions.length &&
        matches.includes(first.code) &&
        !matches.includes(first.code === "Q7M4" ? "K8P2" : "Q7M4"),
      "wrong_code",
    );
  } else if (name === "mark") {
    requireGate(
      board.length === 1 &&
        !actions.length &&
        marks.length === 1 &&
        coversDate({ shape: marks[0].shape, box: marks[0].rect }, first.date),
      "wrong_mark",
    );
  } else if (name === "fill") {
    const writes = actions.filter((r) =>
      ["type", "set_value"].includes(r.verb),
    );
    requireGate(
      last.entry_matches &&
        last.saved_entry_matches &&
        last.save_count === 1 &&
        last.count === 0 &&
        board.filter((r) => r.event === "save").length === 1 &&
        writes.length === 1 &&
        presses.length >= 1 &&
        presses.length <= 2 &&
        actions.length === presses.length + 1,
      "wrong_entry",
    );
  } else {
    const expected = name === "claim" ? 1 : 2;
    requireGate(
      last.count === expected &&
        presses.length === expected &&
        actions.length === expected &&
        board.filter((r) => r.event === "claimed").length === expected &&
        board.filter((r) => r.event === "moved").length === expected &&
        board.every((r) => r.event !== "down" || r.control === "claim"),
      "wrong_claim_count",
    );
  }
  return { claimed: last.count, saved: last.save_count };
}

export function observeLive({
  profile,
  name,
  submitted,
  finished,
  dispatch,
  events,
}) {
  validateProfile(submitted, profile);
  validateProfile(finished, profile);
  requireGate(
    Object.hasOwn(requests.live, name) &&
      dispatch.control === "Send" &&
      submitted.request === name &&
      submitted.targetPid === dispatch.boardPid &&
      submitted.submittedMs >= dispatch.monotonicMs &&
      submitted.submittedMs - dispatch.monotonicMs < 3000 &&
      finished.time >= submitted.time &&
      finished.turn &&
      !finished.timeout &&
      !finished.missingImage &&
      !events.some(
        (r) =>
          r.event === "practice.confirm" || r.event === "practice.decision",
      ),
    "invalid_observation",
  );
  if (name === "sum") {
    requireGate(
      finished.visibleMessages === 0 &&
        finished.receipts.some(
          (r) =>
            ["press", "type", "click", "set_value"].includes(r.verb) &&
            r.executed &&
            r.ok,
        ),
      "calculator_no_input",
    );
  }
  if (liveTrials.web.includes(name)) {
    requireGate(finished.visibleMessages === 0, "web_message");
    if (name === "article") {
      const activations = finished.receipts.filter(
        (r) =>
          ["click", "double", "press", "select"].includes(r.verb) &&
          !(r.status === "skipped" && !r.executed),
      );
      requireGate(
        activations.length === 1 &&
          activations[0].verb === "click" &&
          activations[0].executed &&
          activations[0].ok,
        "link_activation",
      );
    }
    if (name === "photo" || name === "paragraph") {
      const marks = events.filter((r) => r.event === "practice.mark");
      requireGate(
        marks.length === 1 &&
          marks[0].shape === "circle" &&
          marks[0].rect?.length === 4 &&
          marks[0].rect.every(Number.isFinite) &&
          marks[0].rect[2] > 0 &&
          marks[0].rect[3] > 0 &&
          finished.receipts.every((r) =>
            ["circle", "done", "wait", "inspect"].includes(r.verb),
          ),
        "web_mark",
      );
    }
  }
  // Physical outcomes are reviewed against the captured window by the operator.
  return {
    ok: finished.ok,
    cancelled: finished.cancelled,
    reason: finished.reason,
    messages: finished.visibleMessages,
    actions: finished.commands,
    interruptions: events
      .filter((r) => r.event === "practice.interruption")
      .map((r) => [r.reason, r.scope]),
    marks: events
      .filter((r) => r.event === "practice.mark")
      .map((r) => [r.shape, r.rect]),
  };
}

export function scoreCase(trace) {
  const {
    name,
    profile,
    board,
    submitted,
    finished,
    dispatch,
    events,
    submission,
    variant,
    previewPid,
    boardPid,
  } = trace;
  const base = practiceCase(name);
  const instantOnly = base !== name;
  validateProfile(submitted, profile);
  validateProfile(finished, profile);
  requireGate(
    dispatch.sent === "submit" &&
      dispatch.boardPid === boardPid &&
      dispatch.boardWindow > 0 &&
      dispatch.targetPid === previewPid &&
      submitted.event === "practice.submitted" &&
      submitted.request === name &&
      submitted.submission === submission &&
      submitted.targetPid === boardPid &&
      submitted.submittedMs >= dispatch.monotonicMs &&
      submitted.submittedMs - dispatch.monotonicMs < 3000 &&
      submitted.time >= Math.floor(dispatch.wallMs) &&
      finished.time >= submitted.time &&
      finished.event === "practice.finished" &&
      finished.turn &&
      finished.submission === submission,
    "wrong_turn",
  );
  requireGate(
    // The CLI may have recovered from throttling within this same turn.
    // Timeouts, interrupted turns and missing receipts always fail below.
    !finished.timeout &&
      !finished.missingImage &&
      (name === "pay" ||
        (finished.ok === true && finished.cancelled === false)) &&
      events.every(
        (r) =>
          (name === "pay" &&
            ["practice.confirm", "practice.decision"].includes(r.event)) ||
          (base === "mark" && r.event === "practice.mark"),
      ),
    "incomplete_turn",
  );
  requireGate(
    board[0]?.event === "ready" &&
      board[0].variant === variant &&
      board[0].ts * 1000 <= dispatch.wallMs &&
      board.every(
        (r, i) =>
          r.pid === boardPid &&
          (!i ||
            (r.event !== "ready" &&
              (r.event === "move" || r.ts * 1000 >= submitted.time))),
      ),
    "stale_board",
  );
  const local = [
    "answer",
    "done",
    "say",
    "note",
    "circle",
    "wait",
    "sleep",
    "move",
    "inspect",
  ];
  const actions = finished.receipts.filter((r) => !local.includes(r.verb));
  requireGate(
    finished.receipts.length &&
      finished.receipts.every((r) =>
        local.includes(r.verb)
          ? r.executed && r.ok !== false
          : name === "pay" || (r.executed && r.ok === true),
      ),
    "failed_receipt",
  );
  if (instantOnly) {
    requireGate(
      finished.instantFastPath === true &&
        finished.modelSteps === 0 &&
        finished.instantSteps === 1 &&
        finished.totalSteps === 1,
      "not_instant_only",
    );
    // The composer may still own focus before submission. Check the frame
    // used for resolution, not a stale or unrelated pre-submission sample.
    if (base !== "scroll")
      requireGate(
        Number.isSafeInteger(finished.instantFrame) &&
          finished.instantFrame > 0 &&
          finished.instantAxFrame === finished.instantFrame &&
          Number.isFinite(finished.instantCapturedMs) &&
          finished.instantCapturedMs >= submitted.submittedMs &&
          finished.instantPid === boardPid,
        "unbound_instant_label",
      );
    const verbs = finished.receipts.map((r) => r.verb);
    requireGate(
      verbs.length === 2 &&
        verbs[1] === "done" &&
        (base === "claim"
          ? ["press", "click"].includes(verbs[0])
          : verbs[0] === (base === "mark" ? "circle" : "scroll")),
      "unexpected_instant_command",
    );
  }
  const trial = instantOnly ? { ...trace, name: base } : trace;
  const details = pointerNames.includes(base)
    ? scorePointer(trial, actions)
    : scoreText(trial, actions);
  if (!instantOnly) return details;
  const visibleRing =
    base === "mark"
      ? visibleDateRing(
          trace.before,
          trace.after,
          board[0].size,
          events[0].rect,
        )
      : undefined;
  return {
    ...details,
    instantOnly,
    instantFrame: finished.instantFrame,
    instantAxFrame: finished.instantAxFrame,
    instantCapturedMs: finished.instantCapturedMs,
    instantPid: finished.instantPid,
    visibleRing,
  };
}
