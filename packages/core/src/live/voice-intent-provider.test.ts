import { describe, expect, it, vi } from "vitest";
import { loopbackFetch } from "../transport/loopback-http.js";
import { detectJev } from "../voice/jev-intent.js";
import { resolveLiveModelConfig } from "./model-client.js";
import {
  activeFollowUpRouter,
  voiceIntentConnection,
} from "./voice-intent-provider.js";

function config(baseUrl: string) {
  return resolveLiveModelConfig({
    provider: "openai-compatible",
    baseUrl,
    model: "pool/selected-model",
  });
}

describe("voice classifier discovery", () => {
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
});
