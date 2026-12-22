import test from "node:test";
import assert from "node:assert/strict";
import {
  modelId,
  initialVoiceMode,
  speechServiceReady,
  resilientLocalVoice,
  restoreLocalPreferences,
} from "./local-runtime.mjs";

test("prefer local voice only for an equipped new profile and keep saved choices", () => {
  assert.equal(initialVoiceMode({}, true), "local-live");
  assert.equal(initialVoiceMode({}, false), "off");
  for (const voiceMode of ["off", "local-live", "push-to-talk", "xai-live"])
    for (const installed of [true, false])
      assert.equal(initialVoiceMode({ voiceMode }, installed), voiceMode);
  assert.equal(initialVoiceMode({ voiceModeExplicit: true }, true), "off");
  assert.equal(
    initialVoiceMode({ voiceSttEnabled: true }, true),
    "push-to-talk",
  );
  assert.equal(initialVoiceMode({ voiceSttEnabled: false }, true), "off");
  assert.equal(initialVoiceMode({ voiceMode: undefined }, true), "off");
});
test("local speech requires the expected active service on each port", () => {
  assert.equal(
    speechServiceReady("speech", {
      status: "ok",
      active_model: "qwen3-asr-0.6b",
    }),
    true,
  );
  assert.equal(
    speechServiceReady("tts", {
      status: "ok",
      active_model: "moss-tts-nano-100m",
    }),
    true,
  );
  for (const d of [
    null,
    {},
    { status: "ok", active_model: "moss-tts-nano-100m" },
    { status: "loading", active_model: "qwen3-asr-0.6b" },
  ])
    assert.equal(speechServiceReady("speech", d), false);
});
function savedSettings() {
  let skydive = {
    provider: "openai-compatible",
    modelName: modelId,
    voiceMode: "local-live",
    mode: "drive",
  };
  return {
    get: () => ({ skydive }),
    update: (next) => {
      skydive = next.skydive;
    },
  };
}

test("retry and cancel never select a cloud fallback", async () => {
  const config = savedSettings();
  const prefs = config.get();
  let starts = 0;
  const runtime = {
    async ensure() {
      if (!starts++) throw Error("not ready");
    },
    async speech() {
      throw Error("unavailable");
    },
  };
  assert.equal(
    await restoreLocalPreferences(config, runtime, (kind) =>
      kind === "vision" ? "retry" : "quit",
    ),
    false,
  );
  assert.equal(starts, 2);
  assert.deepEqual(config.get(), prefs);
});

test("switching a failed service explicitly leaves the other service in place", async () => {
  for (const kind of ["vision", "voice"]) {
    const config = savedSettings();
    const runtime = {
      async ensure() {
        if (kind === "vision") throw Error("unavailable");
      },
      async speech() {
        if (kind === "voice") throw Error("unavailable");
      },
    };
    const ok = await restoreLocalPreferences(config, runtime, (reason) => {
      assert.equal(reason, kind);
      return "switch";
    });
    assert.equal(ok, true);
    const s = config.get().skydive;
    assert.equal(s.mode, "drive");
    assert.equal(s.modelName, kind === "vision" ? "gpt-6.3-astra" : modelId);
    assert.equal(s.voiceMode, kind === "voice" ? "off" : "local-live");
  }
});

test("expired endpoints rebind at the next utterance without replaying a partial stream", async () => {
  let generation = 0;
  let live = true;
  let sent = 0;
  const discover = async () => {
    if (!live) return { configError: "unavailable" };
    const id = generation;
    return {
      sttAdapter: {
        isLocalOnly: true,
        preferredSampleRate: 16000,
        async transcribe() {
          sent++;
          return id;
        },
      },
      ttsAdapter: {
        isLocalOnly: true,
        async *synthesizeStream() {
          sent++;
          yield id;
          throw Error("output interrupted");
        },
      },
    };
  };
  const cfg = await resilientLocalVoice(discover, async () => {
    live = true;
    generation++;
  });
  assert.equal(cfg.sttAdapter.preferredSampleRate, 16000);
  assert.equal(cfg.sttAdapter.isLocalOnly, true);
  live = false;
  assert.equal(await cfg.sttAdapter.transcribe(new Uint8Array()), 1);
  live = false;
  const reply = cfg.ttsAdapter.synthesizeStream("OK");
  assert.equal((await reply.next()).value, 2);
  await assert.rejects(reply.next(), /output interrupted/);
  live = false;
  await assert.rejects(
    cfg.sttAdapter.transcribe(new Uint8Array(), {
      signal: AbortSignal.abort(),
    }),
    { name: "AbortError" },
  );
  assert.equal(generation, 2);
  assert.equal(sent, 2);
});
test("unavailable local speech never changes to native or non-local recognition", async () => {
  let available;
  let attempts = 0;
  const cfg = await resilientLocalVoice(
    async () => available ?? {},
    async () => {
      attempts++;
    },
  );
  assert.equal(cfg.voiceMode, "local-live");
  assert.equal(cfg.sttAdapter.isLocalOnly, true);
  const request = () => cfg.sttAdapter.transcribe(new Uint8Array());
  await assert.rejects(request, /本地语音识别/);
  assert.equal(attempts, 1);
  available = {
    sttAdapter: {
      isLocalOnly: false,
      transcribe() {
        throw Error("unexpected remote call");
      },
    },
  };
  await assert.rejects(request, /本地语音识别/);
  available = {
    sttAdapter: {
      isLocalOnly: true,
      transcribe() {
        return "recovered";
      },
    },
  };
  assert.equal(await request(), "recovered");
  // A missing TTS service does not restart working recognition.
  assert.equal(attempts, 1);
});
