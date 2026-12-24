// Replay cumulative ASR at the original cadence against two built core trees.
// Arguments: output.jsonl mode (pilot, partial, final, adapter) [repetitions]
// A and B default to ./A and ./B, each a copy of packages/core/dist.
import { readFileSync, appendFileSync, existsSync } from "node:fs";
import { pathToFileURL } from "node:url";
import { resolve } from "node:path";
import { setTimeout as delay } from "node:timers/promises";

const [out, mode = "partial", reps = "3"] = process.argv.slice(2);
if (!out || existsSync(out)) throw new Error("Provide a new output path");
const cases = JSON.parse(
  readFileSync(new URL("./live-voice-cases.json", import.meta.url)),
);
const cfg = {
  provider: "openai-compatible",
  model: process.env.SKYDIVE_MODEL,
  apiKey: process.env.STRATA_API_KEY,
  baseUrl: process.env.SKYDIVE_BENCH_URL ?? "http://127.0.0.1:18427/v1",
};
if (!cfg.model) throw new Error("SKYDIVE_MODEL is required");
const versions = {};
for (const id of ["A", "B"]) {
  const root = process.env["SKYDIVE_" + id] ?? id;
  versions[id] = await import(pathToFileURL(resolve(root, "index.js")));
}
const subset = {
  pilot: [
    "interrupt-calendar",
    "clause-calendar",
    "replace-notes",
    "indirect-calc",
    "negated",
    "router",
    "opposite-order",
    "rewrite-fast",
    "replace-final",
  ],
  adapter: [
    "router",
    "indirect-calc",
    "indirect-notes",
    "indirect-calendar",
    "negated",
    "quoted-indirect",
    "indirect-retract",
    "clause-calendar",
    "interrupt-calendar",
  ],
  final: [
    "interrupt-calendar",
    "interrupt-notes",
    "interrupt-split",
    "new-finder",
    "replace-final",
    "bare-short",
    "replace-notes",
    "opposite-order",
    "clause-calendar",
    "router",
    "negated",
    "dictate",
    "conditional",
    "question",
  ],
};
const now = () => performance.now();
async function run(id, test, rep) {
  const [name, kind, target, anchor, events] = test;
  const {
    LiveSkydiveHost,
    LiveModelClient,
    createInMemoryCompanionTransportPair,
  } = versions[id];
  const pair = createInMemoryCompanionTransportPair();
  const active = kind === "active";
  const trace = [];
  let t0 = now();
  const log = (type, data = {}) =>
    trace.push({ ms: +(now() - t0).toFixed(3), type, ...data });
  const client = new LiveModelClient({
    ...cfg,
    fetchFn: async (url, init) => {
      const start = now();
      const response = await fetch(url, init);
      log("http", { status: response.status, duration: now() - start });
      return response;
    },
  });
  let old = active;
  let wake;
  const ready = new Promise((res) => {
    wake = res;
  });
  const liveModel = {
    async *streamFast(messages, signal) {
      if (old) {
        old = false;
        signal.addEventListener("abort", () => log("oldAbort"), { once: true });
        wake();
        // A controlled pre-existing turn tries an obsolete keystroke
        // after the first interruption cue, on both sides.
        await delay(events[0][0] + 110, undefined, { signal });
        yield 'press "escape"\n';
        await delay(6500, undefined, { signal });
        return;
      }
      log("fast");
      let count = 0;
      try {
        for await (const chunk of client.streamFast(messages, signal)) {
          if (!count++) log("firstToken");
          yield chunk;
        }
      } catch (e) {
        if (!signal.aborted) log("error", { error: e.name });
        throw e;
      }
    },
    completeSlow: (m, s) => client.completeSlow(m, s),
    async prefill() {},
    async detectMaxModelLen() {
      return 8192;
    },
  };
  const voiceDecision = {
    ...cfg,
    fetchFn: async (url, init) => {
      const pre = JSON.parse(init.body).options.kv_cache.prepare;
      const start = now();
      log(pre ? "warm" : "score");
      try {
        const res = await fetch(url, init);
        const json = await res.json();
        log(pre ? "warmResult" : "scoreResult", {
          status: res.status,
          choice: json.answers?.voice?.choice,
          confidence: json.answers?.voice?.confidence,
          usage: json.usage,
          duration: now() - start,
        });
        return Response.json(json, { status: res.status });
      } catch (e) {
        log("scoreEnd", { pre, reason: e.name, duration: now() - start });
        throw e;
      }
    },
  };
  const host = new LiveSkydiveHost({
    transport: pair.hostTransport,
    targetOs: "macos",
    settings: {
      mode: "drive",
      speculativeVoicePrefetch: true,
      voiceMode: "local-live",
      provider: mode === "adapter" && !active ? "codex-cli" : cfg.provider,
      baseUrl: mode === "adapter" && !active ? "" : cfg.baseUrl,
      modelName: cfg.model,
    },
    ...(mode === "adapter" && !active
      ? {
          modelAdapter: {
            id: "subscription-replay",
            provider: "codex-cli",
            model: cfg.model,
            supportsVision: false,
            async *planStream(input, signal) {
              if (
                input.purpose !== "voice_intent" ||
                input.mode !== "dry-run" ||
                input.frameJpeg
              )
                throw new Error("Expected a text-only voice adapter call");
              log("adapter");
              yield* liveModel.streamFast(
                [
                  { role: "system", content: input.systemPrompt },
                  { role: "user", content: input.userText },
                ],
                signal,
              );
            },
          },
        }
      : { modelConfigResolver: () => cfg, liveModel }),
    isPlannerEndpointRemote: () => mode === "adapter",
    voiceDecision,
    voiceConfigResolver: () => ({
      voiceMode: "local-live",
      handsFree: true,
      fallbackTrack: "native",
    }),
    liveExecutor: {
      beginTask() {},
      async endTask() {},
      async releaseAll() {},
      async execute(cmd, frame, signal) {
        if (!signal.aborted) log("cmd", { verb: cmd.verb, args: cmd.args });
        const at = Date.now();
        return {
          command: cmd,
          ok: !signal.aborted,
          startedAt: at,
          finishedAt: at,
        };
      },
    },
  });
  const companion = pair.createCompanionClient();
  await host.start();
  // Exclude session startup and static-prefix prefill, retain their duration in the trace.
  if (trace.some((e) => e.type === "warm")) {
    const until = now() + 8300;
    while (
      !trace.some((e) => e.type === "warmResult" || e.type === "scoreEnd") &&
      now() < until
    )
      await delay(10);
  }
  companion.connect();
  companion.sendEnvelope("auth", {
    token: host.authToken,
    protocol_version: 1,
    protocol_minor: 1,
    app_version: "bench",
    pid: 1234,
    capabilities: [
      "protocol.v1.1",
      "lease.actuator_epoch",
      "mic_control",
      "turn_cancel",
    ],
  });
  companion.sendEnvelope("permissions.status", {
    screen_recording: "granted",
    accessibility: "granted",
    microphone: "granted",
    relaunch_required: false,
  });
  await delay(15);
  const router = host.triggerRouter;
  const receive = router.onPartialTranscript.bind(router);
  router.onPartialTranscript = async (...args) => {
    const result = await receive(...args);
    log("route", { action: result.action });
    return result;
  };
  let prior;
  if (active) {
    prior = host.loop
      .submitTask("Previous turn")
      .then((x) => log("prior", { status: x.status, reason: x.reason }));
    await Promise.race([ready, delay(1000)]);
    if (old) throw new Error("prior turn did not start");
  }
  t0 = now();
  companion.sendEnvelope("voice.speech_onset", { seq: 1, monotonic_ms: 0 });
  for (const [at, text] of events.slice(0, -1)) {
    await delay(Math.max(0, at - (now() - t0)));
    log("partial", { at, text });
    companion.sendEnvelope("voice.partial_transcript", {
      seq: 1,
      monotonic_ms: at,
      partial_text: text,
    });
  }
  const [at, text] = events.at(-1);
  await delay(Math.max(0, at - (now() - t0)));
  log("final", { at, text });
  if (mode === "final" || (mode === "pilot" && (active || kind === "late"))) {
    host.loop.softPause(false);
    const done = router
      .onFinalTranscript(text)
      .then((x) => log("completed", { status: x?.status, reason: x?.reason }));
    const deadline = now() + 5000;
    while (
      now() < deadline &&
      !trace.some(
        (e) =>
          e.type === "completed" ||
          (e.type === "cmd" && e.ms >= at && e.verb !== "done"),
      )
    )
      await delay(10);
    await delay(80);
    log("cutoff");
    await host.loop.stop("benchmark_end");
    await done;
  } else log("cutoff");
  await host.stop();
  await prior;
  return { id, mode, rep, name, kind, target, anchor, trace };
}
for (let rep = 0; rep < Number(reps); rep++) {
  let n = 0;
  for (const test of cases) {
    if (subset[mode] && !subset[mode].includes(test[0])) continue;
    const ids =
      mode === "adapter" ? ["B"] : (rep + n++) % 2 ? ["B", "A"] : ["A", "B"];
    for (const id of ids) {
      const row = await run(id, test, rep);
      appendFileSync(out, JSON.stringify(row) + "\n");
      console.log(
        rep,
        id,
        row.name,
        JSON.stringify(
          row.trace.filter((e) =>
            [
              "cmd",
              "oldAbort",
              "scoreResult",
              "prior",
              "error",
              "fast",
              "scoreEnd",
            ].includes(e.type),
          ),
        ),
      );
    }
  }
}
