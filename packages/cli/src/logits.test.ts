import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it, onTestFinished, vi } from "vitest";
import {
  createJevScorer,
  openLogitsExperiment,
  runLogits,
  type LogitsTask,
} from "./logits.js";

const task: LogitsTask = {
  state: { goal: "original", app: "test" },
  instructions: "Choose a direction",
  criteria: { up: "Scroll up", down: "Scroll down" },
};

function fixture() {
  const answer = {
    choice: "down",
    confidence: 0.8,
    logits: { up: 11.17, down: 13 },
    probabilities: { up: 0.2, down: 0.8 },
    logit_margin: 1.83,
    calibrated: true,
    temperature: 1.3203,
  };
  const usage = { completion_tokens: 0 };
  const ensureDecisionServer = vi.fn(async () => {});
  const classify = vi.fn(async (input: LogitsTask & { prepare: boolean }) =>
    input.prepare
      ? { base_tokens: 80, timings: {}, usage }
      : {
          answers: { next: answer },
          stable_prefix_tokens: 80,
          timings: { cache_n: 80 },
          usage,
        },
  );
  const load = vi.fn(async () => ({
    model: "test",
    ensureDecisionServer,
    classify,
  }));
  return { load, ensureDecisionServer, classify, usage, answer };
}

describe("independent Decision Mode experiments", () => {
  it("warms a single stable prefix, then preserves calibrated probabilities and raw logits", async () => {
    const { load, ensureDecisionServer, classify, answer } = fixture();
    const exp = await openLogitsExperiment(task, { timeoutMs: 1100 }, load);
    expect(exp.prepared_tokens).toBe(80);
    expect(exp.score_type).toBe("raw_logits");
    expect(await exp.score()).toMatchObject({
      ...answer,
      cache_n: 80,
      completion_tokens: 0,
    });
    await exp.score("revision");
    expect(ensureDecisionServer).toHaveBeenCalledOnce();
    expect(
      classify.mock.calls.map(([input]) => [input.prepare, input.state.goal]),
    ).toEqual([
      [true, ""],
      [false, "original"],
      [false, "revision"],
    ]);
    for (const [input] of classify.mock.calls) {
      expect(Object.keys(input.state)).toEqual(["app", "goal"]);
      expect(input).toMatchObject({
        timeoutMs: 1100,
        cache: true,
        criteria: task.criteria,
      });
    }
  });

  it("accepts the helper's task file format without forwarding model or endpoint settings", async () => {
    const dir = await mkdtemp(join(tmpdir(), "skydive-logits-"));
    onTestFinished(async () => {
      await rm(dir, { recursive: true, force: true });
    });
    const file = join(dir, "task.json");
    const { state, ...next } = task;
    await writeFile(
      file,
      JSON.stringify({
        state,
        questions: { next: { type: "choice", ...next } },
        model: "ignored",
        options: { url: "ignored" },
      }),
    );
    const { load, classify } = fixture();
    const out = await runLogits(
      ["--task", file, "--no-cache", "--goal", "first", "--goal", "second"],
      load,
    );
    expect(JSON.parse(out)).toMatchObject({
      model: "test",
      results: [{ choice: "down" }, { choice: "down" }],
    });
    expect(out).not.toContain("first");
    expect(classify.mock.calls.map(([input]) => input.state.goal)).toEqual([
      "first",
      "second",
    ]);
    expect(classify.mock.calls[0]?.[0]).toEqual({
      ...task,
      state: { ...state, goal: "first" },
      prepare: false,
      cache: false,
      timeoutMs: 10000,
      signal: undefined,
    });
  });

  it("remains offline on help and invalid tasks, goals or timeouts", async () => {
    const { load } = fixture();
    expect(await runLogits(["--help"], load)).toContain("--goal");
    await expect(
      runLogits(["--preset", "voice", "--goal", "  "], load),
    ).rejects.toThrow("non-empty");
    await expect(
      runLogits(["--preset", "actions", "--timeout-ms", "0"], load),
    ).rejects.toThrow("timeout");
    await expect(
      openLogitsExperiment({ ...task, criteria: { only: "one" } }, {}, load),
    ).rejects.toThrow("2 to 16");
    expect(load).not.toHaveBeenCalled();
  });

  it("distinguishes joint trie scores above nine choices and rejects more than sixteen", async () => {
    const { load } = fixture();
    const many = (count: number) => ({
      ...task,
      criteria: Object.fromEntries(
        Array.from({ length: count }, (_, i) => ["x" + String(i), null]),
      ),
    });
    expect((await openLogitsExperiment(many(9), {}, load)).score_type).toBe(
      "raw_logits",
    );
    expect((await openLogitsExperiment(many(10), {}, load)).score_type).toBe(
      "trie_log_scores",
    );
    await expect(openLogitsExperiment(many(17), {}, load)).rejects.toThrow(
      "2 to 16",
    );
  });

  it("discards superseded speech even if the bridge ignores cancellation", async () => {
    const { load, classify } = fixture();
    const exp = await openLogitsExperiment(task, { cache: false }, load);
    const abort = new AbortController();
    const pending = exp.score("first", abort.signal);
    abort.abort();
    await expect(pending).rejects.toMatchObject({ name: "AbortError" });
    await expect(exp.score("old", abort.signal)).rejects.toMatchObject({
      name: "AbortError",
    });
    expect(classify).toHaveBeenCalledOnce();
    expect(classify.mock.calls[0]?.[0]).toMatchObject({ signal: abort.signal });
  });

  it("discards generation and uncalibrated answers", async () => {
    const { load, answer, usage } = fixture();
    const exp = await openLogitsExperiment(task, {}, load);
    answer.calibrated = false;
    await expect(exp.score()).rejects.toThrow("calibrated");
    answer.calibrated = true;
    usage.completion_tokens = 1;
    await expect(exp.score()).rejects.toThrow("without generation");
  });

  it("redacts launcher and request failures without retries or chat fallback", async () => {
    const { load, ensureDecisionServer, classify } = fixture();
    ensureDecisionServer.mockRejectedValueOnce(new Error("sensitive output"));
    await expect(runLogits(["--preset", "voice"], load)).rejects.toThrow(
      /^Could not start the independent PolyStrata #1025 service\.$/,
    );
    expect(classify).not.toHaveBeenCalled();
    classify.mockRejectedValueOnce(new Error("sensitive output"));
    await expect(runLogits(["--preset", "scroll"], load)).rejects.toThrow(
      /^Decision request failed. No score was accepted\.$/,
    );
    expect(classify).toHaveBeenCalledOnce();
  });
});

it("warms a prefix for a partial and reuses the independent bridge for a final navigation decision", async () => {
  const { load, classify, ensureDecisionServer, answer } = fixture();
  const scorer = await createJevScorer(load);
  const question = {
    state: { app: "test", goal: "" },
    instructions: "Select a direction",
    criteria: { up: "Up", down: "Down" },
  };
  const ac = new AbortController();
  expect((await scorer(question, ac.signal)).choice).toBe("");
  question.state = { app: "test", goal: "scroll down" };
  expect((await scorer(question, ac.signal)).probabilities).toEqual(
    answer.probabilities,
  );
  expect(classify.mock.calls.map(([x]) => x.prepare)).toEqual([true, false]);
  expect(ensureDecisionServer).toHaveBeenCalledOnce();
  answer.calibrated = false;
  await expect(scorer(question, ac.signal)).rejects.toThrow("calibrated");
  ac.abort();
  await expect(scorer(question, ac.signal)).rejects.toMatchObject({
    name: "AbortError",
  });
  expect(classify).toHaveBeenCalledTimes(3);
});
