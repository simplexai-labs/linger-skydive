import { readFileSync } from "node:fs";
import { cases } from "./cases.mjs";
import { followups } from "./followups.mjs";
import { interrupted } from "./interrupted.mjs";
import {
  INTENT_TIMEOUT_MS,
  allowLocalRawJev,
  parseIntentScore,
  jointRequest,
  parseJointScore,
  intentRequest,
  intentStrategy,
  transitionRequest,
  parseTransitionScore,
  needsTransition,
  routeIntent,
} from "../../packages/core/dist/voice/jev-intent.js";
import {
  triageUtterance,
  isSpokenStop,
} from "../../packages/core/dist/voice/index.js";
import {
  loopbackFetch,
  normalizeLoopbackApiV1BaseUrl,
} from "../../packages/core/dist/transport/loopback-http.js";
const dir = process.argv[2];
const env = process.env;
const joint = env.SKYDIVE_JEV_ROUTING !== "serial";
const url = normalizeLoopbackApiV1BaseUrl(env.SKYDIVE_JEV_BASE_URL);
const repetitions = Number(env.REPS || 1);
const model = env.SKYDIVE_JEV_MODEL?.trim();
const rawModel = allowLocalRawJev(url, model, env) ? model : undefined;
const rows = cases(dir);
if (env.FOLLOW_UPS) rows.push(...followups());
if (env.INTERRUPTED) rows.push(...interrupted());
async function request(body) {
  const start = performance.now();
  const response = await loopbackFetch(url + "/classifier", {
    method: "POST",
    headers: {
      "Content-Type": "application/json",
      ...(env.SKYDIVE_JEV_API_KEY && {
        Authorization: "Bearer " + env.SKYDIVE_JEV_API_KEY,
      }),
    },
    signal: AbortSignal.timeout(5000),
    body: JSON.stringify({ model, ...body }),
  });
  if (!response.ok) throw Error("HTTP " + response.status);
  const data = await response.json();
  return {
    data,
    ms: performance.now() - start,
    serviceMs: data.timings?.prompt_ms,
  };
}
const emit = (row) => console.log(JSON.stringify(row));
const strategyToIntent = Object.fromEntries(
  Object.entries(intentStrategy).map(([k, v]) => [v, k]),
);
// Original three tasks keep their historical options and gold labels.
if (dir && !env.SKIP_LEGACY) {
  const { tasks, samples } = JSON.parse(readFileSync(dir + "/legacy.json"));
  for (const { id, task, gold, state } of samples) {
    const [instructions, criteria] = tasks[task];
    const { data, ms, serviceMs } = await request({
      state,
      questions: { [task]: { type: "choice", instructions, criteria } },
      options: { raw_logits: true },
    });
    emit({
      group: "legacy-" + task,
      id,
      gold,
      choice: data.answers[task].choice,
      ms,
      serviceMs,
    });
  }
}
const warmups = joint
  ? ["running", "idle", "completed", "stopped"].map((status) => [
      "joint-" + status,
      (input) =>
        jointRequest({ ...input, status, task_ended: status === "stopped" }),
    ])
  : [
      ["intent", intentRequest],
      ["transition", transitionRequest],
      [
        "interrupted",
        (input) => transitionRequest({ ...input, task_ended: true }),
      ],
    ];
for (const [stage, make] of warmups) {
  const empty = make({
    ...rows[0].input,
    goal: "",
    status: "idle",
    utterance: "",
  });
  empty.options.kv_cache.prepare = true;
  const warm = await request(empty);
  emit({
    group: "prepare",
    stage,
    model: warm.data.model,
    ms: warm.ms,
    serviceMs: warm.serviceMs,
    tokens: warm.data.kv_cache?.base_tokens ?? warm.data.base_tokens,
  });
}
let failures = 0;
for (let rep = 0; rep < repetitions; rep++) {
  for (const [
    idx,
    { group, id, gold, input, original, expectedRoute },
  ] of rows.entries()) {
    const active =
      !input.task_ended &&
      ["blocked", "running", "waiting"].includes(input.status);
    const ctx = {
      mode: "drive",
      activeTaskRunning: active,
      nowMs: 1000,
      lastSayText: input.last_assistant,
      lastSayAtMs: 900,
    };
    const start = performance.now();
    const baseline = triageUtterance(input.utterance, ctx).decision;
    const baseMs = performance.now() - start;
    const main = strategyToIntent[baseline];
    const stop = isSpokenStop(input.utterance, active);
    const arms = env.CACHE_ONLY
      ? [true]
      : (idx + rep) % 2
        ? [false, true]
        : [true, false];
    for (const cache of arms) {
      try {
        const {
          data,
          ms: primaryMs,
          serviceMs,
        } = await request(
          joint ? jointRequest(input, cache) : intentRequest(input, cache),
        );
        const score = joint
          ? parseJointScore(data, input, rawModel)
          : parseIntentScore(data);
        let scheduling;
        if (
          !joint &&
          !stop &&
          needsTransition(score.choice, active, input.task_ended)
        ) {
          const second = await request(transitionRequest(input, cache));
          scheduling = {
            ...parseTransitionScore(second.data),
            ms: second.ms,
            serviceMs: second.serviceMs,
          };
        }
        const ms = primaryMs + (scheduling?.ms ?? 0);
        const effective = stop
          ? "stop"
          : primaryMs > INTENT_TIMEOUT_MS
            ? baseline
            : ms > INTENT_TIMEOUT_MS
              ? "clarify"
              : routeIntent(
                  score.choice,
                  active,
                  input.status,
                  score.transition ?? scheduling?.choice,
                );
        failures = 0;
        const route = stop
          ? "STOP"
          : primaryMs > INTENT_TIMEOUT_MS
            ? main
            : score.choice;
        emit({
          group,
          id,
          rep,
          cache,
          gold,
          main,
          original,
          baseline,
          route,
          stop,
          baseMs,
          ...score,
          ...(joint && { jointLabel: data.answers.intent.choice }),
          primaryMs,
          scheduling,
          effective,
          expectedRoute,
          ms,
          serviceMs,
        });
      } catch (e) {
        if (++failures >= 3)
          throw new Error("Consecutive failures, stopping benchmark");
        emit({
          group,
          id,
          rep,
          cache,
          gold,
          main,
          original,
          baseline,
          route: main,
          baseMs,
          error: e.name,
        });
      }
    }
  }
}
