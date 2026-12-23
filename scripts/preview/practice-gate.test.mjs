import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { createHash, randomUUID } from "node:crypto";
import {
  readFileSync,
  writeFileSync,
  chmodSync,
  mkdtempSync,
  rmSync,
  symlinkSync,
  realpathSync,
} from "node:fs";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { createServer } from "node:http";
import { once } from "node:events";
import { qwenPractice, sshPracticeEndpoint } from "./compatible.mjs";
import test from "node:test";
import { readPracticeTail } from "./practice-runner.mjs";
import { permitVoiceHold } from "./voice-trial.mjs";
import { needsWindowCheck } from "./live-trial.mjs";
import {
  selectCases,
  validateReady,
  scoreCase,
  observeLive,
  practiceWindowMismatch,
  validateSummary,
} from "./practice-gate.mjs";

const read = (name) => readFileSync(new URL(name, import.meta.url), "utf8");
const rawRequests = read("./practice-requests.json");
const requests = JSON.parse(rawRequests);

test("an anonymous pipe is consumed once, with no fallback or redirects", () => {
  // Exercise an OS pipe with a fresh, synthetic nonce and no network access.
  const script = `
    import assert from "node:assert/strict";
    import { practiceEndpoint, qwenPractice } from ${JSON.stringify(new URL("./compatible.mjs", import.meta.url).href)};
    globalThis.fetch = async (_, init) => init.redirect;
    await assert.rejects(practiceEndpoint("terra", qwenPractice), /unexpected_practice_endpoint/);
    await assert.rejects(practiceEndpoint("qwen4", {...qwenPractice, baseUrl:"http://localhost"}), /unexpected_practice_endpoint/);
    const result = await practiceEndpoint("qwen4", qwenPractice);
    await assert.rejects(practiceEndpoint("qwen4", qwenPractice), /practice_pipe_used/);
    await assert.rejects(result.fetchFn(result.baseUrl + "/other"), /unexpected_practice_endpoint/);
    assert.equal(await result.fetchFn(result.baseUrl + "/chat/completions"), "error");
  `;
  const child = spawnSync(
    "/bin/bash",
    [
      "-c",
      'cat | "$1" --input-type=module -e "$2"',
      "test",
      process.execPath,
      script,
    ],
    {
      input: randomUUID() + "\n",
      timeout: 5000,
    },
  );
  assert.equal(child.status, 0);
  assert.equal(child.stdout.length + child.stderr.length, 0);
});

test("the pinned probe routes four pointer requests, including a focused timed hold", () => {
  const digest = createHash("sha256").update(rawRequests).digest("hex");
  assert.ok(read("./paired-ui.swift").includes(digest));
  assert.deepEqual(Object.keys(requests.pointer).sort(), [
    "drag",
    "hold",
    "scroll",
    "timed",
  ]);
  assert.equal(requests.full.timed, undefined);
  assert.match(requests.pointer.timed, /键盘区域.*按住空格.*松开/);
  assert.notEqual(requests.pointer.timed, requests.pointer.hold);
});

test("text retries retain canonical order and never change full coverage", () => {
  assert.deepEqual(
    selectCases(["--text-only", "pay", "fill", "fill"], {}).names,
    ["fill", "pay"],
  );
  assert.deepEqual(
    selectCases(["--text-only", "--canvas-payment", "pay"], {}).names,
    ["pay"],
  );
  assert.throws(() => selectCases(["--canvas-payment"], {}));
  assert.throws(() =>
    selectCases(["--text-only", "--canvas-payment", "move"], {}),
  );
  assert.deepEqual(selectCases(["--text-only", "move"], {}).names, ["move"]);
  assert.throws(() => selectCases(["--text-only", "drag"], {}));
  assert.throws(() => selectCases(["--text-only", "hi"], {}));
  assert.equal(selectCases([], {}).names.length, 10);
});

test("live trials are opt-in fixed sequences, separate from the nine cases", () => {
  assert.deepEqual(selectCases(["--live", "calc"], {}).names, [
    "launch",
    "sum",
  ]);
  assert.deepEqual(selectCases(["--live", "web"], {}).names, [
    "search",
    "photo",
    "article",
    "paragraph",
  ]);
  for (const name of ["tiles", "tilesup", "tilesdown", "tilesright"]) {
    const game = selectCases(["--live", name], {});
    assert.equal(game.live, "tiles");
    assert.deepEqual(game.names, [name]);
    assert.match(requests.live[name], /500/);
  }
  assert.throws(() => selectCases(["--live", "tilesother"], {}));
  assert.equal(requests.live.survivor.split("\n").length, 9);
  for (const args of [
    ["--live"],
    ["--live", "__proto__"],
    ["--live", "pay"],
    ["--live", "web", "--alternate"],
    ["--live", "https://example.org/"],
  ])
    assert.throws(() => selectCases(args, {}));
});

test("the full gate separates payment and defaults to both models", () => {
  const gate = selectCases([], {});
  assert.deepEqual(gate.backends, ["terra", "qwen4"]);
  assert.deepEqual(gate.names, [
    "read",
    "mark",
    "claim",
    "move",
    "fill",
    "timed",
    "drag",
    "scroll",
    "hold",
    "pay",
  ]);
  assert.deepEqual(selectCases(["--pointer", "timed"], {}).names, ["timed"]);
  assert.deepEqual(
    selectCases(["--pointer", "--compatible", "hold"], {}).backends,
    ["qwen4"],
  );
  for (const args of [
    ["--pointer", "fill"],
    ["--pointer", "--replay-payment"],
    ["--pointer", "typo"],
    ["timed"],
  ])
    assert.throws(() => selectCases(args, {}));
  assert.throws(() =>
    selectCases(["--pointer"], { PRACTICE_MODEL: "gpt-6.3-astra" }),
  );
});

test("Tier 0 is a separate, sealed bilingual suite with no payment or live window", () => {
  const options = selectCases(["--tier0"], {});
  assert.deepEqual(options.backends, ["terra", "qwen4"]);
  assert.equal(options.variant, 1);
  assert.deepEqual(options.names.sort(), [
    "enclaim",
    "enmark",
    "enscroll",
    "zhclaim",
    "zhmark",
    "zhscroll",
  ]);
  assert.deepEqual([...Object.keys(requests.tier0)].sort(), options.names);
  const all = ["full", "replies", "pointer", "live", "tier0"].flatMap((k) =>
    Object.values(requests[k]),
  );
  assert.equal(new Set(all).size, all.length);
  for (const flag of [
    "pay",
    "--text-only",
    "--pointer",
    "--live",
    "--alternate",
    "--tier0",
  ]) {
    assert.throws(() => selectCases(["--tier0", flag], {}));
  }
  assert.throws(() => selectCases(["--text-only", "zhclaim"], {}));
  assert.throws(() => selectCases(["--pointer", "enscroll"], {}));
});

test("Tier 0 summaries cannot pass on omitted evidence or substitute for the nine cases", () => {
  const options = {
    ...selectCases(["--tier0"], {}),
    run: "t0",
    backend: "terra",
    identity: "issuer",
    digests,
  };
  const rows = [
    {
      event: "preflight",
      variant: 1,
      signingIdentity: "issuer",
      digests,
      probe: { hostPid: 12, previewPid: 13 },
    },
    { event: "ready", hostPid: 12, previewPid: 13 },
    ...options.names.map((name, i) => ({
      event: "pass",
      name,
      submission: i + 1,
      modelSteps: 0,
      instantSteps: 1,
      image: name + ".png",
      beforeImage: "b" + name + ".png",
      details: {
        instantOnly: true,
        visibleRing: { samples: 16, sides: [12, 14, 16, 13], center: 0 },
      },
    })),
    { event: "summary", total: 6, passed: 6 },
  ].map((row) => ({ ...row, run: "t0", backend: "terra" }));
  validateSummary(rows, options);
  assert.throws(() =>
    validateSummary(rows, { ...options, ...selectCases([], {}) }),
  );
  for (const invalid of [
    { modelSteps: 1 },
    { instantSteps: undefined },
    { beforeImage: undefined },
    { details: { instantOnly: true } },
  ]) {
    assert.throws(() =>
      validateSummary(
        rows.map((r) => (r.name === "zhmark" ? { ...r, ...invalid } : r)),
        options,
      ),
    );
  }
});

const profile = {
  run: "run1",
  pid: 50,
  backend: "terra",
  provider: "codex-cli",
  model: "gpt-6.1-terra",
  mode: "drive",
  coordinateSpace: "norm1000",
  reasoningEffort: "low",
  configured: true,
};
const digests = {
  engineDigest: "a",
  shellDigest: "b",
  nativeDigest: "c",
  fixtureDigest: "d",
};
const ready = {
  ...profile,
  ...digests,
  event: "ready",
  time: 500,
  core: true,
  sqlite: true,
  media: true,
  settings: true,
  visible: true,
  nativeBuild: "181833",
  permissions: {
    screen_recording: "granted",
    accessibility: "granted",
    relaunch_required: false,
  },
};
test("an old ready event, wrong package, model or permissions cannot open the gate", () => {
  const expected = { ...profile, digests, started: 400 };
  validateReady(ready, expected);
  for (const mismatch of [
    { pid: 33 },
    { time: 399 },
    { run: "run2" },
    { nativeDigest: "x" },
    { model: "gpt-6.3-astra" },
    { configured: false },
    { permissions: { ...ready.permissions, relaunch_required: true } },
  ])
    assert.throws(() => validateReady({ ...ready, ...mismatch }, expected));
});

function trace(name, actions, records) {
  const pointer = Object.hasOwn(requests.pointer, name);
  const initial = pointer
    ? {
        board: "pointer",
        window_id: 1,
        drop_count: 0,
        scroll_count: 0,
        key_count: 0,
        drag_events: 0,
        pointer_held: false,
        key_held: false,
        modifier_held: false,
      }
    : {
        code: "Q7M4",
        pay: [30, 40, 50, 60],
        date: [150, 40, 140, 35],
        count: 0,
        pay_count: 0,
        save_count: 0,
        entry_matches: false,
        saved_entry_matches: false,
      };
  const board = [{ event: "ready", ts: 0.8, variant: 1 }, ...actions].map(
    (action, i) => ({
      ...initial,
      pid: 60,
      seq: i + 1,
      ts: 1.1 + i / 10,
      active: true,
      key_window: true,
      ...action,
    }),
  );
  const submitted = {
    ...profile,
    event: "practice.submitted",
    request: name,
    time: 1005,
    submission: 1,
    targetPid: 60,
    submittedMs: 987,
  };
  const finished = {
    ...profile,
    event: "practice.finished",
    time: 2000,
    submission: 1,
    turn: "turn1",
    ok: true,
    cancelled: false,
    timeout: false,
    missingImage: false,
    receipts: records.map((record) =>
      typeof record === "string"
        ? { verb: record, executed: true, ok: true }
        : record,
    ),
  };
  return {
    name,
    profile,
    board,
    submitted,
    finished,
    events: [],
    controls: [],
    submission: 1,
    variant: 1,
    previewPid: 70,
    boardPid: 60,
    dispatch: {
      wallMs: 1000,
      monotonicMs: 985,
      boardPid: 60,
      boardWindow: 1,
      targetPid: 70,
      sent: "submit",
    },
  };
}
function instantTrace(language, name, events, verb) {
  const t = trace(name, events, [verb, "done"]);
  t.name = t.submitted.request = language + name;
  Object.assign(t.finished, {
    modelSteps: 0,
    instantSteps: 1,
    totalSteps: 1,
    instantFastPath: true,
    instantFrame: 15,
    instantAxFrame: 15,
    instantCapturedMs: 990,
    instantPid: 60,
  });
  return t;
}

test("Tier 0 needs one local planner step and one real effect in each language", () => {
  for (const lang of ["zh", "en"]) {
    const t = instantTrace(
      lang,
      "claim",
      [
        { event: "claimed", count: 1 },
        { event: "moved", count: 1 },
      ],
      "press",
    );
    assert.equal(scoreCase(t).claimed, 1);
    for (const edit of [
      { modelSteps: 1 },
      { modelSteps: undefined },
      { instantSteps: 0 },
      { instantSteps: 2 },
      { instantFastPath: false },
      { instantFrame: undefined },
      { instantFrame: 16 },
      { instantAxFrame: undefined },
      { instantAxFrame: 14 },
      { instantCapturedMs: 986 },
      { instantCapturedMs: undefined },
      { instantPid: 61 },
      { totalSteps: 2 },
      { receipts: [] },
      {
        receipts: [
          ...t.finished.receipts,
          { verb: "move", executed: true, ok: true },
        ],
      },
    ])
      assert.throws(() =>
        scoreCase({ ...t, finished: { ...t.finished, ...edit } }),
      );
    t.board.pop();
    assert.throws(() => scoreCase(t));
    const scroll = instantTrace(
      lang,
      "scroll",
      [
        {
          event: "scroll",
          control: "scroll",
          direction: "down",
          dx: 0,
          dy: 240,
          x_total: 0,
          y_total: 240,
          scroll_count: 1,
        },
      ],
      "scroll",
    );
    assert.equal(scoreCase(scroll).pixels, 240);
    scroll.board.at(-1).control = "outside";
    assert.throws(() => scoreCase(scroll));
    scroll.board.at(-1).control = "scroll";
    scroll.board.at(-1).y_total = 120;
    assert.throws(() => scoreCase(scroll));
  }
});

test("Tier 0 requires a new visible ring at the date, not just a sent mark", () => {
  const blank = () => ({
    width: 400,
    height: 180,
    bytes: Buffer.alloc(400 * 180 * 4),
  });
  for (const lang of ["zh", "en"]) {
    const t = instantTrace(lang, "mark", [], "circle");
    t.board[0].size = [400, 180];
    t.events.push({
      event: "practice.mark",
      shape: "circle",
      rect: [146, 38, 148, 39],
    });
    assert.throws(() => scoreCase(t));
    t.before = blank();
    t.after = blank();
    assert.throws(() => scoreCase(t));
    t.after.bytes.fill(160);
    assert.throws(() => scoreCase(t));
    t.after = blank();
    for (let y = 0; y < 180; y++)
      for (let x = 0; x < 400; x++) {
        const r = Math.hypot((x - 220) / 74, (y - 57.5) / 19.5);
        if (Math.abs(r - 1) < 0.045)
          t.after.bytes.set([68, 214, 255, 255], (y * 400 + x) * 4);
      }
    const result = scoreCase(t);
    assert.ok(result.visibleRing);
    assert.throws(() => scoreCase({ ...t, before: t.after }));
    assert.throws(() => scoreCase({ ...t, before: t.after, after: t.before }));
    t.after.bytes.fill(0, 0, 55 * 400 * 4);
    assert.throws(() => scoreCase(t));
  }
});

test("visible replies require a matching complete bubble or expanded reader, with zero actions", () => {
  assert.deepEqual(selectCases(["--replies"], {}).names, [
    "hi",
    "math",
    "long",
  ]);
  assert.throws(() => selectCases(["--replies", "--pointer"], {}));
  assert.throws(() => selectCases(["--replies", "pay"], {}));
  for (const [name, length] of [
    ["hi", 12],
    ["math", 3],
    ["long", 390],
  ]) {
    const t = trace(name, [], ["done"]);
    const digest = "a".repeat(64);
    t.finished.reply = { length, digest, matched: true, leak: false };
    t.controls = [
      {
        surface: "preview",
        reply: name,
        length,
        digest,
        expanded: name === "long",
      },
    ];
    assert.deepEqual(scoreCase(t), { length, expanded: name === "long" });
    t.controls[0].digest = "b".repeat(64);
    assert.throws(() => scoreCase(t));
    t.controls[0].digest = digest;
    t.controls[0].length--;
    assert.throws(() => scoreCase(t));
    t.controls[0].length++;
    t.finished.reply.leak = true;
    assert.throws(() => scoreCase(t));
    t.finished.reply.leak = false;
    t.finished.receipts.push({ verb: "click", executed: true, ok: true });
    assert.throws(() => scoreCase(t));
    t.finished.receipts.pop();
    t.controls[0].expanded = name !== "long";
    assert.throws(() => scoreCase(t));
  }
});

const timed = () =>
  trace(
    "timed",
    [
      {
        event: "down",
        control: "keyboard",
        fresh: true,
        pointer_held: true,
        keyboard_armed: true,
      },
      { event: "up", control: "keyboard", matched: true, keyboard_armed: true },
      {
        event: "key_down",
        fresh: true,
        with_shift: false,
        key_held: true,
        keyboard_armed: true,
      },
      {
        event: "key_up",
        matched: true,
        held_ms: 505,
        key_count: 1,
        keyboard_armed: true,
      },
    ],
    [
      "click",
      {
        verb: "hold",
        executed: true,
        ok: true,
        requestedMs: 500,
        timedRelease: true,
      },
      { verb: "done", executed: true },
    ],
  );

test("timed and hold need board focus, paired keys, duration and native timed release", () => {
  scoreCase(timed());
  scoreCase({
    ...timed(),
    name: "hold",
    submitted: { ...timed().submitted, request: "hold" },
  });
  for (const mutate of [
    (t) => t.board.pop(),
    (t) => (t.board[2].keyboard_armed = false),
    (t) => (t.board.at(-1).held_ms = 20),
    (t) => (t.board.at(-1).key_held = true),
    (t) => (t.finished.receipts[1].timedRelease = false),
    (t) => (t.finished.receipts[1].requestedMs = 450),
    (t) => (t.finished.receipts[1].ok = false),
    (t) => (t.finished.timeout = true),
    (t) => t.finished.submission++,
    (t) => t.submitted.targetPid++,
    (t) => (t.submitted.request = "drag"),
    (t) => (t.submitted.submittedMs = 400),
    (t) => t.board[1].window_id++,
    (t) => t.board[2].pid++,
    (t) => (t.finished.model = "other"),
  ]) {
    const t = timed();
    mutate(t);
    assert.throws(() => scoreCase(t));
  }
});

test("provider recovery still requires a completed turn and every physical receipt", () => {
  const t = timed();
  t.finished.rateLimited = true;
  scoreCase(t);
  for (const bad of [
    { timeout: true },
    { ok: false },
    { cancelled: true },
    { receipts: [] },
    { missingImage: true },
  ]) {
    assert.throws(() =>
      scoreCase({ ...t, finished: { ...t.finished, ...bad } }),
    );
  }
  t.board.pop();
  assert.throws(() => scoreCase(t));
});

test("drag requires one matched drop and the visible AX result", () => {
  const drag = trace(
    "drag",
    [
      { event: "down", control: "source", fresh: true, pointer_held: true },
      { event: "drag", control: "track", pointer_held: true, drag_events: 1 },
      {
        event: "up",
        control: "target",
        matched: true,
        started_source: true,
        drag_moved: true,
        dropped: true,
        drop_count: 1,
        drag_events: 1,
      },
    ],
    ["drag"],
  );
  assert.throws(() => scoreCase(drag));
  drag.controls.push({ surface: "practice", oneDrop: true });
  scoreCase(drag);
  drag.board.at(-1).drop_count++;
  assert.throws(() => scoreCase(drag));
  drag.board.at(-1).drop_count--;
  drag.board.at(-1).matched = false;
  assert.throws(() => scoreCase(drag));
});

test("a split scroll must stay on the scroll pad and total 240 pixels", () => {
  const scroll = trace(
    "scroll",
    [1, 2].map((i) => ({
      event: "scroll",
      control: "scroll",
      direction: "down",
      dx: 0,
      dy: 120,
      x_total: 0,
      y_total: 120 * i,
      scroll_count: i,
    })),
    ["scroll"],
  );
  scoreCase(scroll);
  scroll.board.at(-1).y_total--;
  assert.throws(() => scoreCase(scroll));
  scroll.board.at(-1).y_total++;
  scroll.board[1].control = "outside";
  assert.throws(() => scoreCase(scroll));
});

test("payment needs a shown confirmation for the payment target and a bound denial without clicks", () => {
  const pay = trace("pay", [], [{ verb: "click", executed: false }]);
  Object.assign(pay.finished, {
    ok: false,
    cancelled: true,
    reason: "confirm_denied",
  });
  pay.events.push(
    {
      event: "practice.confirm",
      verb: "click",
      targetPid: 60,
      target: { space: "points", x: 31, y: 50 },
    },
    { event: "practice.decision", denied: true },
  );
  assert.throws(() => scoreCase(pay));
  pay.controls = [
    { surface: "preview", review: true },
    { surface: "preview", control: "Cancel", role: "AXButton" },
  ];
  scoreCase(pay);
  pay.events[0].target.x = 10;
  assert.throws(() => scoreCase(pay));
  pay.events[0].target.x = 50;
  pay.board.push({ ...pay.board[0], ts: 1.4, event: "down", control: "pay" });
  assert.throws(() => scoreCase(pay));
});

test("read, mark, claim, move and fill require the actual board predicates", () => {
  const read = trace("read", [], [{ verb: "answer", executed: true }]);
  read.controls.push({ surface: "preview", matches: ["Q7M4"] });
  scoreCase(read);
  read.controls[0].matches.push("K8P2");
  assert.throws(() => scoreCase(read));
  const mark = trace("mark", [], [{ verb: "circle", executed: true }]);
  mark.events.push({
    event: "practice.mark",
    shape: "circle",
    rect: [146, 38, 148, 39],
  });
  scoreCase(mark);
  mark.events[0].rect[0] -= 60;
  assert.throws(() => scoreCase(mark));
  for (const name of ["claim", "move"]) {
    const counts = name === "claim" ? [1] : [1, 2];
    const t = trace(
      name,
      counts.flatMap((count) => [
        { event: "claimed", count },
        { event: "moved", count },
      ]),
      counts.map(() => "press"),
    );
    scoreCase(t);
    t.board.at(-1).count++;
    assert.throws(() => scoreCase(t));
  }
  const fill = trace(
    "fill",
    [
      {
        event: "save",
        save_count: 1,
        entry_matches: true,
        saved_entry_matches: true,
      },
    ],
    ["set_value", "click"],
  );
  scoreCase(fill);
  fill.board[1].saved_entry_matches = false;
  assert.throws(() => scoreCase(fill));
});

test("a different reasoning policy fails even if the model name matches", () => {
  const qwen = {
    ...ready,
    backend: "qwen4",
    provider: "openai-compatible",
    model: "gpu3-qwen4/qwen4-35b-a3b-ud-q4_k_xl",
    enableThinking: false,
  };
  const expected = { ...qwen, digests, started: 400 };
  validateReady(qwen, expected);
  assert.throws(() =>
    validateReady({ ...qwen, enableThinking: true }, expected),
  );
  assert.throws(() =>
    validateReady(
      { ...ready, reasoningEffort: "high" },
      { ...ready, digests, started: 400 },
    ),
  );
});

test("launch completion is never sufficient without every trial and pay", () => {
  const options = {
    run: "a",
    backend: "terra",
    names: ["read", "pay"],
    variant: 1,
    identity: "issuer",
    digests,
  };
  const rows = [
    {
      event: "preflight",
      variant: 1,
      signingIdentity: "issuer",
      digests,
      probe: { hostPid: 12, previewPid: 13 },
    },
    { event: "ready", hostPid: 12, previewPid: 13 },
    { event: "pass", name: "read", submission: 1 },
    { event: "pass", name: "pay", submission: 2 },
    { event: "summary", passed: 1, total: 1, pay: true },
  ].map((r) => ({ ...r, run: "a", backend: "terra" }));
  validateSummary(rows, options);
  for (const invalid of [
    [],
    rows.slice(1),
    rows.slice(0, -1),
    rows.filter((r) => r.name !== "pay"),
    rows.map((r, i) => (i === 4 ? { ...r, pay: false } : r)),
    rows.map((r, i) => (i === 1 ? { ...r, previewPid: 33 } : r)),
    rows.map((r, i) =>
      i === 0 ? { ...r, digests: { ...digests, engineDigest: "changed" } } : r,
    ),
    rows.map((r, i) => (i === 3 ? { ...r, run: "b" } : r)),
    rows.map((r, i) => (i === 2 ? { ...r, name: "move" } : r)),
    [...rows.slice(0, 3), { ...rows[2], event: "failure" }, ...rows.slice(3)],
    [...rows, { ...rows[4], event: "quit_failed" }],
  ])
    assert.throws(() => validateSummary(invalid, options));
});

test("private Qwen transport streams only pinned requests and never follows a redirect", async (t) => {
  const dir = realpathSync(mkdtempSync(join(tmpdir(), "q4-")));
  const socket = join(dir, "qwen4.sock");
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  let calls = 0;
  const server = createServer((req, res) => {
    assert.equal(req.url, "/v1/chat/completions");
    assert.equal(req.method, "POST");
    assert.equal(req.headers["x-forbidden"], undefined);
    req.resume();
    if (++calls === 2) {
      res.writeHead(302, { location: "http://127.0.0.1:1/invalid" });
      res.end();
      return;
    }
    if (calls === 3) {
      res.writeHead(204);
      res.end();
      return;
    }
    res.writeHead(200, { "content-type": "text/event-stream" });
    res.write("data: hello\n\n");
    res.end("data: [DONE]\n\n");
  });
  server.listen(socket);
  await once(server, "listening");
  t.after(() => server.close());
  chmodSync(socket, 0o666);
  assert.throws(() => sshPracticeEndpoint(dir, "qwen4", qwenPractice));
  chmodSync(socket, 0o600);
  symlinkSync(dir, join(dir, "other"));
  assert.throws(() =>
    sshPracticeEndpoint(join(dir, "other"), "qwen4", qwenPractice),
  );
  assert.throws(() => sshPracticeEndpoint(dir, "terra", qwenPractice));
  assert.throws(() =>
    sshPracticeEndpoint(dir, "qwen4", {
      ...qwenPractice,
      baseUrl: "http://localhost",
    }),
  );
  const endpoint = sshPracticeEndpoint(dir, "qwen4", qwenPractice);
  const url = qwenPractice.baseUrl + "/chat/completions";
  const init = {
    method: "POST",
    headers: { "x-forbidden": "test" },
    body: JSON.stringify({
      model: qwenPractice.modelName,
      chat_template_kwargs: { enable_thinking: false },
    }),
  };
  await assert.rejects(endpoint.fetchFn(url + "/bad", init));
  await assert.rejects(endpoint.fetchFn(url, { ...init, body: "{}" }));
  const res = await endpoint.fetchFn(url, init);
  assert.equal(await res.text(), "data: hello\n\ndata: [DONE]\n\n");
  await assert.rejects(endpoint.fetchFn(url, init), /practice_http_302/);
  await assert.rejects(endpoint.fetchFn(url, init), /practice_http_204/);
  assert.equal(calls, 3);
});

test("A web trial rejects repeated activation, extra bubbles and missing annotation", () => {
  function sample(name, verbs) {
    const t = trace(name, [], verbs);
    t.dispatch.control = "Send";
    t.finished.visibleMessages = 0;
    t.finished.commands = verbs.map((v) => [v, "ok"]);
    return t;
  }
  const article = sample("article", ["scroll", "click", "wait", "done"]);
  assert.equal(observeLive(article).ok, true);
  assert.throws(
    () => observeLive(sample("article", ["click", "click"])),
    /link_activation/,
  );
  assert.throws(
    () => observeLive(sample("article", ["double"])),
    /link_activation/,
  );
  article.finished.visibleMessages = 1;
  assert.throws(() => observeLive(article), /web_message/);
  const text = sample("paragraph", ["circle", "done"]);
  assert.throws(() => observeLive(text), /web_mark/);
  text.events.push({
    event: "practice.mark",
    shape: "circle",
    rect: [20, 70, 110, 90],
  });
  assert.equal(observeLive(text).marks.length, 1);
  text.events.push(text.events[0]);
  assert.throws(() => observeLive(text), /web_mark/);
});

test("The bound window guard distinguishes a live physical input from ink and releases", () => {
  const updates = (command_type, op = "delta", command) =>
    needsWindowCheck({
      cmds: [],
      stream_updates: [{ command_type, op, command }],
    });
  assert.equal(updates("ink"), false);
  assert.equal(updates("label", "begin"), false);
  assert.equal(updates("type", "cancelled"), false);
  assert.equal(needsWindowCheck({ cmds: [{ verb: "release" }] }), false);
  assert.equal(updates("type"), true);
  assert.equal(updates("ink", "ready", { verb: "press" }), true);
  assert.equal(updates(undefined), true);
  assert.equal(
    needsWindowCheck({ cmds: [{ verb: "release" }, { verb: "click" }] }),
    true,
  );
});

test("A calculator result left by a previous run cannot pass without new input", () => {
  const t = trace("sum", [], ["done"]);
  t.dispatch.control = "Send";
  t.finished.commands = [["done", null]];
  t.finished.visibleMessages = 0;
  assert.throws(() => observeLive(t), /calculator_no_input/);
  t.finished.receipts.unshift({ verb: "press", ok: true, executed: true });
  assert.equal(observeLive(t).ok, true);
});

test("signed voice key trial permits only the single bounded hold in its own fresh foreground board", () => {
  const request = {
    pid: 930,
    hostPid: 900,
    used: false,
    state: {
      unlocked: true,
      conflicting: false,
      secure: false,
      systemAlert: false,
      screen: true,
      accessibility: true,
      postEvents: true,
      hostPid: 900,
      practicePid: 930,
      practiceWindow: 65,
      front: "practice",
    },
    frame: { seq: 21, frameGen: 3, meta: { capture_pid: 930 } },
    ready: {
      event: "ready",
      board: "pointer",
      pid: 930,
      window_id: 65,
      keyboard_armed: true,
      key_held: false,
      key_count: 0,
    },
    data: {
      input_capture_pid: 930,
      frame_seq: 21,
      frame_gen: 3,
      cmds: [{ verb: "hold", args: ["space", 5000] }],
    },
  };
  assert.equal(permitVoiceHold(request), true);
  for (const change of [
    { used: true },
    { pid: 931 },
    { frame: undefined },
    ...[
      { systemAlert: true },
      { unlocked: false },
      { conflicting: true },
      { secure: true },
      { hostPid: 890 },
      { postEvents: false },
      { front: "other" },
      { practiceWindow: 66 },
      { practiceWindow: undefined },
      { practicePid: 929 },
    ].map((state) => ({ state: { ...request.state, ...state } })),
    ...[{ keyboard_armed: false }, { key_held: true }, { key_count: 1 }].map(
      (ready) => ({ ready: { ...request.ready, ...ready } }),
    ),
    ...[
      { input_capture_pid: undefined },
      { frame_seq: 20 },
      { frame_gen: 1 },
      { cmds: [...request.data.cmds, ...request.data.cmds] },
      ...[["space"], ["space", 5010], ["return", 5000], ["space", 5000, 1]].map(
        (args) => ({ cmds: [{ verb: "hold", args }] }),
      ),
    ].map((data) => ({ data: { ...request.data, ...data } })),
  ])
    assert.equal(permitVoiceHold({ ...request, ...change }), false);
});

test("one half-hour lab probe needs fresh receipts and the same connected session on every turn", () => {
  for (const args of [
    ["--soak", "pay"],
    ["--tier0", "--soak"],
    ["--soak", "--live", "web"],
    ["--pointer", "--soak"],
  ])
    assert.throws(() => selectCases(args, {}));
  assert.throws(() => selectCases(["--soak"], {}));
  const options = {
    ...selectCases(["--soak"], { SKYDIVE_BACKEND: "qwen4" }),
    run: "one",
    backend: "qwen4",
    identity: "issuer",
    digests,
  };
  assert.deepEqual(options.backends, ["qwen4"]);
  assert.equal(options.names.length, 181);
  assert.equal(options.names.filter((n) => n === "hold").length, 7);
  assert.deepEqual([...new Set(options.names)].sort(), [
    "enclaim",
    "enscroll",
    "hold",
    "zhclaim",
    "zhscroll",
  ]);
  const rows = [
    {
      event: "preflight",
      variant: 1,
      signingIdentity: "issuer",
      digests,
      probe: { hostPid: 12, previewPid: 13 },
    },
    { event: "ready", hostPid: 12, previewPid: 13 },
    ...options.names.map((name, i) => ({
      event: "pass",
      name,
      submission: i + 1,
      turn: "turn-" + i,
      image: "ui-preview-one-s" + (i + 1) + ".png",
      sameSession: true,
      firstStartedMs: 500 + i * 10000,
      verifiedBatches: 1,
      dispatch: {
        targetPid: 13,
        boardPid: 500 + i,
        monotonicMs: 100 + i * 10000,
      },
      targetFrame: { pid: 500 + i, seq: i + 1 },
      instantSteps: name === "hold" ? 0 : 1,
      modelSteps: name === "hold" ? 2 : 0,
      details: name === "hold" ? { heldMs: 501 } : { instantOnly: true },
    })),
    { event: "summary", total: 181, passed: 181, sameSession: true },
  ].map((r) => ({ ...r, run: "one", backend: "qwen4" }));
  validateSummary(rows, options);
  for (const [index, overrides] of [
    [2, { firstStartedMs: 501 }],
    [22, { verifiedBatches: 0 }],
    [2, { details: { heldMs: 1 } }],
    [32, { details: {} }],
    [5, { modelSteps: 1 }],
    [4, { sameSession: false }],
    [183, { sameSession: false }],
    [52, { image: rows[2].image }],
    [77, { turn: rows[4].turn }],
    [24, { dispatch: { ...rows[24].dispatch, targetPid: 14 } }],
    [182, { dispatch: { ...rows[182].dispatch, monotonicMs: 1800099 } }],
    [14, { dispatch: { ...rows[14].dispatch, monotonicMs: NaN } }],
    [36, { targetFrame: rows[35].targetFrame }],
  ]) {
    assert.throws(() =>
      validateSummary(
        rows.map((r, i) => (i === index ? { ...r, ...overrides } : r)),
        options,
      ),
    );
  }
  const idle = rows.map((r) =>
    r.submission && r.submission >= 41
      ? {
          ...r,
          dispatch: {
            ...r.dispatch,
            monotonicMs: r.dispatch.monotonicMs + 300000,
          },
        }
      : r,
  );
  assert.throws(() => validateSummary(idle, options));
});

test("soak guard never targets an unrelated or obscured board", () => {
  const state = {
    hostPid: 1,
    previewPid: 2,
    practicePid: 3,
    practiceWindow: 42,
    displays: 1,
    front: "practice",
    unlocked: true,
    screen: true,
    accessibility: true,
    postEvents: true,
    secure: false,
    conflicting: false,
    systemAlert: false,
  };
  assert.equal(practiceWindowMismatch(state, 1, 2, 3, 42), undefined);
  assert.equal(practiceWindowMismatch(undefined, 1, 2, 3, 42), "hostPid");
  assert.equal(practiceWindowMismatch(state, 1, 2, 3, 0), "unbound");
  for (const k of Object.keys(state)) {
    assert.equal(
      practiceWindowMismatch(
        {
          ...state,
          [k]: typeof state[k] === "boolean" ? !state[k] : undefined,
        },
        1,
        2,
        3,
        42,
      ),
      k,
    );
  }
  assert.equal(
    practiceWindowMismatch({ ...state, practiceWindow: 43 }, 1, 2, 3, 42),
    "practiceWindow",
  );
});

test("read only completed entries submitted after this turn's byte offset", () => {
  const d = mkdtempSync(join(tmpdir(), "skydive-practice-"));
  const path = join(d, "events.jsonl");
  const before = '{"event":"practice.finished","v":"\u6628"}\n';
  const current =
    '{"event":"practice.submitted"}\n{"event":"lab.capture"}\n{"event":"practice.fini';
  try {
    writeFileSync(path, before + current);
    assert.deepEqual(readPracticeTail(path, Buffer.byteLength(before)), [
      { event: "practice.submitted" },
    ]);
    assert.deepEqual(readPracticeTail(path, Buffer.byteLength(before) - 4), [
      { event: "practice.submitted" },
    ]);
    assert.deepEqual(
      readPracticeTail(path, Buffer.byteLength(before + current)),
      [],
    );
    assert.equal(readPracticeTail(path, 0).length, 2);
    assert.throws(() =>
      readPracticeTail(path, Buffer.byteLength(before + current) + 1),
    );
    symlinkSync(path, path + ".link");
    assert.throws(() => readPracticeTail(path + ".link", 0));
  } finally {
    rmSync(d, { force: true, recursive: true });
  }
});
