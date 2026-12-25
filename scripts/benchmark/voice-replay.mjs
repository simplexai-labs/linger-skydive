// Run identical cumulative ASR snapshots against a built core. Real timers,
// real host/loop; in-memory transport, no screen, network, or OS input.
import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import { pathToFileURL } from "node:url";
import { setTimeout as delay } from "node:timers/promises";

const [root = ".", extra] = process.argv.slice(2);
const { LiveSkydiveHost, createInMemoryCompanionTransportPair } = await import(
  pathToFileURL(resolve(root, "packages/core/dist/index.js"))
);
const fixtures = JSON.parse(
  readFileSync(new URL("./live-voice-cases.json", import.meta.url)),
);
if (extra) fixtures.push(...JSON.parse(readFileSync(extra)));

async function replay([name, kind, target, anchor, events]) {
  const apps = [],
    goals = [];
  let old = kind === "active";
  let t0,
    interrupted,
    fast = 0,
    probes = 0,
    beforeFinal = true;
  const now = () => Math.round(performance.now() - t0);
  const ready = Promise.withResolvers();
  const host = new LiveSkydiveHost({
    transport: createInMemoryCompanionTransportPair().hostTransport,
    targetOs: "macos",
    settings: { mode: "drive", speculativeVoicePrefetch: true },
    liveModel: {
      async *streamFast(_messages, signal) {
        if (old) {
          old = false;
          ready.resolve();
          await new Promise((resolve) =>
            signal.addEventListener(
              "abort",
              () => {
                interrupted = now();
                resolve();
              },
              { once: true },
            ),
          );
          return;
        }
        if (beforeFinal) probes++;
        else fast++;
        yield beforeFinal ? "noop\n" : 'say "ok"\ndone "ok"\n';
      },
      async completeSlow() {
        return {
          content:
            '{"task_completed":true,"should_continue":false,"next_action_plan":""}',
          elapsedMs: 0,
        };
      },
      async prefill() {},
      async detectMaxModelLen() {
        return 8192;
      },
    },
    liveExecutor: {
      beginTask() {},
      async endTask() {},
      async releaseAll() {},
      async execute(command, _frame, signal) {
        if (command.verb === "open_app" && !signal.aborted) {
          apps.push({ app: command.args.app, ms: now(), beforeFinal });
        }
        const at = Date.now();
        return {
          command,
          ok: !signal.aborted && kind !== "failure",
          startedAt: at,
          finishedAt: at,
        };
      },
    },
  });
  try {
    if (old) {
      void host.loop.submitTask("previous task");
      await ready.promise;
      host.loop.softPause(true);
    }
    host.loop.on((e) => {
      if (e.type === "task.started" && e.kind === "task") goals.push(e.text);
    });
    const router = host.triggerRouter;
    router.onUtteranceStart();
    t0 = performance.now();
    const pending = [];
    for (const [at, text] of events.slice(0, -1)) {
      await delay(Math.max(0, at - now()));
      pending.push(router.onPartialTranscript(text));
    }
    const [end, text] = events.at(-1);
    await delay(Math.max(0, end - now()));
    beforeFinal = false;
    const interruptedEarly = interrupted !== undefined;
    host.loop.softPause(false);
    const event = await router.onFinalTranscript(text);
    await Promise.all(pending);
    const early = apps.filter((a) => a.beforeFinal);
    return {
      name,
      kind,
      target,
      apps,
      goals,
      probes,
      fast,
      status: event?.status,
      interruptedEarly,
      hit: !!target && early.some((a) => a.app === target),
      wrong: early.some((a) => a.app !== target),
      lag:
        target && early.some((a) => a.app === target)
          ? early.find((a) => a.app === target).ms - anchor
          : null,
    };
  } finally {
    await host.stop();
  }
}

const rows = [];
for (let i = 0; i < fixtures.length; i += 5) {
  rows.push(...(await Promise.all(fixtures.slice(i, i + 5).map(replay))));
}
console.log(JSON.stringify(rows, null, 2));
