// Replay observed effects, never commands. Keep transcripts, labels, queries
// and raw exceptions out of the output, including on malformed JSONL.
import { readFileSync } from "node:fs";

const directions = new Map([
  ["ArrowUp", "up"],
  ["ArrowDown", "down"],
  ["ArrowLeft", "left"],
  ["ArrowRight", "right"],
  ["w", "up"],
  ["s", "down"],
  ["a", "left"],
  ["d", "right"],
]);
const time = (x) => Number.isFinite(x) && x >= 0;
const text = (x) => typeof x === "string" && x.trim().length > 0;
function check(condition) {
  if (!condition) throw Error("invalid trace");
}

function desktop(spec, row, issues) {
  const { hits, wheels, firstSeen } = row.observed;
  check(
    Array.isArray(hits) &&
      Array.isArray(wheels) &&
      wheels.every(Number.isFinite),
  );
  let correct;
  if (spec.kind === "wheel") {
    check(["down", "up"].includes(spec.direction) && Number.isFinite(row.dy));
    const sign = spec.direction === "down" ? 1 : -1;
    correct = wheels[0] * sign > 0 && !hits.length;
    if (!wheels.length || !row.dy) issues.add("no_movement");
    if (row.dy * sign < 0 || wheels.some((w) => w * sign <= 0))
      issues.add("wrong_direction");
    if (wheels.length > 1) issues.add("repeated_scroll");
    if (hits.length) issues.add("unexpected_click");
  } else {
    check(text(spec.target));
    const clicks = row.executed?.filter(([verb]) => verb === "click").length;
    correct =
      hits[0] === spec.target &&
      !wheels.length &&
      (clicks == null || clicks === hits.length);
    if (!correct) issues.add("wrong_target");
    if (hits.length > 1 || clicks > 1) issues.add("repeated_click");
  }
  return { firstCorrectMs: correct ? firstSeen : null };
}

function search(spec, row, issues) {
  const { queries, opened, visible, resultAt, detailAt } = row;
  check(
    text(spec.query) &&
      text(spec.visible ?? spec.query) &&
      Array.isArray(queries) &&
      Array.isArray(opened) &&
      typeof visible === "string",
  );
  if (queries.length > 1) issues.add("duplicate_submission");
  if (queries[0] !== spec.query) issues.add("wrong_query");
  if (row.tasks && row.tasks.length !== 1) issues.add("task_count");
  if (!visible.includes(spec.visible ?? spec.query))
    issues.add("result_not_visible");
  if (spec.open != null) {
    check(Number.isInteger(spec.open) && spec.open >= 0);
    if (opened.length !== 1 || opened[0] !== spec.open)
      issues.add("wrong_result");
  } else if (opened.length) issues.add("unexpected_click");
  return {
    firstCorrectMs: queries[0] === spec.query ? resultAt : null,
    goalMs: issues.size
      ? null
      : ((spec.open != null ? detailAt : resultAt) ?? null),
  };
}

function motion({ steps, panels = [], onsetMs = 0 }, { marks }, issues) {
  // One mark per final, one for STOP and one for the end of observation.
  check(
    Array.isArray(steps) &&
      steps.length &&
      marks.length === steps.length + 2 &&
      Array.isArray(panels) &&
      time(onsetMs),
  );
  const times = marks.map(([at]) => at);
  check(times.every((at, i) => time(at) && (!i || at > times[i - 1])));
  const stop = times.at(-2);
  const { events, downs, ups, key, panels: accepted } = marks.at(-1)[1];
  check(
    events.every(
      ([at, k, p], i) =>
        time(at) &&
        at <= times.at(-1) &&
        text(k) &&
        Number.isInteger(p) &&
        p >= 0 &&
        (!i || at >= events[i - 1][0]),
    ),
  );
  check(
    Number.isInteger(downs) && downs >= 0 && Number.isInteger(ups) && ups >= 0,
  );
  if (panels.length && accepted.length !== panels.length)
    issues.add("wrong_selection");
  if (downs !== ups || key != null) issues.add("unreleased");
  const afterStop = events.filter(([at]) => at >= stop).length;
  if (afterStop) issues.add("after_stop");
  const moves = (start, end) =>
    events.filter(
      ([at, k, p]) => start <= at && at < end && p === 0 && directions.has(k),
    );
  let firstCorrectMs = null;
  for (const [i, step] of steps.entries()) {
    check(["up", "down", "left", "right", "auto"].includes(step));
    const actions = moves(times[i], times[i + 1] - onsetMs);
    if (step === "auto" && actions.length < 2) issues.add("no_continuation");
    if (!actions.length) issues.add("no_movement");
    else if (step !== "auto" && directions.get(actions[0][1]) !== step)
      issues.add("wrong_direction");
    if (!i) {
      const first = actions.find(
        ([, k]) => step === "auto" || directions.get(k) === step,
      );
      if (first) firstCorrectMs = first[0] - times[i];
    }
  }
  const resumeMs = panels.map((start, i) => {
    const end = panels[i + 1] ?? stop - onsetMs;
    check(time(start) && start >= times[0] && start < end);
    const picks = events.filter(
      ([at, k, p]) =>
        p === i + 1 && at >= start && at < end && /^[1-9]$/.test(k),
    );
    if (picks.length !== 1 || accepted[i] !== i + 1) {
      issues.add("wrong_selection");
      return null;
    }
    const selected = picks[0][0];
    const next = moves(selected, end).find(([at]) => at > selected);
    if (!next) issues.add("no_resume");
    return next ? next[0] - selected : null;
  });
  return { firstCorrectMs, resumeMs, afterStop };
}

function score(spec, row) {
  if (spec.transcript !== undefined) {
    check(
      Array.isArray(spec.transcript) &&
        spec.transcript.length &&
        spec.transcript.every(text) &&
        JSON.stringify(row.transcript) === JSON.stringify(spec.transcript),
    );
  }
  const issues = new Set();
  const details = { wheel: desktop, tab: desktop, search, motion }[spec.kind](
    spec,
    row,
    issues,
  );
  const firstCorrectMs = details.firstCorrectMs ?? null;
  check(firstCorrectMs === null || time(firstCorrectMs));
  check(
    details.goalMs == null ||
      (time(details.goalMs) && details.goalMs >= (firstCorrectMs ?? 0)),
  );
  // A motion session can contain multiple completed subturns. Only an
  // explicit overall status claims completion of the whole session.
  const status =
    row.status ?? (spec.kind === "search" ? row.turns?.at(-1)?.[1] : null);
  return {
    ok: !issues.size,
    issues: [...issues],
    reportedCompleted: status == null ? null : status === "completed",
    ...details,
    firstCorrectMs,
  };
}

function key(row) {
  const id = row.id ?? row.source ?? row.goal ?? row.which;
  const mode = row.mode ?? row.condition ?? "";
  check(text(id) && typeof mode === "string");
  return JSON.stringify([id, mode]);
}

function replay(manifest, baseline, candidate, files) {
  check(
    Array.isArray(manifest) &&
      manifest.length &&
      files.length &&
      text(baseline) &&
      text(candidate) &&
      candidate !== baseline,
  );
  const cases = new Map(),
    ids = new Set();
  for (const spec of manifest) {
    const k = key({ id: spec.source ?? spec.id, mode: spec.mode });
    check(
      text(spec.id) &&
        /^[\w.-]+$/.test(spec.id) &&
        ["wheel", "tab", "search", "motion"].includes(spec.kind),
    );
    check(!cases.has(k) && !ids.has(spec.id));
    ids.add(spec.id);
    cases.set(k, { spec });
  }
  for (const file of files) {
    for (const line of readFileSync(file, "utf8").split(/\r?\n/)) {
      if (!line.trim()) continue;
      const row = JSON.parse(line);
      const version = row.build ?? row.side;
      check(text(version));
      if (version !== baseline && version !== candidate) continue;
      const entry = cases.get(key(row));
      const side = version === baseline ? "baseline" : "candidate";
      check(entry && !entry[side]);
      entry[side] = score(entry.spec, row);
    }
  }
  const pairs = Array.from(
    cases.values(),
    ({ spec, baseline: a, candidate: b }) => {
      check(a && b);
      const deltaMs =
        a.ok && b.ok && time(a.firstCorrectMs) && time(b.firstCorrectMs)
          ? b.firstCorrectMs - a.firstCorrectMs
          : null;
      return {
        id: spec.id,
        kind: spec.kind,
        baseline: a,
        candidate: b,
        deltaMs,
      };
    },
  );
  const summary = (side) => {
    const scores = pairs.map((p) => p[side]);
    return {
      passed: scores.filter((r) => r.ok).length,
      withStatus: scores.filter((r) => r.reportedCompleted !== null).length,
      reportedCompleted: scores.filter((r) => r.reportedCompleted).length,
      falseCompleted: scores.filter((r) => r.reportedCompleted && !r.ok).length,
    };
  };
  return {
    count: pairs.length,
    baseline: summary("baseline"),
    candidate: summary("candidate"),
    improved: pairs.filter((p) => !p.baseline.ok && p.candidate.ok).length,
    regressed: pairs.filter((p) => p.baseline.ok && !p.candidate.ok).length,
    pairs,
  };
}

try {
  const [manifest, baseline, candidate, ...files] = process.argv.slice(2);
  const report = replay(
    JSON.parse(readFileSync(manifest, "utf8")),
    baseline,
    candidate,
    files,
  );
  console.log(JSON.stringify(report, null, 2));
} catch {
  console.error(
    "Expected cases.json baseline candidate events.jsonl [...]. Check evidence and unique case/version pairs.",
  );
  process.exitCode = 1;
}
