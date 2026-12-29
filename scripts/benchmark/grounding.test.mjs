import { test } from "node:test";
import assert from "node:assert/strict";
import { ground } from "./grounding.mjs";
import { pairedModel } from "./paired-model.mjs";
import { LiveModelClient } from "../../packages/core/dist/live/model-client.js";

const sample = {
  instruction: "Choose a row in the table.",
  jpeg: "/9j/AA==",
  shotW: 1280,
  shotH: 720,
  origW: 1920,
  origH: 1080,
};
const output = (...lines) =>
  ground(sample, {
    async *planStream() {
      yield* lines;
    },
  });

test("the same scaled observation and same fenced text reach both transports", async () => {
  const metrics = [];
  let q,
    t,
    released = 0;
  const endpoint = {
    baseUrl: "http://127.0.0.1",
    model: "mock",
    async fetchFn(_, init) {
      q = JSON.parse(init.body);
      const choice = {
        delta: { content: "<think>click 7 8</think>\nclick 500 500 left" },
        finish_reason: "stop",
      };
      return new Response(
        "data: " +
          JSON.stringify({ choices: [choice] }) +
          "\n\ndata: [DONE]\n\n",
      );
    },
  };
  const client = {
    async startThread(p, noTools) {
      assert.equal(noTools, true);
      assert.equal(p.effort, "low");
      return "one";
    },
    releaseThread() {
      ++released;
    },
    async *runTurn(p) {
      t = p;
      yield "click 500 ";
      yield "500 left\n";
    },
  };
  for (const [name, transport] of [
    ["terra", client],
    ["qwen4", endpoint],
  ]) {
    const r = await ground(
      sample,
      pairedModel("", name, (m) => metrics.push(m), transport),
    );
    assert.deepEqual(r.point, [960, 540]);
    assert.equal(r.protocol_ok, true);
  }
  assert.equal(released, 1);
  assert.deepEqual(q.messages[0].content, t.instructions);
  assert.match(t.instructions, /single screenshot grounding/u);
  assert.deepEqual(q.messages[1].content[0].image_url.url, t.inputItems[0].url);
  assert.deepEqual(q.messages[1].content[1].text, t.inputItems[1].text);
  assert.equal(q.temperature, 0);
  assert.equal(q.max_tokens, 1024);
  assert.equal(q.chat_template_kwargs.enable_thinking, false);
  assert.equal(metrics.length, 2);
  for (const k of ["prompt_sha256", "image_sha256"])
    assert.equal(metrics[0][k], metrics[1][k]);
  assert.ok(metrics.every((x) => !x.error));
  assert.ok(!JSON.stringify(metrics).includes(sample.instruction));
});

test("only explicit abstentions receive refusal credit", async () => {
  for (const s of [
    "",
    "done",
    'say "ok"\n',
    "wait 100\n",
    'done "absent"\nnot_valid',
    'click 1 1\ndone "absent"',
    "<think>click 1 1</think>",
  ]) {
    assert.equal((await output(s)).refusal, false, s);
  }
  assert.equal((await output('done "ab', 'sent"')).refusal, true);
  const v = await output("click 0.5 0.25 left");
  assert.deepEqual(v.point, [960, 270]);
  assert.equal(v.fractional_pairs, 1);
});

test("never flush a tail after loss of the command-only thread", async () => {
  let released = false,
    metric;
  const client = {
    async startThread() {
      return "new";
    },
    releaseThread() {
      released = true;
    },
    async *runTurn() {
      yield 'done "absent"';
      throw new Error("private diagnostic");
    },
  };
  await assert.rejects(
    ground(
      sample,
      pairedModel(
        "",
        "terra",
        (m) => {
          metric = m;
        },
        client,
      ),
    ),
    /^Error: transport$/,
  );
  assert.equal(metric.error, "transport");
  assert.equal(released, true);
  assert.ok(!JSON.stringify(metric).includes("private diagnostic"));
});

test("an empty refined instruction cannot create a prediction or a refusal", async () => {
  let called = false;
  for (const instruction of ["", " \n\t"]) {
    await assert.rejects(
      ground(
        { ...sample, instruction },
        {
          async *planStream() {
            called = true;
            yield 'done "absent"\n';
          },
        },
      ),
      /bad_sample/u,
    );
  }
  assert.equal(called, false);
});

test("paired Slow reviews keep the verifier JSON contract with and without a frame", async () => {
  const decision = JSON.stringify({
    goal_met: false,
    keep_running: true,
    next_plan: "click 42 56",
  });
  const prompts = [];
  const endpoint = {
    baseUrl: "http://127.0.0.1",
    model: "mock",
    async fetchFn(_, init) {
      const request = JSON.parse(init.body);
      prompts.push(request.messages[0].content);
      assert.equal(request.chat_template_kwargs.enable_thinking, false);
      return new Response(
        "data: " +
          JSON.stringify({
            choices: [{ delta: { content: decision }, finish_reason: "stop" }],
          }) +
          "\n\ndata: [DONE]\n\n",
      );
    },
  };
  const server = {
    async startThread(params, noTools) {
      assert.equal(noTools, true);
      prompts.push(params.instructions);
      return "review";
    },
    releaseThread() {},
    async *runTurn() {
      yield decision;
    },
  };
  for (const [backend, transport] of [
    ["qwen4", endpoint],
    ["terra", server],
  ]) {
    const model = new LiveModelClient({
      adapter: pairedModel("", backend, () => {}, transport),
      settings: { coordinateSpace: "norm1000" },
    });
    for (const withFrame of [true, false]) {
      const content = withFrame
        ? [
            {
              type: "image_url",
              image_url: { url: "data:image/jpeg;base64," + sample.jpeg },
            },
            { type: "text", text: "verify" },
          ]
        : "verify";
      const result = await model.completeSlow(
        [
          { role: "system", content: "Verify the result" },
          { role: "user", content },
        ],
        new AbortController().signal,
      );
      assert.equal(result.content, decision);
    }
  }
  assert.equal(prompts.length, 4);
  assert.equal(new Set(prompts).size, 1);
  assert.match(prompts[0], /requested JSON object/);
  assert.doesNotMatch(prompts[0], /done "the answer"/);
});
