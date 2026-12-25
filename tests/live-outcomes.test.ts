import { spawnSync } from "node:child_process";
import { mkdtempSync, writeFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { expect, it } from "vitest";

function replay(cases: unknown[], rows: unknown[]) {
  const dir = mkdtempSync(join(tmpdir(), "outcomes-"));
  try {
    const manifest = join(dir, "cases.json");
    const log = join(dir, "events.jsonl");
    writeFileSync(manifest, JSON.stringify(cases));
    writeFileSync(log, rows.map((r) => JSON.stringify(r)).join("\n"));
    return spawnSync(
      process.execPath,
      [
        "scripts/benchmark/live-outcomes.mjs",
        manifest,
        "main",
        "candidate",
        log,
      ],
      { encoding: "utf8" },
    );
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}

function compare(cases: unknown[], rows: unknown[]) {
  const run = replay(cases, rows);
  expect(run.status, run.stderr).toBe(0);
  expect(run.stdout).not.toContain("青色灯塔");
  return JSON.parse(run.stdout);
}

it("pairs by case, measures observed input and catches wrong directions and missed clicks", () => {
  const cases = [
    { id: "scroll", kind: "wheel", direction: "down" },
    { id: "exact", kind: "tab", target: "Guide" },
    { id: "miss", kind: "tab", target: "Guide" },
  ];
  const wheel = { id: "scroll", status: "completed", ok: true, dy: 120 };
  const tab = { hits: ["Guide"], wheels: [], firstSeen: 25 };
  const result = compare(cases, [
    {
      ...wheel,
      build: "main",
      observed: { hits: [], wheels: [-120, 240], firstSeen: 4 },
    },
    { id: "exact", build: "candidate", observed: tab },
    {
      ...wheel,
      build: "candidate",
      observed: { hits: [], wheels: [120], firstSeen: 32 },
    },
    {
      id: "miss",
      build: "candidate",
      status: "completed",
      observed: { ...tab, hits: ["Home"] },
    },
    { id: "miss", build: "main", observed: tab },
    { id: "exact", build: "main", observed: { ...tab, firstSeen: 80 } },
  ]);
  expect(result).toMatchObject({
    improved: 1,
    regressed: 1,
    baseline: { passed: 2, falseCompleted: 1 },
    candidate: { passed: 2, falseCompleted: 1 },
  });
  expect(result.pairs[0].baseline.issues).toContain("wrong_direction");
  expect(result.pairs[0].baseline.firstCorrectMs).toBeNull();
  expect(result.pairs[1].deltaMs).toBe(-55);
  expect(result.pairs[2].candidate.issues).toContain("wrong_target");
});

it("requires exact one-time submission and the requested result regardless of reported status", () => {
  const query = "青色灯塔";
  const split = {
    id: "split",
    kind: "search",
    query,
    transcript: ["找青色", "灯塔"],
  };
  const cases = [
    split,
    { id: "detail", kind: "search", query, open: 0, visible: "说明页" },
  ];
  const final = {
    transcript: split.transcript,
    visible: "青色灯塔 说明页",
    turns: [[800, "completed"]],
    queries: [query],
    resultAt: 320,
    opened: [],
  };
  const result = compare(cases, [
    { ...final, side: "main", which: "split", queries: ["青色"] },
    { ...final, side: "candidate", which: "split", queries: [query, query] },
    { ...final, side: "main", which: "detail" },
    {
      ...final,
      side: "candidate",
      which: "detail",
      opened: [0],
      detailAt: 615,
    },
  ]);
  expect(result.baseline).toMatchObject({
    passed: 0,
    reportedCompleted: 2,
    falseCompleted: 2,
  });
  expect(result.pairs[0].baseline.issues).toContain("wrong_query");
  expect(result.pairs[0].candidate.issues).toContain("duplicate_submission");
  expect(result.pairs[1].baseline.issues).toContain("wrong_result");
  expect(result.pairs[1].candidate).toMatchObject({
    ok: true,
    firstCorrectMs: 320,
    goalMs: 615,
  });
});

it("checks each steering phase, stop boundary, release and continuation before the next panel", () => {
  const cases = [
    { id: "play", kind: "motion", steps: ["up", "auto"], panels: [500, 900] },
  ];
  const events = [
    [130, "w", 0],
    [330, "ArrowUp", 0],
    [531, "1", 1],
    [611, "d", 0],
    [931, "2", 2],
    [1000, "a", 0],
  ];
  const trace = (build: string, keys: unknown[], ups: number) => ({
    build,
    which: "play",
    marks: [
      [100],
      [300],
      [1200],
      [1500, { events: keys, panels: [1, 2], downs: 4, ups, key: null }],
    ],
  });
  const result = compare(cases, [
    trace("main", events, 4),
    trace(
      "candidate",
      [
        [135, "ArrowDown", 0],
        ...events.slice(1, 3),
        ...events.slice(4),
        [1200, "w", 0],
      ],
      3,
    ),
  ]);
  expect(result.pairs[0].baseline).toMatchObject({
    ok: true,
    firstCorrectMs: 30,
    resumeMs: [80, 69],
  });
  expect(result.pairs[0].candidate.issues).toEqual(
    expect.arrayContaining([
      "wrong_direction",
      "no_resume",
      "after_stop",
      "unreleased",
    ]),
  );
  expect(result.pairs[0].candidate.firstCorrectMs).toBeNull();
  expect(result.pairs[0].deltaMs).toBeNull();
});

it("rejects partial or duplicated pairs and missing evidence without printing source data", () => {
  const cases = [{ id: "one", kind: "tab", target: "Guide" }];
  const a = {
    id: "one",
    build: "main",
    status: "completed",
    observed: { hits: ["Guide"], wheels: [] },
  };
  for (const rows of [
    [a],
    [a, a],
    [a, { id: "one", build: "candidate", ok: true, raw: "青色灯塔" }],
  ]) {
    const run = replay(cases, rows);
    expect(run.status).not.toBe(0);
    expect(run.stdout).toBe("");
    expect(run.stderr).not.toContain("青色灯塔");
  }
});

it("binds the transcript and observation mode before comparing versions", () => {
  const transcript = ["查找", "青色灯塔"];
  const spec = {
    id: "lookup-1",
    source: "lookup",
    mode: "lag",
    kind: "search",
    transcript,
    query: "青色灯塔",
  };
  const a = {
    build: "main",
    which: "lookup",
    condition: "lag",
    transcript,
    queries: ["青色灯塔"],
    opened: [],
    visible: "青色灯塔",
  };
  const b = { ...a, build: "candidate" };
  expect(compare([spec], [a, b]).pairs[0].deltaMs).toBeNull();
  expect(replay([spec], [a, { ...b, condition: "complete" }]).status).toBe(1);
  expect(replay([spec], [a, { ...b, transcript: ["查找"] }]).status).toBe(1);
});
