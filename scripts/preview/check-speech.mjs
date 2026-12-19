// Isolated Linger voice sidecars only. No system microphone or speaker, no external fallback.
import { readFileSync, writeFileSync } from "node:fs";
import { createHash } from "node:crypto";
import { resolve } from "node:path";
import { pathToFileURL } from "node:url";
import { once } from "node:events";
import { setTimeout as wait } from "node:timers/promises";
import { practiceVoice } from "./speech-fixture.mjs";
const {
  BINARY_KIND_MIC_PCM16,
  FakeModelAdapter,
  SkydiveControlClient,
  SkydiveEngine,
  resamplePcm16Bytes,
  encodePcm16ToWav,
} = await import(pathToFileURL(resolve("core/index.js")));
const { stt, tts } = await practiceVoice();
const cases = [
  ["stop", "Xiaoyu", "请停止当前任务。", /停[止下]/u],
  ["point", "Junhao", "请圈出音乐节的日期。", /日期/u],
  ["answer", "Ava", "What is the date of the concert?", /concert/i],
];
const replay = process.argv.includes("--replay");
const record = process.argv.includes("--record");
if (record && replay) throw Error("Choose one audio source");
for (const [name, voice, text, match] of cases) {
  const selected = process.argv.slice(2).filter((v) => !v.startsWith("--"));
  if (selected.length && !selected.includes(name)) continue;
  const signal = AbortSignal.timeout(30000);
  const start = Date.now();
  const parts = [];
  let first;
  const path = resolve("evidence", "generated-" + name + "-24k.pcm");
  if (replay) {
    parts.push(readFileSync(path));
  } else {
    for await (const chunk of tts.synthesizeStream(text, { voice, signal })) {
      first ??= Date.now() - start;
      parts.push(chunk);
    }
  }
  const audio = Buffer.concat(parts);
  const input = encodePcm16ToWav(
    resamplePcm16Bytes(audio, 24000, 16000),
    16000,
  );
  const elapsed = Date.now() - start;
  const result = await stt.transcribe(input, { signal });
  const ok = match.test(result.text);
  if (ok && record) writeFileSync(path, audio, { flag: "wx", mode: 0o600 });
  console.log(
    JSON.stringify({
      name,
      replay,
      sample: createHash("sha256").update(audio).digest("hex").slice(0, 12),
      ok,
      first,
      elapsed,
      frames: parts.length,
      audioMs: Math.round(audio.byteLength / 48),
      recognition: result.durationMs,
      transcript: result.text.slice(0, 90),
    }),
  );
  if (!ok) process.exitCode = 1;
  if (name === "stop" && ok) await checkInterruption(audio);
}

// The only synthetic part is a two-step plan. Audio goes through the real
// socket, STT service and cancellation path, with a delayed first receipt.
async function checkInterruption(audio) {
  let classifyCalls = 0,
    dispatched = 0,
    cancelled = false;
  const engine = new SkydiveEngine({
    settings: {
      mode: "drive",
      provider: "fake",
      voiceMode: "local-live",
      instantCommandsEnabled: false,
      spokenRepliesEnabled: false,
    },
    sttAdapter: stt,
    modelAdapter: new FakeModelAdapter({
      scriptedLines: (input) =>
        input.userText === "Next"
          ? ['done "Ready"']
          : ["move 80 80", "move 150 150", "done"],
    }),
    voiceRouterModel: {
      async classify() {
        classifyCalls++;
        return '{"intent":"ignore"}';
      },
    },
    awaitCommandResults: true,
    commandResultTimeoutMs: 5000,
  });
  const client = new SkydiveControlClient({
    authToken: engine.authToken,
    socketPath: await engine.start(),
    capabilities: [
      "turn_cancel",
      "mic_control",
      "hold_epoch",
      "speech_hold_v2",
    ],
  });
  engine.on("voiceTranscript", (text) => {
    console.log(
      JSON.stringify({
        name: "socketRecognition",
        busy: engine.planner.isRunning,
        transcript: text.slice(0, 90),
      }),
    );
  });
  let first;
  const holds = [];
  client.on("message", ({ type, data }) => {
    if (type === "computer.hold") {
      holds.push({
        seq: data.speech_seq,
        held: data.held,
        epoch: data.hold_epoch,
      });
    }
    if (type === "turn.cancel") cancelled = true;
    if (type !== "computer.commands") return;
    const reply = () =>
      client.sendJson("computer.command.results", {
        cmd_id: data.cmd_id,
        ok: true,
      });
    if (++dispatched === 1) first = reply;
    else reply();
  });
  async function expect(predicate, label) {
    for (let i = 0; i < 500; i++) {
      if (predicate()) return;
      await wait(10);
    }
    throw Error(
      "Failed to observe " + label + " holds=" + JSON.stringify(holds),
    );
  }
  try {
    const ready = once(engine, "companionAuthenticated");
    await client.connect(true);
    await ready;
    const turn = engine.runTurn("Move twice", {
      requiresVision: false,
      maxTurns: 1,
    });
    await expect(() => first, "first command");
    let decision;
    engine.once("voiceRouteDecision", ({ intent }) => {
      decision = intent;
    });
    const opts = { sample_rate: 24000, commit: true };
    client.sendJson("input.audio.start", { ...opts, until_release: true });
    const onset = Date.now();
    client.sendJson("voice.speech_onset", { seq: 1 });
    await expect(
      () => engine.planner.isHeld && holds.some((h) => h.seq === 1 && h.held),
      "speech hold acknowledgement",
    );
    const holdMs = Date.now() - onset;
    first();
    for (let i = 0; i < audio.length; i += 1920) {
      client.sendBinary(
        BINARY_KIND_MIC_PCM16,
        Date.now() / 1000,
        1 + i / 1920,
        audio.subarray(i, i + 1920),
      );
    }
    const end = Date.now();
    client.sendJson("input.audio.end", opts);
    await expect(() => decision, "voice intent");
    const intentMs = Date.now() - end;
    const result = await turn;
    await expect(() => cancelled, "cancel");
    await expect(
      () =>
        holds.some(
          (h) => h.seq === 1 && h.held === false && h.epoch >= holds[0].epoch,
        ),
      "speech release acknowledgement",
    );
    await wait(150);
    const next = await engine.runTurn("Next", {
      requiresVision: false,
      maxTurns: 1,
    });
    const ok =
      !result.ok &&
      next.ok &&
      !engine.planner.isHeld &&
      holds.length === 2 &&
      dispatched === 1 &&
      decision === "stop" &&
      classifyCalls === 0;
    console.log(
      JSON.stringify({
        name: "interrupt",
        ok,
        holdMs,
        intentMs,
        dispatched,
        cancelled,
        holds,
        resumed: next.ok,
        decision,
        classifyCalls,
      }),
    );
    if (!ok) process.exitCode = 1;
  } finally {
    await client.close();
    await engine.stop("shutdown");
  }
}
