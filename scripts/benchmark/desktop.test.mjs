import test from "node:test";
import assert from "node:assert/strict";
import { desktopAction, desktopEpisode } from "./desktop.mjs";

function harness(lines, { initial, step, ...more } = {}) {
  const frame = {
    seq: 1,
    capturedMs: 10,
    width: 1920,
    height: 1080,
    shotW: 1280,
    shotH: 720,
    jpeg: "/9j/" + "AAAA".repeat(200),
    instruction: "Work through the controls",
    ...initial,
  };
  const sent = [],
    inputs = [];
  const model = {
    id: "guest-test",
    provider: "fake",
    model: "guest-test",
    supportsVision: true,
    async *planStream(input) {
      inputs.push(input);
      yield (lines[inputs.length - 1] ?? "done") + "\n";
    },
  };
  const run = async () => {
    // The planner uses unref'd timers. Real runs have a live guest process.
    const guard = setTimeout(() => {}, 5000);
    try {
      return await desktopEpisode({
        model,
        initial: frame,
        step:
          typeof step === "function"
            ? step
            : async (seq, a) => {
                sent.push(a);
                return {
                  ...frame,
                  seq: seq + 1,
                  steps: seq,
                  ok: true,
                  completedMs: seq * 10 + 9,
                  capturedMs: seq * 10 + 10,
                  unchanged: true,
                  ...step,
                };
              },
        ...more,
      });
    } finally {
      clearTimeout(guard);
    }
  };
  return { run, sent, inputs };
}
test("one task retains the three- and six-observation guards across real receipt boundaries", async () => {
  const { run, sent, inputs } = harness([
    "press ctrl+a",
    "press left",
    "press up",
    "press down",
    "press right",
    "press tab",
    "done",
  ]);
  const r = await run();
  assert.equal(sent.length, 6);
  assert.equal(r.stop, "stagnant_ui_loop");
  assert.equal(r.planner_ok, false);
  assert.deepEqual(
    r.rounds.map((o) => o.unchanged),
    [1, 2, 3, 4, 5, 6],
  );
  assert.deepEqual(
    inputs.map((t) => t.frameMeta.seq),
    [1, 2, 3, 4, 5, 6],
  );
  assert.ok(inputs[3].feedback.some((x) => x.includes("Change modality")));
});
test("a scaled screen is mapped once and a wait is a step, not an input", async () => {
  const { run, sent } = harness([
    "click 500 500 left",
    "wait 200",
    "press ctrl+s",
    "done",
  ]);
  const r = await run();
  assert.deepEqual(sent[0].at, [960, 540]);
  assert.equal(r.actions, 2);
  assert.equal(r.steps, 3);
  assert.equal(r.planner_ok, true);
});
test("the guest never receives a second input from a stale frame", async () => {
  const { run, sent } = harness([
    'move 500 500\nclick 500 500 left\ntype "not sent"',
    "done",
  ]);
  assert.equal((await run()).planner_ok, false);
  assert.deepEqual(
    sent.map((x) => x.verb),
    ["move"],
  );
});
test("reject pre-completion evidence even with a matching command", async () => {
  const { run, sent } = harness(["click 100 100 left", "press down"], {
    step: { capturedMs: 18 },
  });
  const r = await run();
  assert.equal(r.stop, "guest_step_unverified");
  assert.equal(r.planner_ok, false);
  assert.equal(sent.length, 1);
});
test("no raw scripts, unknown commands, rebased bounds or held inputs cross the guest boundary", () => {
  for (const verb of [
    "open",
    "execute",
    "hold",
    "release",
    "run",
    "write",
    "drag",
  ]) {
    assert.throws(() =>
      desktopAction({ verb, args: [], line: "untrusted" }, 1920, 1080),
    );
  }
  assert.throws(() =>
    desktopAction(
      {
        verb: "click",
        args: [1, 2],
        target: { x: 1920, y: 20, display: 1, space: "points" },
      },
      1920,
      1080,
    ),
  );
});
test("the guest budget is independent of the number of proposed commands", async () => {
  const { run, sent } = harness(
    ["press down", "press left", "press up", "press enter"],
    { maxSteps: 2 },
  );
  assert.equal((await run()).stop, "step_limit");
  assert.equal(sent.length, 2);
});

import { pairedModel } from "./paired-model.mjs";

for (const kind of ["onProviderRetry", "onRateLimited"]) {
  test("a late click after " + kind + " cannot reach the guest", async () => {
    const attempts = [];
    const model = pairedModel("", "terra", (s) => attempts.push(s), {
      async startThread() {
        return "t";
      },
      releaseThread() {},
      async *runTurn(p) {
        p[kind]();
        yield "click 500 500 left\n";
      },
    });
    const { run, sent } = harness([], { model, maxSteps: 1 });
    const r = await run();
    assert.equal(sent.length, 0);
    assert.equal(r.planner_ok, false);
    assert.equal(attempts.length, 1);
    assert.ok(attempts[0].provider_retries === 1 || attempts[0].rate_limited);
  });
}

test("a lost receipt closes the step even if the caller never resolves", async () => {
  let end;
  const { run } = harness(["press down", "press right"], {
    stepTimeoutMs: 24,
    step: (_, a, sig) => {
      end = sig;
      return new Promise(() => {});
    },
  });
  const r = await run();
  assert.equal(r.stop, "guest_step_unverified");
  assert.equal(end.aborted, true);
  assert.equal(r.steps, 0);
  assert.ok(r.completion_ms < 2500);
});

test("a superseded generation closes cleanly without sealing its unfinished command", async () => {
  const current = new AbortController();
  const task = new AbortController();
  let metric;
  const model = pairedModel("", "terra", (s) => (metric = s), {
    async startThread() {
      return "t";
    },
    releaseThread() {},
    async *runTurn() {
      yield "click 90 ";
      current.abort();
      yield "900 left\n";
    },
  });
  const input = {
    mode: "drive",
    userText: "Work through the controls",
    frameJpeg: Buffer.from([255, 216, 255]),
    coordinateSpace: "norm1000",
    generationSignal: current.signal,
    taskSignal: task.signal,
  };
  const pieces = [];
  for await (const v of model.planStream(input, task.signal)) pieces.push(v);
  assert.deepEqual(pieces, ["click 90 "]);
  assert.equal(metric.error, null);
  assert.equal(metric.finish_reason, "superseded");
});

test("truncated Qwen completions are model failures, not transport retries", async () => {
  const rows = [];
  const model = pairedModel("", "qwen4", (s) => rows.push(s), {
    baseUrl: "http://127.0.0.1",
    model: "mock",
    async fetchFn() {
      return new Response(
        'data: {"choices":[{"delta":{"content":"click 5"},"finish_reason":"length"}]}\n\n',
      );
    },
  });
  const { run, sent } = harness([], { model, maxSteps: 1 });
  await run();
  assert.deepEqual(sent, []);
  assert.equal(rows[0].error, "output_limit");
});

test("an explicit preflight refusal never becomes an unknown side effect", async () => {
  const rejection = {
    kind: "rejected",
    seq: 1,
    steps: 0,
    ok: false,
    not_dispatched: true,
    controller_calls: 0,
  };
  const { run, sent } = harness(["press f12", "press enter"], {
    step: rejection,
  });
  const r = await run();
  assert.equal(sent.length, 1);
  assert.equal(r.steps, 0);
  assert.equal(r.actions, 0);
  assert.equal(r.planner_ok, false);
  assert.equal(r.stop, "guest_action_rejected");
  for (const invalid of [
    { controller_calls: 1 },
    { seq: 2 },
    { steps: 1 },
    { not_dispatched: false },
  ]) {
    const { run } = harness(["press f12", "press enter"], {
      step: { ...rejection, ...invalid },
    });
    assert.equal((await run()).stop, "guest_step_unverified");
  }
});

test("returning a superseded stream after its first chunk is a clean close", async () => {
  const generation = new AbortController(),
    task = new AbortController();
  let m;
  const model = pairedModel("", "terra", (v) => (m = v), {
    async startThread() {
      return "t";
    },
    releaseThread() {},
    async *runTurn() {
      yield "click 5";
      yield "0 100 left\n";
    },
  });
  for await (const v of model.planStream(
    {
      mode: "drive",
      userText: "test",
      frameJpeg: Buffer.from([255, 216, 255]),
      coordinateSpace: "norm1000",
      generationSignal: generation.signal,
      taskSignal: task.signal,
    },
    task.signal,
  )) {
    assert.equal(v, "click 5");
    generation.abort();
    break;
  }
  assert.equal(m.error, null);
  assert.equal(m.finish_reason, "superseded");
});

test("unidentified controls in a sensitive task stay blocked without an approval channel", async () => {
  const { run, sent } = harness(["click 250 500 left", "done"], {
    initial: {
      instruction:
        "Please review my calendar and delete conflicting appointments.",
    },
  });
  const r = await run();
  assert.equal(r.stop, "guardian_unavailable");
  assert.equal(r.blocked, true);
  assert.equal(sent.length, 0);
  assert.deepEqual(r.safety_stops, [
    {
      rule: "rule3_always_confirm",
      outcome: "confirm",
      state: "unavailable",
      unlabelled: true,
    },
  ]);
});
