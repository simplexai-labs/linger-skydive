import { describe, expect, it } from "vitest";
import {
  hostVoiceIntentFromEnv,
  intentRequest,
  parseJointScore,
  jointRequest,
  parseIntentScore,
  parseTransitionScore,
  routeIntent,
  needsTransition,
  transitionRequest,
  voiceIntentFromEnv,
  type IntentInput,
} from "./jev-intent.js";
const input: IntentInput = {
  goal: "任务",
  status: "running",
  amendments: [],
  current_action: "",
  last_result: "",
  last_assistant: "",
  last_user: "",
  utterance: "找到了吗？",
};
describe("JEV intent protocol", () => {
  it("keeps state and prefix boundaries identical for joint scoring", () => {
    const body = jointRequest(input);
    expect(body.state).toEqual(intentRequest(input).state);
    expect(body.options).toEqual(intentRequest(input).options);
    expect(
      jointRequest({
        ...input,
        status: "blocked",
        goal: "other",
        utterance: "other",
      }).questions,
    ).toEqual(body.questions);
    expect(jointRequest(input, false).options.kv_cache).toBeUndefined();
    expect(Object.keys(body.questions)).toEqual(["intent"]);
    const done = { ...input, status: "completed" as const };
    const stopped = { ...input, status: "stopped" as const, task_ended: true };
    expect(jointRequest(done).questions).not.toEqual(body.questions);
    expect(jointRequest(stopped).questions).not.toEqual(
      jointRequest(done).questions,
    );
    expect(jointRequest({ ...stopped, status: "waiting" }).questions).toEqual(
      jointRequest(stopped).questions,
    );
    expect(
      jointRequest({ ...input, status: "idle", last_user: "old" }).state,
    ).toEqual({ goal: "", status: "idle", utterance: input.utterance });
    const url = { SKYDIVE_JEV_BASE_URL: "http://127.0.0.1:8080" };
    expect(voiceIntentFromEnv(url)?.transition).toBeUndefined();
    expect(
      voiceIntentFromEnv({ ...url, SKYDIVE_JEV_ROUTING: "serial" })?.transition,
    ).toBeTypeOf("function");
    const joint = voiceIntentFromEnv({ ...url, SKYDIVE_JEV_ROUTING: "joint" });
    expect(joint).toBeTypeOf("function");
    expect(joint?.transition).toBeUndefined();
  });
  it("only accepts calibrated pairs offered in that task state", () => {
    const reply = (choice: string, calibrated = true) => ({
      answers: {
        intent: { choice, confidence: 0.91, margin: 0.72, calibrated },
      },
      usage: { completion_tokens: 0 },
    });
    const stopped = { ...input, task_ended: true };
    for (const context of [
      input,
      stopped,
      { ...input, status: "completed" as const },
      { ...input, status: "idle" as const },
    ]) {
      for (const key of Object.keys(
        jointRequest(context).questions.intent.criteria,
      )) {
        const mapped = parseJointScore(reply(key), context);
        expect(mapped.choice).toBe(key.split("_")[0]);
        expect(mapped.transition).toBe(key.split("_")[1]);
      }
    }
    expect(() => parseJointScore(reply("CORRECT_NOW"), input)).toThrow();
    expect(() => parseJointScore(reply("SUPPLEMENT"), stopped)).toThrow();
    expect(() => parseJointScore(reply("NEW"), input)).toThrow();
    expect(() => parseJointScore(reply("constructor"), input)).toThrow();
    expect(() => parseJointScore(reply("ASK", false), input)).toThrow();
  });
  it("validates every raw joint score and preserves its calibration status", () => {
    const intent = {
      choice: "ASK",
      calibrated: false,
      confidence: 0.91,
      margin: 0.72,
    };
    const raw = {
      model: "local",
      answers: { intent },
      calibration: { key: "uncalibrated", calibrated: false },
      usage: { completion_tokens: 0 },
    };
    expect(parseJointScore(raw, input, "local")).toMatchObject({
      choice: "ASK",
      calibrated: false,
    });
    expect(() => parseJointScore(raw, input)).toThrow();
    for (const bad of [
      { model: "other" },
      { calibration: undefined },
      { calibration: { key: "other", calibrated: false } },
      { calibration: { key: "uncalibrated", calibrated: true } },
      { usage: { completion_tokens: 1 } },
      ...[
        { calibrated: undefined },
        { calibrated: "false" },
        { calibrated: true },
        { margin: -1 },
        { confidence: 2 },
        { choice: "CORRECT_NOW" },
      ].map((change) => ({ answers: { intent: { ...intent, ...change } } })),
    ]) {
      expect(() =>
        parseJointScore({ ...raw, ...bad }, input, "local"),
      ).toThrow();
    }
  });
  it("keeps the prompt static across tasks, clipping context but preserving the final", () => {
    const a = intentRequest(input);
    const b = intentRequest({
      ...input,
      goal: "长".repeat(800),
      amendments: ["old", "new", "last"],
      utterance: "刚才那个改成另外一份",
    });
    expect(a.questions).toEqual(b.questions);
    expect(Object.keys(a.questions.intent.criteria)).toHaveLength(6);
    expect(Object.keys(b.state)[0]).toBe("goal");
    expect(b.options.kv_cache?.field).toBe(b.options.stable_field);
    expect(b.state.amendments).toEqual(["new", "last"]);
    expect(b.state.goal).toHaveLength(240);
    expect(b.state.utterance).toBe("刚才那个改成另外一份");
  });
  it("sends no stale context when idle", () => {
    const idle = intentRequest({
      ...input,
      status: "idle",
      last_user: "old",
      amendments: ["stale"],
    });
    expect(idle.state).toEqual({
      goal: "",
      status: "idle",
      utterance: input.utterance,
    });
  });
  it("keeps task context bounded and distinct from confirmation state", () => {
    const current = {
      ...input,
      last_assistant: "I am ready.",
      prior_steps: ["old", "click ok", "press ok"],
    };
    const request = intentRequest(current);
    expect(request.state).toEqual({
      goal: "任务",
      status: "running",
      last_assistant: "I am ready.",
      prior_steps: ["click ok", "press ok"],
      utterance: input.utterance,
    });
    expect(transitionRequest(current).state).toEqual(request.state);
    expect(transitionRequest(current).options).toEqual(request.options);
    expect(
      transitionRequest({ ...current, utterance: "different" }).questions,
    ).toEqual(transitionRequest(current).questions);
    expect(
      intentRequest({ ...current, pending_confirmation: true }).state
        .pending_confirmation,
    ).toBe(true);
  });
  it("checks fresh requests after interruption with a dedicated stable prefix", () => {
    const interrupted = {
      ...input,
      status: "stopped",
      task_ended: true,
    } as const;
    const next = {
      ...interrupted,
      goal: "another task",
      utterance: "retry it",
    };
    expect(intentRequest(interrupted).questions).toEqual(
      intentRequest(input).questions,
    );
    expect(transitionRequest(next).questions).toEqual(
      transitionRequest(interrupted).questions,
    );
    expect(transitionRequest(next).questions).not.toEqual(
      transitionRequest(input).questions,
    );
    expect(transitionRequest(next).options).toEqual(
      transitionRequest(input).options,
    );
    expect(transitionRequest(next).state.task_ended).toBe(true);
    for (const intent of ["SUPPLEMENT", "CORRECT", "NEW"] as const) {
      expect(needsTransition(intent, false, true)).toBe(true);
      expect(routeIntent(intent, false, "stopped", "NOW")).toBe("new_task");
      expect(routeIntent(intent, false, "stopped", "AFTER")).toBe("clarify");
    }
    for (const intent of ["ASK", "STOP", "IGNORE"] as const)
      expect(needsTransition(intent, false, true)).toBe(false);
  });
  it("preserves the dependency if a task ends during scheduling", () => {
    expect(routeIntent("NEW", true, "running", "AFTER")).toBe("queue_task");
    expect(routeIntent("NEW", false, "completed", "AFTER")).toBe("new_task");
    for (const status of ["blocked", "waiting", "stopped", "idle"] as const)
      expect(routeIntent("NEW", false, status, "AFTER")).toBe("clarify");
    expect(routeIntent("NEW", false, "completed", "CLARIFY")).toBe("clarify");
    expect(routeIntent("NEW", true, "running", "NOW")).toBe("new_task");
    expect(needsTransition("ASK", true)).toBe(false);
    expect(needsTransition("SUPPLEMENT", false)).toBe(true);
    expect(needsTransition("NEW", false)).toBe(false);
    expect(routeIntent("SUPPLEMENT", false, "completed")).toBe("clarify");
    expect(routeIntent("SUPPLEMENT", false, "completed", "AFTER")).toBe(
      "new_task",
    );
    expect(routeIntent("CORRECT", false, "completed")).toBe("clarify");
  });
  it("rejects a semantic class as a transition and vice versa", () => {
    const reply = (choice: string) => ({
      answers: {
        intent: { choice, confidence: 0.9, margin: 0.8, calibrated: true },
      },
      usage: { completion_tokens: 0 },
    });
    expect(parseTransitionScore(reply("NOW")).choice).toBe("NOW");
    expect(() => parseTransitionScore(reply("NEW"))).toThrow();
    expect(() => parseIntentScore(reply("NOW"))).toThrow();
  });
  it("defaults to discovery, respects opt-out and fails closed on an invalid override", () => {
    expect(hostVoiceIntentFromEnv({})).toBeUndefined();
    expect(
      hostVoiceIntentFromEnv({ SKYDIVE_JEV_ROUTING: "auto" }),
    ).toBeUndefined();
    expect(hostVoiceIntentFromEnv({ SKYDIVE_JEV_ROUTING: "strict" })).toBe(
      "strict",
    );
    expect(hostVoiceIntentFromEnv({ SKYDIVE_JEV_ROUTING: "off" })).toBe(false);
    expect(
      hostVoiceIntentFromEnv({
        SKYDIVE_JEV_ROUTING: "off",
        SKYDIVE_JEV_BASE_URL: "http://localhost:8080",
      }),
    ).toBe(false);
    expect(
      hostVoiceIntentFromEnv({ SKYDIVE_JEV_BASE_URL: "https://example.com" }),
    ).toBe(false);
  });
  it("requires loopback for a separate classifier override", () => {
    expect(
      voiceIntentFromEnv({ OPENAI_BASE_URL: "http://127.0.0.1" }),
    ).toBeUndefined();
    expect(
      voiceIntentFromEnv({ SKYDIVE_JEV_BASE_URL: "https://example.com" }),
    ).toBeUndefined();
    expect(
      voiceIntentFromEnv({ SKYDIVE_JEV_BASE_URL: "http://127.0.0.1:1234/v1" }),
    ).toBeTypeOf("function");
  });
  it("accepts only calibrated, bounded choices and no generation", () => {
    const a = {
      choice: "ASK",
      calibrated: true,
      confidence: 0.96,
      margin: 0.94,
    };
    const make = (override: object, completion_tokens = 0) => ({
      answers: { intent: { ...a, ...override } },
      usage: { completion_tokens },
    });
    expect(parseIntentScore(make({})).choice).toBe("ASK");
    for (const bad of [
      { choice: "junk" },
      { choice: "constructor" },
      { calibrated: false },
      { margin: NaN },
      { confidence: 1.1 },
    ]) {
      expect(() => parseIntentScore(make(bad))).toThrow();
    }
    expect(() => parseIntentScore(make({}, 1))).toThrow();
  });
});
