// Consume the isolated AppKit test's redacted JPEG and public control table.
// A synthetic marker is sent during the privacy hold, never to an external service.
import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { once } from "node:events";
import { mkdtempSync, readFileSync, readdirSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { setTimeout as wait } from "node:timers/promises";
import { pathToFileURL } from "node:url";
import { isolatedRuntime, modelId } from "./local-runtime.mjs";

const {
  SkydiveEngine,
  SkydiveControlClient,
  FakeModelAdapter,
  createModelAdapter,
  BINARY_KIND_JPEG,
  BINARY_KIND_MIC_PCM16,
} = await import(pathToFileURL(resolve("core/index.js")));
const dir = process.env.SKYDIVE_SNAPSHOT_DIR;
if (!dir)
  throw Error("Set SKYDIVE_SNAPSHOT_DIR to the AppKit test output directory");
const image = readFileSync(join(dir, "masked-practice.jpg"));
const { width, height, elements } = JSON.parse(
  readFileSync(join(dir, "masked-controls.json"), "utf8"),
);
assert.equal(width * 160, height * 448);
assert(
  elements.every(
    (e) => !e.value && ["Practice", "Practice settings", ""].includes(e.name),
  ),
);
assert(
  elements.some((e) => e.role === "AXButton" && e.name === "Practice settings"),
);
const runtime = process.argv.includes("--local")
  ? isolatedRuntime(resolve("Linger Codex.app/Contents/Resources"))
  : undefined;
const marker = randomUUID();
const messages = [],
  logs = [],
  transcripts = [];
const storagePath = mkdtempSync(join(tmpdir(), "skydive-privacy-"));
const log = (event, fields) => logs.push({ event, fields });
const requests = [];
const clean = (value) => !JSON.stringify(value).includes(marker);
const bundle = "com.heylinger.skydive.fixture";
async function until(test) {
  const end = Date.now() + 4000;
  while (!test()) {
    if (Date.now() > end) throw Error("Observation timeout");
    await wait(15);
  }
}
function inspectStorage(path) {
  let checked = 0;
  for (const file of readdirSync(path, { withFileTypes: true })) {
    const next = join(path, file.name);
    if (file.isDirectory()) checked += inspectStorage(next);
    else if (file.isFile()) {
      const data = readFileSync(next);
      assert(
        !data.includes(marker) &&
          !data.includes(Buffer.from(marker, "utf16le")),
      );
      checked++;
    }
  }
  return checked;
}
async function run() {
  await runtime?.ensure();
  const adapter = runtime
    ? createModelAdapter({
        provider: "openai-compatible",
        model: modelId,
        baseUrl: runtime.endpoint.baseUrl,
        apiKey: runtime.endpoint.apiKey,
        supportsVision: true,
        enableThinking: false,
        maxTokens: 192,
      })
    : new FakeModelAdapter({ scriptedLines: ['done "Practice settings"'] });
  const stream = adapter.planStream.bind(adapter);
  let blocked = false;
  adapter.planStream = (input, signal) => {
    assert(!blocked && clean(input));
    assert(input.frameJpeg && image.equals(input.frameJpeg));
    assert(
      input.axElements?.elements.some((e) => e.name === "Practice settings"),
    );
    requests.push(input.frameMeta?.seq);
    return stream(input, signal);
  };
  const engine = new SkydiveEngine({
    storagePath,
    logger: { info: log, warn: log, error: log },
    modelAdapter: adapter,
    awaitCommandResults: false,
    settings: {
      provider: adapter.provider,
      modelName: adapter.model,
      mode: "guide",
      supportsVision: true,
      instantCommandsEnabled: false,
      voiceMode: "off",
    },
  });
  const client = new SkydiveControlClient({
    socketPath: await engine.start(),
    authToken: engine.authToken,
    capabilities: [
      "ax_elements",
      "safety_guardian_v1",
      "turn_cancel",
      "mic_control",
    ],
  });
  engine.on("voiceTranscript", (v) => transcripts.push(v));
  client.on("message", (m) => messages.push(m));
  function observe(seq) {
    client.sendJson("media.frame.meta", {
      seq,
      frame_gen: 1,
      display_id: 1,
      width,
      height,
      active_display_rect: [0, 0, 448, 160],
      displays: [],
      scale: width / 448,
      cursor: { x: 1, y: 1 },
      frontmost_bundle_id: bundle,
      capture_pid: process.pid,
      capture_bundle_id: bundle,
      tile_budget_tier: "standard",
      capture_monotonic_ms: seq * 100,
    });
    client.sendBinary(BINARY_KIND_JPEG, Date.now() / 1000, seq, image);
    client.sendJson("ax.elements", {
      table_id: "secure-practice-" + seq,
      frame_seq: seq,
      target_pid: process.pid,
      target_bundle_id: bundle,
      truncated: false,
      elements,
    });
  }
  let receipt;
  try {
    const auth = once(engine, "companionAuthenticated");
    await client.connect(true);
    await auth;
    observe(1);
    await until(() => engine.frameRing.latestComplete()?.seq === 1);
    await wait(60);
    const first = await engine.runTurn(
      "Read the visible button label. Reply with the exact label only.",
      { requiresVision: true },
    );
    assert(
      first.ok && requests.length > 0,
      "Expected an image request before the hold",
    );
    const saved = engine.history().length;
    const initial = requests.length;
    blocked = true;
    client.sendJson("computer.input.nack", {
      reason: "secure_input",
      interrupt_monotonic_ms: 250,
      held_released: [],
    });
    await until(() => engine.frameRing.size === 0);
    for (const source of ["voice", "text"]) {
      const done = once(engine, "turnCompleted", {
        signal: AbortSignal.timeout(4000),
      });
      client.sendJson("input.text", {
        text: marker,
        ...(source === "voice" ? { source } : {}),
      });
      const [r] = await done;
      assert.equal(r.cancelledReason, "secure_input");
    }
    client.sendBinary(
      BINARY_KIND_MIC_PCM16,
      Date.now() / 1000,
      1,
      Buffer.from(marker),
    );
    observe(2);
    await wait(80);
    assert.equal(
      (await engine.runTurn(marker)).cancelledReason,
      "secure_input",
    );
    assert.equal(requests.length, initial);
    assert.equal(engine.history().length, saved);
    assert.equal(transcripts.length, 0);
    assert.equal(engine.frameRing.size, 0);
    observe(3);
    await until(() => engine.frameRing.latestComplete()?.seq === 3);
    await wait(60);
    blocked = false;
    const next = await engine.runTurn("Read the same visible label again.", {
      requiresVision: true,
    });
    assert(next.ok && requests.length > initial, "No safe recovery");
    assert(requests.every((seq) => seq === 1 || seq === 3));
    assert(
      clean([
        logs,
        messages,
        engine.memory.history(),
        engine.history(),
        engine.memory.context(),
        engine.memory.listTasks(),
      ]),
    );
    assert(
      !messages.some(
        (m) => m.type === "computer.commands" && m.data.cmds.length,
      ),
    );
    receipt = {
      ok: true,
      model: adapter.model,
      frames: requests,
      heldCalls: 0,
      heldHistory: 0,
      transcripts: transcripts.length,
      loggedMarker: false,
      observedEvents: logs.length,
      files: inspectStorage(storagePath),
    };
  } finally {
    await client.close();
    await engine.stop();
  }
  receipt.closedFiles = inspectStorage(storagePath);
  assert(receipt.closedFiles > 0 && clean([logs, messages]));
  console.log(JSON.stringify(receipt));
}
try {
  await run();
} finally {
  runtime?.stop();
  rmSync(storagePath, { recursive: true, force: true });
}
