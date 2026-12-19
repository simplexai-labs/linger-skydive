import test from "node:test";
import assert from "node:assert/strict";
import {
  modelId,
  resilientLocalVoice,
  restoreLocalPreferences,
} from "./local-runtime.mjs";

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
