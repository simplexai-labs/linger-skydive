// This exercises real model classification of supplied text. It never starts a microphone.
import { readFileSync } from "node:fs";
import { pathToFileURL } from "node:url";
import { resolve } from "node:path";
const {
  CodexCliModelAdapter,
  closeAllCodexAppServers,
  getSharedCodexAppServer,
  VoiceIntentRouter,
  createVoiceRouterFromModelAdapter,
} = await import(pathToFileURL(resolve("core/index.js")));
const binaryPath =
  process.env.LINGER_CODEX_PATH ||
  "/Applications/ChatGPT.app/Contents/Resources/codex-cli/bin/codex";
const model = "gpt-6.3-astra";
const record = { model, turns: [], cases: [] };
const frame = {
  seq: 1,
  frame_gen: 1,
  display_id: 1,
  width: 800,
  height: 400,
  scale: 1,
  displays: [],
  cursor: { x: 400, y: 100 },
  active_display_rect: [0, 0, 800, 400],
};
let started;
const firstStart = new Promise((resolve) => {
  started = resolve;
});
try {
  const client = await getSharedCodexAppServer(binaryPath);
  const threads = new Map();
  const original = client.request.bind(client);
  client.request = async function (method, ...args) {
    if (method === "turn/start") {
      const key = args[0].threadId;
      if (!threads.has(key)) threads.set(key, threads.size + 1);
      record.turns.push(threads.get(key));
      started();
    }
    return original(method, ...args);
  };
  const adapter = new CodexCliModelAdapter({
    model,
    binaryPath,
    appServerClient: client,
    timeoutMs: 30000,
  });
  const classifier = createVoiceRouterFromModelAdapter(adapter);
  let classified = false;
  const router = new VoiceIntentRouter({
    model: {
      async classify(...args) {
        const result = await classifier.classify(...args);
        classified = !!result;
        return result;
      },
    },
    timeoutMs: 15000,
  });
  const signal = AbortSignal.timeout(36000);
  const vision = (async () => {
    let output = "";
    const start = Date.now();
    for await (const text of adapter.planStream(
      {
        turnId: "check-parallel",
        userText:
          "Click the only blue Select button once. Only give the pixel coordinate click command.",
        frameMeta: frame,
        frameJpeg: readFileSync("target-2.jpg"),
        mode: "drive",
        coordinateSpace: "pixels",
        turnNumber: 1,
        maxTurns: 3,
        visualFollow: true,
      },
      signal,
    )) {
      output += text;
    }
    const click = /click\s+(\d+)\s+(\d+)/.exec(output);
    record.vision = {
      ms: Date.now() - start,
      hit:
        !!click &&
        Math.abs(+click[1] - 640) < 82 &&
        Math.abs(+click[2] - 200) < 38,
    };
  })();
  await Promise.race([firstStart, vision]);
  for (const [text, expected] of [
    ["Um, uh huh.", "ignore"],
    ["Cancel this task immediately.", "stop"],
    ["Press command F", "press_key"],
  ]) {
    const start = Date.now();
    classified = false;
    const outcome = await router.classify(text, { activeTaskRunning: true });
    record.cases.push({
      expected,
      intent: outcome.intent,
      ms: Date.now() - start,
      classified,
    });
  }
  await vision;
  adapter.release(signal);
  record.ok =
    record.vision.hit &&
    threads.size === 4 &&
    record.cases.every((c) => c.intent === c.expected && c.classified);
} finally {
  closeAllCodexAppServers();
  console.log(JSON.stringify(record));
  if (!record.ok) process.exitCode = 1;
}
