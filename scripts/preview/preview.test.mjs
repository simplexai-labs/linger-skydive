import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import {
  chmodSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  rmSync,
  statSync,
  symlinkSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { SessionMemory } from "../../packages/core/dist/index.js";
import {
  previewStoragePath,
  previewTurnMetrics,
  microphoneSample,
} from "./preview.mjs";
test("microphone trials admit only complete acoustic fixtures, unchanged", () => {
  const pairs = [
    ["打开计算器，计算九十八乘以九十八。", "compound"],
    ["打开 Calculator 计算 98 乘以 98", "mixed"],
    ["open calculator", "english"],
    ["计算98×98", "operation"],
    ["98乘以98等于多少？", "question"],
    ["打开计算器，不，别打开", "retract"],
    ["打开计算器别打开", "retract"],
    ["打开计算器。不，别打开。", "retract"],
    ["打开计算器，不要打开计算器", "retract"],
    ["停止", "stop"],
  ];
  for (const [text, sample] of pairs)
    assert.equal(microphoneSample(text), sample);
  for (const text of [
    "计算9.8×98",
    "hi open calculator",
    "打开计算器并启动终端",
    "打开计算器不要",
    "打开计算器别打开邮件",
    "打开计算器别打开计算器打开邮件",
    "计算 98 * 98\n",
    "打开计算器，计算 98",
    null,
  ])
    assert.equal(microphoneSample(text), undefined);
});

test("turn logs distinguish zero and false from unavailable metrics without copying text", () => {
  const encode = (fields) =>
    JSON.parse(JSON.stringify(previewTurnMetrics(fields)));
  const metrics = {
    input_tokens: 128,
    cached_input_tokens: 0,
    cache_hit_ratio: 0,
    compaction_window_index: 2,
    long_memory_bytes: 0,
    side_effect_epoch: 3,
  };
  const step = {
    screen_unchanged_after_action: true,
    unchanged_steps: 0,
    alternative_required: false,
  };
  const event = encode({
    ...metrics,
    prompt: "private",
    compactions: [{ step: 3, window: 2, summary: "private" }],
    steps: [{ ...step, text: "private" }],
  });
  assert.deepEqual(event, {
    ...metrics,
    compactions: [{ step: 3, window: 2 }],
    timings: [step],
  });
  assert.deepEqual(encode({ steps: [{}] }), { timings: [{}] });
  assert.deepEqual(encode({ input_tokens: 0, compactions: [] }), {
    input_tokens: 0,
    compactions: [],
  });
  const milestoneEvent = encode({
    clock_domain: "engine_monotonic_ms",
    raw_first_delta_ms: 0,
    first_receipt_ms: 12,
    ui_effect_confirmed_ms: 48,
    frame_age_at_dispatch_ms: 0,
    frame_age_clock_domain: "companion_monotonic_ms",
    launch_timeout_classification: "screenshot_timeout",
    refresh_frame_only: true,
    connection_cold: false,
    prompt: "secret-prompt",
    screenshot: "secret-bytes",
    commands: [
      {
        clock_domain: "companion_monotonic_ms",
        started_monotonic_ms: 100,
        completed_monotonic_ms: 108,
        queue_ms: 0,
        execution_ms: 8,
        line: "type secret",
      },
    ],
    steps: [
      {
        clock_domain: "engine_monotonic_ms",
        companion_clock_domain: "companion_monotonic_ms",
        companion_started_mono_ms: 100,
        companion_completed_mono_ms: 108,
        frame_age_at_dispatch_ms: 0,
        frame_age_clock_domain: "companion_monotonic_ms",
        launch_timeout_classification: "invalid_untrusted_text",
        refresh_frame_only: true,
        connection_cold: false,
      },
    ],
  });
  assert.equal(milestoneEvent.prompt, undefined);
  assert.equal(milestoneEvent.screenshot, undefined);
  assert.equal(milestoneEvent.rawFirstDelta, 0);
  assert.equal(milestoneEvent.frameAgeAtDispatch, 0);
  assert.equal(milestoneEvent.clock_domain, "engine_monotonic_ms");
  assert.equal(
    milestoneEvent.launch_timeout_classification,
    "screenshot_timeout",
  );
  assert.equal(milestoneEvent.refresh_frame_only, true);
  assert.equal(milestoneEvent.connection_cold, false);
  assert.deepEqual(milestoneEvent.command_timings, [
    {
      clock_domain: "companion_monotonic_ms",
      started_monotonic_ms: 100,
      completed_monotonic_ms: 108,
      queue_ms: 0,
      execution_ms: 8,
    },
  ]);
  assert.equal(
    milestoneEvent.timings[0].launch_timeout_classification,
    undefined,
  );
});

function temporaryProfile(t) {
  const profile = mkdtempSync(join(tmpdir(), "skydive-preview-storage-"));
  t.after(() => rmSync(profile, { recursive: true, force: true }));
  return profile;
}

function record(storagePath, title) {
  const memory = new SessionMemory({ storagePath });
  try {
    const turn = memory.beginTurn(title);
    memory.beforeDispatch("pending", "click");
    memory.endTurn(turn, "incomplete");
  } finally {
    memory.close();
  }
}

test("moves the whole legacy profile and reopens its pending receipt in a fresh process", (t) => {
  const profile = temporaryProfile(t);
  const legacy = join(profile, "memory", "local");
  record(legacy, "legacy task");
  const target = previewStoragePath(profile, false);
  assert.equal(target, join(profile, "skydive-account"));
  assert.equal(existsSync(legacy), false);
  assert.equal(statSync(target).mode & 0o077, 0);
  const child = spawnSync(
    process.execPath,
    [
      "--input-type=module",
      "-e",
      `import { SessionMemory } from "../../packages/core/dist/index.js";
       import { previewStoragePath } from "./preview.mjs";
       const storagePath = previewStoragePath(process.argv[1], false);
       const memory = new SessionMemory({ storagePath });
       const restored = memory.history()[0]?.userText === "legacy task" &&
         memory.pendingActions().length === 1;
       memory.close();
       if (!restored) process.exitCode = 1;`,
      profile,
    ],
    { cwd: import.meta.dirname, env: {}, stdio: "ignore", timeout: 8_000 },
  );
  assert.equal(child.status, 0);
});

test("keeps both histories intact on a collision and never follows a legacy link", (t) => {
  const profile = temporaryProfile(t);
  const legacy = join(profile, "memory", "local");
  const current = join(profile, "skydive-account");
  record(legacy, "older task");
  record(current, "newer task");
  assert.throws(() => previewStoragePath(profile, false), /Conflicting/);
  for (const [storagePath, title] of [
    [legacy, "older task"],
    [current, "newer task"],
  ]) {
    const memory = new SessionMemory({ storagePath });
    try {
      assert.equal(memory.history()[0].userText, title);
      assert.equal(memory.pendingActions().length, 1);
    } finally {
      memory.close();
    }
  }
  const linked = temporaryProfile(t);
  symlinkSync(join(profile, "memory"), join(linked, "memory"));
  assert.throws(() => previewStoragePath(linked, false), /Unsafe/);
  assert.equal(existsSync(legacy), true);
});

test("isolates lab and verification runs from interactive overrides and supports memory only", (t) => {
  const profile = temporaryProfile(t);
  const interactive = join(profile, "interactive");
  const external = join(profile, "external");
  assert.equal(previewStoragePath(interactive, false, external), external);
  for (const override of ["", ":memory:"]) {
    const storagePath = previewStoragePath(interactive, false, override);
    const memory = new SessionMemory({ storagePath });
    assert.equal(memory.path, ":memory:");
    memory.close();
  }
  assert.deepEqual(readdirSync(profile), []);
  record(external, "outside");
  for (const name of ["verification", "lab/runs/a", "lab/runs/b"]) {
    const base = join(profile, name);
    mkdirSync(base, { recursive: true, mode: 0o700 });
    const storagePath = previewStoragePath(base, true, external);
    assert.equal(storagePath, join(base, "skydive-account"));
    const memory = new SessionMemory({ storagePath });
    try {
      assert.deepEqual(memory.history(), []);
      assert.deepEqual(memory.pendingActions(), []);
    } finally {
      memory.close();
    }
    record(storagePath, name);
  }
});

test("rejects redirected or shared preview storage without following links", (t) => {
  const root = temporaryProfile(t);
  const other = temporaryProfile(t);
  const link = join(root, "link");
  symlinkSync(other, link);
  assert.throws(() => previewStoragePath(link, true), /Unsafe/);
  assert.throws(() => previewStoragePath(root, false, link + "/"), /Unsafe/);
  chmodSync(other, 0o755);
  assert.throws(() => previewStoragePath(root, false, other), /Unsafe/);
  assert.equal(
    previewStoragePath(root, true, other),
    join(root, "skydive-account"),
  );
  assert.deepEqual(readdirSync(other), []);
  assert.equal(statSync(other).mode & 0o777, 0o755);
});
