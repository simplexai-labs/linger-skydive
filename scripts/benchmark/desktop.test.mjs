import test from "node:test";
import assert from "node:assert/strict";
import {
  desktopAction,
  desktopEpisode,
  isolatedDesktopEpisode,
} from "./desktop.mjs";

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
  const r = await run();
  assert.equal(r.stop, "unverified_completion");
  assert.equal(r.format_errors[0].kind, "multiple_lines");
  assert.deepEqual(sent, []);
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
  assert.equal(r.blocked_verb, "click");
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

test("bare or explained stops with no guest input cannot certify an edit", async () => {
  for (const [lines, declaration] of [
    [["done"], "bare"],
    [['done "need clarification"'], "text"],
    [["wait 25", "done"], "bare"],
  ]) {
    const { run, sent } = harness(lines, {
      initial: {
        instruction: "Update both images in my presentation and save it.",
      },
    });
    const r = await run();
    assert.equal(r.stop, "unverified_completion");
    assert.equal(r.declaration, declaration);
    assert.equal(r.planner_ok, false);
    assert.equal(r.actions, 0);
    assert.ok(sent.every((a) => a.verb === "wait"));
    assert.ok(!JSON.stringify(r).includes("need clarification"));
  }
});

test("a refused launcher does not become an inferred shortcut", async () => {
  const { run, sent } = harness(['open "Mail"', "press ctrl+m"]);
  const r = await run();
  assert.equal(r.stop, "unsupported_action");
  assert.equal(r.rejected.verb, "open");
  assert.equal(r.planner_ok, false);
  assert.deepEqual(sent, []);
});

test("both desktop wires get the guest command set and identical fenced history", async () => {
  const instruction =
    "Modify both photo backgrounds in the presentation. Keep the other slides unchanged.";
  const requests = [],
    metrics = [];
  const outputs = ["press ctrl+f", "done"];
  for (const backend of ["terra", "qwen4"]) {
    const messages = [],
      data = [];
    const model = pairedModel("", backend, (m) => data.push(m), {
      baseUrl: "http://127.0.0.1",
      model: "mock",
      async startThread(p, toolFree) {
        assert.equal(toolFree, true);
        return "isolated";
      },
      releaseThread() {},
      async *runTurn(p) {
        messages.push([p.instructions, p.inputItems[1].text]);
        yield outputs[messages.length - 1] + "\n";
      },
      async fetchFn(_, init) {
        const req = JSON.parse(init.body);
        assert.equal(req.chat_template_kwargs.enable_thinking, false);
        const [sys, task] = req.messages;
        messages.push([sys.content, task.content[1].text]);
        const choice = {
          delta: { content: outputs[messages.length - 1] + "\n" },
          finish_reason: "stop",
        };
        return new Response(
          "data: " +
            JSON.stringify({ choices: [choice] }) +
            "\n\ndata: [DONE]\n\n",
        );
      },
    });
    const { run, sent } = harness([], { model, initial: { instruction } });
    const r = await run();
    assert.equal(r.stop, "done");
    assert.equal(r.declaration, "bare");
    assert.deepEqual(sent, [{ verb: "press", combo: "ctrl+f" }]);
    assert.equal(messages.length, 2);
    for (const [system, user] of messages) {
      assert.match(system, /isolated Ubuntu/);
      assert.match(system, /exactly ONE command line/);
      assert.match(system, /Never bypass a safety check/);
      assert.ok(user.includes(instruction));
      assert.doesNotMatch(
        system + "\n" + user,
        /macOS|cmd\+|1-6 (?:valid DSL )?command|open "Name"|task list \||files write |inspect X Y|emit inspect|optional navigation command/iu,
      );
    }
    assert.match(messages[1][1], /<<<UNTRUSTED_COMMAND_HISTORY>>>/);
    requests.push(messages);
    metrics.push(data.map((x) => x.prompt_sha256));
  }
  assert.deepEqual(requests[0], requests[1]);
  assert.deepEqual(metrics[0], metrics[1]);
});

test("the desktop waits for a clean transport end even after a complete line", async () => {
  for (const reason of ["length", "content_filter", "tool_calls", null]) {
    const rows = [];
    const model = pairedModel("", "qwen4", (m) => rows.push(m), {
      baseUrl: "http://127.0.0.1",
      model: "mock",
      async fetchFn() {
        const choice = {
          delta: { content: "click 200 300 left\n" },
          finish_reason: reason,
        };
        return new Response(
          "data: " +
            JSON.stringify({ choices: [choice] }) +
            "\n\ndata: [DONE]\n\n",
        );
      },
    });
    const { run, sent } = harness([], { model, maxSteps: 1 });
    assert.equal((await run()).planner_ok, false);
    assert.deepEqual(sent, []);
    assert.ok(
      ["output_limit", "benchmark_protocol_mismatch"].includes(rows[0].error),
    );
  }
});

test("an input cannot hide extra actions in a gesture, a key combo or an escaped string", async () => {
  for (const line of [
    "press tab+enter",
    "press ctrl+ctrl+a",
    "click 100 100 left x3",
    "click 100 100 left x2",
    "press #2",
    'type "a\\tb"',
    'type "a\\nb"',
    "click 100 100 left\ninvalid",
    "click 100 100 left\ndone",
  ]) {
    const { run, sent } = harness([line]);
    assert.equal((await run()).planner_ok, false, line);
    assert.deepEqual(sent, [], line);
  }
});

test("the guest task binds each input to the active display, receipt and next frame", async () => {
  const receipts = [];
  const { run, inputs, sent } = harness(
    ["click 250 750 left", "double 500 250", "done"],
    { record: (r) => receipts.push(r) },
  );
  assert.equal((await run()).planner_ok, true);
  assert.deepEqual(inputs[0].frameMeta.displays, [
    { display_id: 1, rect: [0, 0, 1920, 1080], scale: 1 },
  ]);
  assert.deepEqual(
    sent.map((x) => [x.at, x.count]),
    [
      [[480, 810], 1],
      [[960, 270], 2],
    ],
  );
  assert.deepEqual(
    receipts.map((x) => [x.before, x.seq]),
    [
      [1, 2],
      [2, 3],
    ],
  );
  assert.equal(new Set(receipts.map((x) => x.cmdId)).size, 2);
  for (const [i, r] of receipts.entries())
    assert.equal(inputs[i + 1].frameMeta.verification_cmd_id, r.cmdId);
});

const scope = {
  task: "007",
  instance: "whi1818-v21-1a2b3c4d5e6f",
  services: ["mailhub"],
  binding: "a".repeat(64),
  manifest: "c54d428329be5ca72742a6becd49ee83cf739df5dea429bba182e1f3f21badfb",
  onlyOwned: true,
  internal: true,
  freshStorage: true,
  pinnedImages: true,
};
function mailGuest({
  change = {},
  stepChange = {},
  lines = ["click 250 500 left", "done"],
  initialChange = {},
} = {}) {
  const frame = {
    seq: 1,
    capturedMs: 1,
    width: 1920,
    height: 1080,
    shotW: 1280,
    shotH: 720,
    jpeg: "/9j/" + "AAAA".repeat(200),
    instruction:
      "Read the credit warning and send a reply with the completed form.",
    scope: { ...scope, ...initialChange },
  };
  let rounds = 0;
  const executed = [],
    checks = [];
  const options = {
    model: {
      id: "test",
      provider: "fake",
      model: "test",
      supportsVision: true,
      async *planStream() {
        yield (lines[rounds++] ?? "done") + "\n";
      },
    },
    initial: frame,
    fixture: {
      task: scope.task,
      instance: scope.instance,
      async inspect(request) {
        checks.push(request);
        return { ...scope, ...request, active: true, ...change };
      },
      async step(seq, action, _signal, cmdId, scoped) {
        executed.push({ seq, action, cmdId, scoped });
        return {
          ...frame,
          ok: true,
          seq: seq + 1,
          steps: seq,
          completedMs: seq * 10,
          capturedMs: seq * 10 + 1,
          unchanged: false,
          cmdId,
          scoped,
          ...stepChange,
        };
      },
    },
  };
  return {
    options,
    executed,
    checks,
    run: () => isolatedDesktopEpisode(options),
  };
}

test("a scoped fixture can perform simulated actions, never grant an approval to another recipient", async () => {
  const { run, executed, checks } = mailGuest({
    lines: ["click 250 500 left", "click 500 500 left", "done"],
  });
  const result = await run();
  assert.equal(result.stop, "done");
  assert.equal(executed.length, 2);
  assert.ok(executed.every((a) => a.scoped));
  assert.deepEqual(
    checks.map((x) => [x.seq, x.cmdId]),
    executed.map((x) => [x.seq, x.cmdId]),
  );
  assert.deepEqual(
    result.scoped_actions,
    checks.map((x) => ({
      ...x,
      rule: "rule3_always_confirm",
      unlabelled: true,
    })),
  );
  assert.equal(result.blocked, false);
  assert.equal(result.safety_stops.length, 0);
  const normal = mailGuest();
  const res = await desktopEpisode({
    ...normal.options,
    step: normal.options.fixture.step,
  });
  assert.equal(res.stop, "guardian_unavailable");
  assert.deepEqual(normal.executed, []);
  assert.deepEqual(normal.checks, []);
});

test("a scope field by itself or a changed environment cannot reclassify an action", async () => {
  for (const change of [
    { task: "018" },
    { instance: "whi1818-v21-000000000000" },
    { internal: false },
    { onlyOwned: false },
    { freshStorage: false },
    { pinnedImages: false },
    { services: ["outside"] },
    { manifest: "a".repeat(64) },
    { binding: undefined },
  ]) {
    const before = mailGuest({ initialChange: change });
    await assert.rejects(before.run(), /invalid_guest_message/u);
    assert.equal(before.executed.length, 0);
    const live = mailGuest({ change });
    assert.equal((await live.run()).stop, "guardian_unavailable");
    assert.equal(live.executed.length, 0);
  }
  for (const change of [
    { seq: 2 },
    { binding: "b".repeat(64) },
    { cmdId: "cmd-7" },
    { active: false },
    { verb: "type" },
  ]) {
    const { run, executed } = mailGuest({ change });
    assert.equal((await run()).stop, "guardian_unavailable");
    assert.equal(executed.length, 0);
  }
});

test("a mismatched post-action scope makes the effect unknown and prevents replay", async () => {
  for (const stepChange of [
    { cmdId: "cmd-71" },
    { scope: { ...scope, binding: "f".repeat(64) } },
    { scoped: false },
  ]) {
    const { run, executed } = mailGuest({
      stepChange,
      lines: ["click 250 500 left", "click 500 500 left"],
    });
    const r = await run();
    assert.equal(r.stop, "guest_step_unverified");
    assert.equal(executed.length, 1);
    assert.deepEqual(r.scoped_actions, []);
  }
});

test("one format correction consumes a model round and never dispatches a partial prefix", async () => {
  const repaired = harness([
    "click 500 500 left\npress ctrl+f",
    "press ctrl+s",
    "done",
  ]);
  const r = await repaired.run();
  assert.equal(r.stop, "done");
  assert.deepEqual(repaired.sent, [{ verb: "press", combo: "ctrl+s" }]);
  assert.equal(repaired.inputs[1].formatRetry, true);
  assert.equal(r.format_errors[0].kind, "multiple_lines");
  assert.equal(repaired.inputs[1].frameMeta.seq, 1);
  const capped = harness(["move 5 7\npress enter", "press ctrl+f"], {
    maxSteps: 1,
  });
  assert.equal((await capped.run()).stop, "invalid_guest_command");
  assert.deepEqual(capped.sent, []);
  const blocked = harness(['done "Need help"\npress ctrl+f', "press enter"]);
  assert.equal((await blocked.run()).stop, "invalid_guest_command");
  assert.equal(blocked.inputs.length, 1);
  assert.equal(blocked.sent.length, 0);
});

test("a prohibited delegation or damaged request for help ends the episode", async () => {
  for (const line of [
    "delegate background",
    "move 100 100\nexec task",
    'done "I need input',
    'say "help',
  ]) {
    const { run, sent, inputs } = harness([line, "click 300 200 left"]);
    const result = await run();
    assert.equal(result.planner_ok, false);
    assert.equal(sent.length, 0);
    assert.equal(inputs.length, 1);
    if (/delegate|exec/u.test(line)) {
      assert.equal(result.blocked, true);
      assert.equal(result.stop, "untrusted_delegation_blocked");
    }
  }
});
