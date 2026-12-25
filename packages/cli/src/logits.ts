// Text-only bridge. Desktop control and chat settings stay outside this module.
import type { JevScorer } from "@linger-skydive/core";
import { readFile } from "node:fs/promises";
import { homedir } from "node:os";
import { join } from "node:path";
import { pathToFileURL } from "node:url";
import { parseArgs } from "node:util";

const directory = join(homedir(), ".local/share/polystrata-1025-4fc2c354");

export interface LogitsTask {
  state: Record<string, string> & { goal: string };
  instructions: string;
  criteria: Record<string, string | null>;
}

interface Score {
  choice: string;
  confidence: number;
  probabilities: Record<string, number>;
  logits: Record<string, number>;
  logit_margin: number;
  calibrated: boolean;
  temperature: number;
}

interface Bridge {
  model: string;
  ensureDecisionServer(): Promise<void>;
  classify(
    input: LogitsTask & {
      prepare: boolean;
      cache: boolean;
      timeoutMs: number;
      signal?: AbortSignal;
    },
  ): Promise<{
    answers?: { next: Score };
    base_tokens?: number;
    stable_prefix_tokens?: number;
    timings: { cache_n?: number };
    usage: { completion_tokens: number };
  }>;
}

async function loadBridge(): Promise<Bridge> {
  const path = join(directory, "skydive-logits.mjs");
  try {
    return await import(pathToFileURL(path).href);
  } catch {
    throw new Error("Could not load the PolyStrata #1025 helper at " + path);
  }
}

const voice: LogitsTask = {
  state: { app: "语音助手", goal: "打开日历，算了，先别打开" },
  instructions: "根据最后一句话判断应该继续、取消，还是等待进一步信息。",
  criteria: {
    keep: "继续原任务",
    cancel: "撤销原任务",
    wait: "尚未说完或不确定",
  },
};

const scroll: LogitsTask = {
  state: { app: "文档", goal: "往下滚动一点" },
  instructions:
    "按最后意图选页面浏览方向。向下浏览看到下文，向上看到上文。叫停、否定或没说完就等待。目标区域不明确或不是滚动时交给规划器。",
  criteria: {
    wait: "等待或停止，不滚动",
    plan: "需要规划或定位",
    up: "向上滚动",
    down: "向下滚动",
    left: "向左滚动",
    right: "向右滚动",
  },
};

// Synthetic controls. The labels identify suggestions, never coordinates or
// commands. No live AX values or screen contents are read by this module.
const actions: LogitsTask = {
  state: { app: "日历", goal: "切换到周视图" },
  instructions:
    "只选最后明确要求的一个操作。叫停、否定、没说完时等待。不确定、需要读屏、目标缺失或多步任务交给规划器。",
  criteria: {
    wait: "等待，不操作",
    plan: "交给规划器",
    up: "向上滚动",
    down: "向下滚动",
    day: "点击日视图按钮",
    week: "点击周视图按钮",
    month: "点击月视图按钮",
    today: "点击今天按钮",
  },
};

function object(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function parseTask(input: unknown): LogitsTask {
  if (
    !object(input) ||
    !object(input.state) ||
    typeof input.state.goal !== "string" ||
    !Object.values(input.state).every((v) => typeof v === "string")
  ) {
    throw new Error("Use text-only state fields with a string goal.");
  }
  const question =
    input.questions === undefined
      ? input
      : object(input.questions) && Object.keys(input.questions).length === 1
        ? input.questions.next
        : undefined;
  if (
    !object(question) ||
    (question.type !== undefined && question.type !== "choice") ||
    typeof question.instructions !== "string" ||
    !question.instructions.trim() ||
    !object(question.criteria)
  )
    throw new Error(
      "Expected a single choice question with instructions and criteria.",
    );
  const entries = Object.entries(question.criteria);
  if (
    entries.length < 2 ||
    entries.length > 16 ||
    entries.some(([k, v]) => !k.trim() || (typeof v !== "string" && v !== null))
  ) {
    throw new Error(
      "Expected 2 to 16 named candidates with text or null descriptions.",
    );
  }
  return {
    state: input.state as LogitsTask["state"],
    instructions: question.instructions,
    criteria: question.criteria as LogitsTask["criteria"],
  };
}

// Drop the original cause because a launcher or HTTP error can contain secrets.
function requestFailure(error: unknown): Error {
  return new Error(
    error instanceof Error && error.name === "TimeoutError"
      ? "Decision request timed out."
      : "Decision request failed. No score was accepted.",
  );
}

/** Start once outside the latency budget. Normal requests populate the
 * helper's stable prefix cache without an extra prepare round trip. */
export async function createJevScorer(load = loadBridge): Promise<JevScorer> {
  const bridge = await load();
  try {
    await bridge.ensureDecisionServer();
  } catch {
    throw new Error(
      "Could not start the independent PolyStrata #1025 service.",
    );
  }
  return async (task, signal) => {
    signal.throwIfAborted();
    const prepare = task.state.goal === "";
    const response = await bridge.classify({
      ...task,
      cache: true,
      prepare,
      timeoutMs: 450,
      signal,
    });
    signal.throwIfAborted();
    if (prepare) return { choice: "", probabilities: {} };
    const answer = response.answers?.next;
    if (!answer?.calibrated || response.usage.completion_tokens !== 0)
      throw new Error("Expected calibrated scores without generation.");
    return { choice: answer.choice, probabilities: answer.probabilities };
  };
}

// Keep credentials and lifecycle in the installed helper. Prepare once per
// experiment, then make exactly one classifier request per complete hypothesis.
export async function openLogitsExperiment(
  task: LogitsTask,
  { cache = true, timeoutMs = 10000 } = {},
  load = loadBridge,
) {
  const { state, instructions, criteria } = parseTask(task);
  if (!Number.isInteger(timeoutMs) || timeoutMs < 1 || timeoutMs > 2147483647)
    throw new Error("Expected a positive timeout in milliseconds.");
  const { goal: initialGoal, ...fixed } = state;
  const base = { instructions, criteria: { ...criteria }, cache, timeoutMs };
  const bridge = await load();
  try {
    await bridge.ensureDecisionServer();
  } catch {
    throw new Error(
      "Could not start the independent PolyStrata #1025 service.",
    );
  }
  async function request(goal: string, prepare: boolean, signal?: AbortSignal) {
    signal?.throwIfAborted();
    try {
      const result = await bridge.classify({
        ...base,
        state: { ...fixed, goal },
        prepare,
        signal,
      });
      signal?.throwIfAborted();
      return result;
    } catch (error) {
      signal?.throwIfAborted();
      throw requestFailure(error);
    }
  }
  const prepared = cache ? (await request("", true)).base_tokens : undefined;
  return {
    model: bridge.model,
    prepared_tokens: prepared,
    score_type:
      Object.keys(criteria).length <= 9 ? "raw_logits" : "trie_log_scores",
    async score(goal = initialGoal, signal?: AbortSignal) {
      if (typeof goal !== "string" || !goal.trim())
        throw new Error("Expected a non-empty goal.");
      const t0 = performance.now();
      const response = await request(goal, false, signal);
      const answer = response.answers?.next;
      if (!answer?.calibrated || response.usage.completion_tokens !== 0)
        throw new Error("Expected calibrated scores without generation.");
      return {
        choice: answer.choice,
        confidence: answer.confidence,
        logits: answer.logits,
        probabilities: answer.probabilities,
        logit_margin: answer.logit_margin,
        calibrated: answer.calibrated,
        temperature: answer.temperature,
        completion_tokens: response.usage.completion_tokens,
        stable_prefix_tokens: response.stable_prefix_tokens,
        cache_n: response.timings.cache_n ?? 0,
        elapsed_ms: Math.round((performance.now() - t0) * 10) / 10,
      };
    },
  };
}

export async function runLogits(argv: readonly string[], load = loadBridge) {
  const { values } = parseArgs({
    args: [...argv],
    options: {
      help: { type: "boolean", short: "h" },
      preset: { type: "string" },
      task: { type: "string" },
      goal: { type: "string", multiple: true },
      "no-cache": { type: "boolean" },
      "timeout-ms": { type: "string" },
    },
  });
  if (values.help)
    return "pnpm logits [--preset calendar|voice|scroll|actions | --task FILE] [--goal TEXT ...] [--timeout-ms N] [--no-cache]\n";
  if (values.task !== undefined && values.preset !== undefined)
    throw new Error("Choose either --task or --preset.");
  let task: LogitsTask;
  switch (values.preset ?? "calendar") {
    case "voice":
      task = voice;
      break;
    case "scroll":
      task = scroll;
      break;
    case "actions":
      task = actions;
      break;
    case "calendar": {
      const text = await readFile(
        values.task ?? join(directory, "example.json"),
        "utf8",
      );
      let value: unknown;
      try {
        value = JSON.parse(text);
      } catch {
        throw new Error("Invalid decision task JSON.");
      }
      task = parseTask(value);
      break;
    }
    default:
      throw new Error("Unknown logits preset. Run pnpm logits --help.");
  }
  const goals = values.goal ?? [task.state.goal];
  if (goals.some((goal) => !goal.trim()))
    throw new Error("Expected non-empty goals.");
  const { score, ...info } = await openLogitsExperiment(
    task,
    {
      cache: !values["no-cache"],
      timeoutMs: Number(values["timeout-ms"] ?? 10000),
    },
    load,
  );
  const results = [];
  for (const goal of goals) results.push(await score(goal));
  return JSON.stringify({ ...info, results }, null, 2) + "\n";
}
