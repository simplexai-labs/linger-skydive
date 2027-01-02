import { describe, expect, it, vi } from "vitest";
import { loopbackFetch } from "../transport/loopback-http.js";
import { detectJev } from "../voice/jev-intent.js";
import { resolveLiveModelConfig } from "./model-client.js";
import {
  activeFollowUpRouter,
  explainVoiceTask,
  voiceIntentConnection,
} from "./voice-intent-provider.js";

function config(baseUrl: string) {
  return resolveLiveModelConfig({
    provider: "openai-compatible",
    baseUrl,
    model: "pool/selected-model",
  });
}

describe("local follow-up compatibility", () => {
  const input = {
    goal: "Inspect the report",
    status: "running",
    amendments: [],
    current_action: "",
    last_result: "",
    last_user: "",
    last_assistant: "",
    utterance: "Any progress?",
  } as const;
  const local = config("http://localhost:8000/v1");
  it.each([400, 422])(
    "retries HTTP %i once and remembers compatibility only for this router",
    async (status) => {
      const fetchFn = vi
        .fn<
          typeof fetch
        >(async () => Response.json({ choices: [{ message: { content: "ASK" } }] }))
        .mockResolvedValueOnce(new Response(null, { status }));
      const router = activeFollowUpRouter({ ...local, fetchFn })!;
      const signal = new AbortController().signal;
      await expect(router(input, signal)).resolves.toMatchObject({
        choice: "ASK",
      });
      await router(input, signal);
      await activeFollowUpRouter({ ...local, fetchFn })!(input, signal);
      expect(fetchFn).toHaveBeenCalledTimes(4);
      const bodies = fetchFn.mock.calls.map(([url, init]) => {
        expect(url).toBe("http://localhost:8000/v1/chat/completions");
        expect(init?.signal).toBe(signal);
        expect(init?.redirect).toBe("error");
        if (typeof init?.body !== "string") throw Error("expected JSON");
        return JSON.parse(init.body);
      });
      expect(bodies[0]).toEqual({
        ...bodies[1],
        chat_template_kwargs: { enable_thinking: false },
      });
      expect(bodies[1]).not.toHaveProperty("chat_template_kwargs");
      expect(bodies[2]).toEqual(bodies[1]);
      expect(bodies[3]).toEqual(bodies[0]);
    },
  );

  it.each([401, 503, 400])(
    "does not retry HTTP %i after cancellation or on unrelated errors",
    async (status) => {
      const controller = new AbortController();
      const fetchFn = vi.fn<typeof fetch>(async () => {
        if (status === 400) controller.abort();
        return new Response(null, { status });
      });
      const router = activeFollowUpRouter({ ...local, fetchFn })!;
      await expect(router(input, controller.signal)).rejects.toThrow();
      expect(fetchFn).toHaveBeenCalledOnce();
    },
  );
});

describe("voice classifier discovery", () => {
  it("honors optional pins, strict routing and hosted calibration requirements", () => {
    const local = config("http://192.168.1.2:8000/v1");
    const env = {
      SKYDIVE_JEV_UNCALIBRATED_BASE_URL: local.baseUrl + "/",
      SKYDIVE_JEV_UNCALIBRATED_MODEL: local.model,
    };
    expect(voiceIntentConnection(local, env)?.allowUncalibrated).toBe(true);
    expect(voiceIntentConnection(local, {})?.allowUncalibrated).toBe(true);
    expect(
      voiceIntentConnection(local, { SKYDIVE_JEV_ROUTING: "strict" })
        ?.allowUncalibrated,
    ).toBe(false);
    expect(
      voiceIntentConnection(local, {
        SKYDIVE_JEV_UNCALIBRATED_MODEL: local.model,
      })?.allowUncalibrated,
    ).toBe(false);
    expect(
      voiceIntentConnection({ ...local, model: "other" }, env)
        ?.allowUncalibrated,
    ).toBe(false);
    expect(
      voiceIntentConnection(config("http://192.168.1.2:8001/v1"), env)
        ?.allowUncalibrated,
    ).toBe(false);
    const hosted = config("https://infer.polystrata.ai/v1");
    expect(voiceIntentConnection(hosted, {})?.allowUncalibrated).toBe(false);
    expect(
      voiceIntentConnection(hosted, {
        ...env,
        SKYDIVE_JEV_UNCALIBRATED_BASE_URL: hosted.baseUrl,
      })?.allowUncalibrated,
    ).toBe(false);
  });

  it.each([
    ["http://127.0.0.1:8000", "http://127.0.0.1:8000/v1/classifier"],
    ["http://[::1]:8000/v1/", "http://[::1]:8000/v1/classifier"],
    [
      "http://192.168.1.2:8123/gateway/v1/chat/completions",
      "http://192.168.1.2:8123/gateway/v1/classifier",
    ],
    [
      "https://infer.polystrata.ai/api/v1",
      "https://infer.polystrata.ai/api/v1/classifier",
    ],
  ])(
    "uses only the current API and preserves the model at %s",
    (baseUrl, endpoint) => {
      const connection = voiceIntentConnection(config(baseUrl));
      expect(connection?.endpoint).toBe(endpoint);
      expect(connection?.model).toBe("pool/selected-model");
      if (baseUrl.includes("127.0.0.1") || baseUrl.includes("[::1]"))
        expect(connection?.fetchFn).toBe(loopbackFetch);
    },
  );

  it.each([
    "https://api.openai.com/v1",
    "https://example.com/localhost/polystrata/v1",
    "https://polystrata.ai.example.com/v1",
    "https://unrelated-polystrata.example/v1",
    "http://localhost:8000/v1?debug=1",
    "http://localhost:8000/v1#fragment",
    "http://user@localhost/v1",
    "file:///v1",
  ])("does not probe %s", (baseUrl) => {
    expect(voiceIntentConnection(config(baseUrl))).toBeUndefined();
  });

  it("keeps chat classification on the selected local chat transport", () => {
    const local = config("http://localhost:8000/v1");
    expect(activeFollowUpRouter(local)).toBeTypeOf("function");
    expect(
      activeFollowUpRouter(config("https://infer.polystrata.ai/v1")),
    ).toBeUndefined();
    expect(
      activeFollowUpRouter(config("https://example.com/v1")),
    ).toBeUndefined();
    expect(
      activeFollowUpRouter({ ...local, wireProtocol: "openai-responses" }),
    ).toBeUndefined();
    expect(
      activeFollowUpRouter({ ...local, transport: "adapter" }),
    ).toBeUndefined();
  });

  it("skips adapter and unrelated provider transports", () => {
    const base = config("http://localhost:8000/v1");
    expect(
      voiceIntentConnection({ ...base, transport: "adapter" }),
    ).toBeUndefined();
    expect(
      voiceIntentConnection({ ...base, wireProtocol: "anthropic" }),
    ).toBeUndefined();
    expect(
      voiceIntentConnection({ ...base, provider: "gemini" }),
    ).toBeUndefined();
  });

  it("rechecks the selected LAN model and calibration on every response", async () => {
    const local = config("http://192.168.1.2:8123/v1");
    let model = local.model;
    let calibrated = false;
    const fetchFn: typeof fetch = async () =>
      Response.json({
        model,
        calibration: {
          key: calibrated ? "profile" : "uncalibrated",
          calibrated,
        },
        answers: {
          intent: { choice: "ASK", calibrated, confidence: 0.9, margin: 0.85 },
        },
        usage: { completion_tokens: 0 },
        timings: { prompt_ms: 34.5 },
      });
    const signal = new AbortController().signal;
    const connection = voiceIntentConnection({ ...local, fetchFn }, {})!;
    const classify = await detectJev(connection, signal);
    expect(classify.probeCalibrated).toBe(false);
    const input = {
      goal: "",
      status: "idle",
      amendments: [],
      current_action: "",
      last_result: "",
      last_user: "",
      last_assistant: "",
      utterance: "Any progress?",
    } as const;
    calibrated = true;
    await expect(classify(input, signal)).resolves.toMatchObject({
      calibrated: true,
      promptMs: 34.5,
    });
    calibrated = false;
    await expect(classify(input, signal)).resolves.toMatchObject({
      calibrated: false,
    });
    model = "other";
    await expect(classify(input, signal)).rejects.toThrow(
      "invalid_voice_decision",
    );
    model = local.model;
    const hosted = voiceIntentConnection(
      { ...config("https://infer.polystrata.ai/v1"), fetchFn },
      {},
    )!;
    await expect(detectJev(hosted, signal)).rejects.toThrow(
      "invalid_voice_decision",
    );
  });

  it("uses uncached single-request scoring if only the KV option is missing", async () => {
    const fetchFn = vi.fn<typeof fetch>(async (_url, init) => {
      if (typeof init?.body !== "string")
        throw Error("expected a JSON request");
      const body = JSON.parse(init.body);
      if (body.options.kv_cache) return new Response(null, { status: 400 });
      return Response.json({
        answers: {
          intent: {
            choice: body.state.utterance ? "NEW_AFTER" : "IGNORE",
            calibrated: true,
            confidence: 0.95,
            margin: 0.94,
          },
        },
        usage: { completion_tokens: 0 },
      });
    });
    const connection = voiceIntentConnection({
      ...config("http://localhost:8000/v1"),
      fetchFn,
    })!;
    const signal = new AbortController().signal;
    const classifier = await detectJev(connection, signal);
    expect(classifier.prepare).toBeUndefined();
    expect(classifier.transition).toBeUndefined();
    expect(fetchFn).toHaveBeenCalledTimes(2);
    await expect(
      classifier(
        {
          goal: "打开浏览器",
          status: "running",
          amendments: [],
          current_action: "",
          last_result: "",
          last_user: "",
          last_assistant: "",
          utterance: "再查一下新闻",
        },
        signal,
      ),
    ).resolves.toMatchObject({ choice: "NEW", transition: "AFTER" });
    expect(fetchFn).toHaveBeenCalledTimes(3);
  });

  it("collapses multi-line markdown explanations cleanly while still rejecting command or markup injection", async () => {
    const input = {
      goal: "开始玩游戏",
      status: "stopped",
      amendments: [],
      current_action: "Click canvas to focus",
      last_result: "stale_context",
      last_user: "",
      last_assistant: "",
      utterance: "你为什么不开始玩游戏？",
    } as const;
    const local = config("http://localhost:8000/v1");
    const signal = new AbortController().signal;

    const multilineFetch = vi.fn<typeof fetch>(async () =>
      Response.json({
        choices: [
          {
            message: {
              content:
                "**原因：** 上一步上下文过期。\n\n**下一步：** 我会重新点画布聚焦再开始。",
            },
          },
        ],
      }),
    );
    await expect(
      explainVoiceTask({ ...local, fetchFn: multilineFetch }, input, signal),
    ).resolves.toBe(
      "原因： 上一步上下文过期。 下一步： 我会重新点画布聚焦再开始。",
    );

    const commandFetch = vi.fn<typeof fetch>(async () =>
      Response.json({
        choices: [
          {
            message: {
              content: "正在处理\nclick 500 500",
            },
          },
        ],
      }),
    );
    await expect(
      explainVoiceTask({ ...local, fetchFn: commandFetch }, input, signal),
    ).resolves.toBeUndefined();

    const crCommandFetch = vi.fn<typeof fetch>(async () =>
      Response.json({
        choices: [{ message: { content: "正在处理\rclick 500 500" } }],
      }),
    );
    await expect(
      explainVoiceTask({ ...local, fetchFn: crCommandFetch }, input, signal),
    ).resolves.toBeUndefined();

    const listSetKeysFetch = vi.fn<typeof fetch>(async () =>
      Response.json({
        choices: [{ message: { content: "- set_keys right ttl=1200" } }],
      }),
    );
    await expect(
      explainVoiceTask({ ...local, fetchFn: listSetKeysFetch }, input, signal),
    ).resolves.toBeUndefined();

    const htmlFetch = vi.fn<typeof fetch>(async () =>
      Response.json({
        choices: [{ message: { content: "<b>unsafe</b>" } }],
      }),
    );
    await expect(
      explainVoiceTask({ ...local, fetchFn: htmlFetch }, input, signal),
    ).resolves.toBeUndefined();
  });

  it("allows normal English strategy explanations while still rejecting DSL command lines", async () => {
    const input = {
      goal: "Play the game",
      status: "stopped",
      amendments: [],
      current_action: "Focus canvas",
      last_result: "stale_context",
      last_user: "",
      last_assistant: "",
      utterance: "Why did you pause?",
    } as const;
    const local = config("http://localhost:8000/v1");
    const signal = new AbortController().signal;

    const safeEnglish = [
      "Window focus shifted, so I paused.",
      "Wait for the popup to close, then move right.",
      "Click the canvas first so keyboard controls work.",
      "Move slowly past the obstacle once the screen updates.",
      "Press any key when you want me to resume.",
      "Done checking the sidebar; resuming now.",
    ];
    for (const text of safeEnglish) {
      const fetchFn = vi.fn<typeof fetch>(async () =>
        Response.json({ choices: [{ message: { content: text } }] }),
      );
      await expect(
        explainVoiceTask({ ...local, fetchFn }, input, signal),
      ).resolves.toBe(text);
    }

    const dslLines = [
      "wait 500",
      'say "starting now"',
      "open_app Chrome",
      "hotkey cmd+c",
      "press space",
      "window snap left",
      "clear",
      "drag 100 100 200 200",
    ];
    for (const line of dslLines) {
      const fetchFn = vi.fn<typeof fetch>(async () =>
        Response.json({ choices: [{ message: { content: line } }] }),
      );
      await expect(
        explainVoiceTask({ ...local, fetchFn }, input, signal),
      ).resolves.toBeUndefined();
    }
  });
});
