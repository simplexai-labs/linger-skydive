// Real, read-only adapter acceptance. Record protocol methods, never execute its output.
import { readFileSync } from "node:fs";
import { pathToFileURL } from "node:url";
import { resolve } from "node:path";
const {
  CanvasReplacement,
  CodexCliModelAdapter,
  closeAllCodexAppServers,
  getSharedCodexAppServer,
} = await import(pathToFileURL(resolve("core/index.js")));
const binaryPath =
  process.env.LINGER_CODEX_PATH ||
  "/Applications/ChatGPT.app/Contents/Resources/codex-cli/bin/codex";
const model = process.argv[2] || "gpt-6.3-astra";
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
const next = { ...frame, seq: 2, replaced_surface_seq: 1 };
const gen = new AbortController(),
  task = new AbortController(),
  target = new CanvasReplacement(next, [0, 0, 800, 400], "fixture");
const timeout = setTimeout(() => task.abort(), 65000);
const methods = [];
const images = [1, 2].map((id) => readFileSync("target-" + id + ".jpg"));
const input = {
  turnId: "WHI-1818",
  mode: "drive",
  userText:
    "Click the blue Select button on the newest screen. Output only one click command with pixel coordinates.",
  coordinateSpace: "pixels",
  requiresVision: true,
  frameJpeg: images[0],
  frameMeta: frame,
  turnNumber: 1,
  maxTurns: 3,
  visualFollow: true,
};
let replace = false;
const record = { model, methods };
try {
  const client = await getSharedCodexAppServer(binaryPath);
  const original = client.request.bind(client);
  client.request = async function (method, ...args) {
    methods.push(method);
    const response = await original(method, ...args);
    if (replace && method === "turn/start") {
      replace = false;
      setTimeout(() => gen.abort(target), 40);
    }
    return response;
  };
  const adapter = new CodexCliModelAdapter({
    model,
    binaryPath,
    appServerClient: client,
    timeoutMs: 25000,
  });
  const run = async (options, signal) => {
    let first,
      count = 0,
      out = "";
    const start = Date.now();
    for await (const chunk of adapter.planStream(options, signal)) {
      first ??= Date.now() - start;
      out += chunk;
      count++;
    }
    const p = /click\s+(\d+)\s+(\d+)/.exec(out);
    return {
      first,
      ms: Date.now() - start,
      chunks: count,
      point: p ? [+p[1], +p[2]] : undefined,
    };
  };
  record.original = await run(input, task.signal);
  adapter.release(task.signal);
  if (record.original.point) {
    const signal = AbortSignal.timeout(35000);
    replace = true;
    record.unanswered = await run(
      { ...input, generationSignal: gen.signal },
      signal,
    );
    record.replacement = await run(
      {
        ...input,
        turnNumber: 2,
        frameJpeg: images[1],
        frameMeta: next,
        canvasReplacement: target,
      },
      signal,
    );
    adapter.release(signal);
  }
  const inBox = (point, x) =>
    point && Math.abs(point[0] - x) < 82 && Math.abs(point[1] - 200) < 38;
  record.ok = !!(
    inBox(record.original.point, 160) &&
    inBox(record.replacement?.point, 640) &&
    methods.includes("turn/steer") &&
    !record.unanswered.chunks
  );
} catch (error) {
  record.ok = false;
  record.error = String(error.message)
    .replace(/(?:[a-zA-Z0-9_-]{28,}|\S+@\S+|https?:\/\/\S+)/g, "[redacted]")
    .slice(0, 300);
} finally {
  clearTimeout(timeout);
  closeAllCodexAppServers();
  console.log(JSON.stringify(record));
  process.exitCode = record.ok ? 0 : 1;
}
