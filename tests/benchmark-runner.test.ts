import * as core from "../packages/core/dist/index.js";
import { createTraceWriter } from "../benchmarks/shared/trace.mjs";
import { EventEmitter } from "node:events";
import { createRequire } from "node:module";
import http from "node:http";
import type { AddressInfo } from "node:net";
import { promisify } from "node:util";
import { execFile, spawnSync } from "node:child_process";
import {
  mkdirSync,
  mkdtempSync,
  readFileSync,
  statSync,
  readdirSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { afterEach, describe, expect, it, vi } from "vitest";
import { ChromiumAx } from "../benchmarks/shared/chromium-ax.mjs";
import {
  expandSuites,
  formatSummaryMarkdown,
  parseBenchArgs,
  resolveExternalDatasets,
} from "../benchmarks/run-all.mjs";
import {
  assertDesktopSystemPrompt,
  desktopPromptProfile,
  matchesPromptProfile,
  clampRoiRect,
  loadGroundingManifest,
  loadPlaywright,
  normalizeBaseUrl,
  officialGroundingScore,
  pairedMcNemarExact,
  pickSocketTempBase,
  resolveManifestImagePath,
  resolvePlaywrightEntryPath,
  resolveVlmEndpoint,
  sanitizeUrlForReport,
  validateArenaLang,
  validateSafeTag,
  validateTargetOs,
  wilsonCi95,
} from "../benchmarks/shared/runtime-config.mjs";

const repoRoot = path.resolve(
  path.dirname(fileURLToPath(import.meta.url)),
  "..",
);

const tempDirs: string[] = [];

function makeTempDir(prefix: string): string {
  const dir = mkdtempSync(path.join(os.tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

afterEach(() => {
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop();
    if (dir) {
      rmSync(dir, { recursive: true, force: true });
    }
  }
});

describe("unified machine-agnostic benchmark harness (WHI-2002)", () => {
  it("rejects legacy profiles, custom instructions and different OS/coordinate policies", () => {
    const profile = desktopPromptProfile(core, "macos", {
      model: "test",
      coordinateSpace: "pixels",
    });
    const host = {
      loop: {
        ledger: {
          systemPrompt: core.buildLiveSystemPrompt({
            os: "macos",
            coordinateSpace: "pixels",
          }),
        },
      },
    };
    assertDesktopSystemPrompt(host, profile);
    host.loop.ledger.systemPrompt += "\nExtra benchmark direction";
    expect(() => assertDesktopSystemPrompt(host, profile)).toThrow(
      /system prompt/,
    );
    expect(matchesPromptProfile({ model: "test" }, profile)).toBe(false);
    for (const delta of [
      { targetOs: "windows" },
      { fastMaxTokens: 1 },
      { postActionSettleMs: 0 },
      { postActionFreshTimeoutMs: 1 },
      { promptPolicy: "diagnostic-oracle-v1" },
      { coordinateSpace: "norm1000" },
      { systemPromptSha256: "other" },
    ]) {
      expect(matchesPromptProfile({ ...profile, ...delta }, profile)).toBe(
        false,
      );
    }
    expect(matchesPromptProfile({ ...profile, model: "test" }, profile)).toBe(
      true,
    );
  });
  it("resolves VLM endpoints (CLI > BYOK > env), rejects embedded URL credentials, and strips query/hash secrets", () => {
    const dir = makeTempDir("bench-byok-");
    const byokPath = path.join(dir, "byok.json");
    writeFileSync(
      byokPath,
      JSON.stringify({
        base_url: "http://127.0.0.1:18000/",
        path: "/openai",
        model: "byok-fallback-model",
        coordinate_space: "pixels",
        api_key: "sk-byok-secret",
      }),
    );

    const fromByok = resolveVlmEndpoint({ byokPath }, {});
    expect(fromByok.baseUrl).toBe("http://127.0.0.1:18000/openai");
    expect(fromByok.safeEndpoint).toBe("http://127.0.0.1:18000/openai");
    expect(fromByok.model).toBe("byok-fallback-model");
    expect(fromByok.apiKey).toBe("sk-byok-secret");
    expect(fromByok.coordinateSpace).toBe("pixels");
    expect(fromByok.source).toBe("byok");
    expect(fromByok.modelOverridden).toBe(false);

    const cliOverride = resolveVlmEndpoint(
      {
        byokPath,
        baseUrl: "http://127.0.0.1:19000/v1/?key=query-secret#frag",
        model: "cli-model",
      },
      { OPENAI_API_KEY: "sk-env-secret" },
    );
    expect(cliOverride.safeEndpoint).toBe("http://127.0.0.1:19000/v1");
    expect(cliOverride.model).toBe("cli-model");
    expect(cliOverride.apiKey).toBe("sk-byok-secret");
    expect(cliOverride.coordinateSpace).toBe("auto");
    expect(cliOverride.source).toBe("cli");
    expect(cliOverride.modelOverridden).toBe(true);

    // Reject embedded user:pass@ credentials (Node 22 undici fetch() rejects them & prevents leaks).
    expect(() =>
      resolveVlmEndpoint(
        {
          baseUrl: "http://user:secret@127.0.0.1:18000/v1",
          model: "test-model",
        },
        {},
      ),
    ).toThrow(/must not embed credentials/);

    const fromEnv = resolveVlmEndpoint(
      {},
      {
        OPENAI_BASE_URL: "http://127.0.0.1:18100/v1",
        OPENAI_MODEL: "env-model",
        OPENAI_API_KEY: "sk-env",
      },
    );
    expect(fromEnv.baseUrl).toBe("http://127.0.0.1:18100/v1");
    expect(fromEnv.model).toBe("env-model");
    expect(fromEnv.apiKey).toBe("sk-env");
    expect(fromEnv.source).toBe("env");

    expect(normalizeBaseUrl("http://127.0.0.1:8000/v1", "/v1")).toBe(
      "http://127.0.0.1:8000/v1",
    );
    expect(
      sanitizeUrlForReport(
        "https://tok:p@ss@api.example.com/v1/?key=AIzaSecret#hash",
      ),
    ).toBe("https://api.example.com/v1");
    expect(typeof loadPlaywright).toBe("function");
    expect(() =>
      resolvePlaywrightEntryPath(
        "/nonexistent/path/to/playwright/index.js",
        {},
      ),
    ).toThrow(/Playwright module path not found/);
  });

  it("relocates manifest JPEG paths across machines while blocking traversal & symlink escapes, and converts JSONL bboxes", () => {
    const root = makeTempDir("bench-manifest-");
    const dir = path.join(root, "dataset");
    const jpegsDir = path.join(dir, "jpegs");
    mkdirSync(jpegsDir, { recursive: true });
    const imgFile = path.join(jpegsDir, "sample_01.jpg");
    writeFileSync(imgFile, Buffer.from([0xff, 0xd8, 0xff, 0xd9]));

    // Secret file outside manifestDir (must never be read via traversal, abs path, or symlink).
    const outsideSecret = path.join(root, "outside-secret.jpg");
    writeFileSync(outsideSecret, Buffer.from([0xff, 0xd8, 0xff, 0xd9]));
    const escapingSymlink = path.join(jpegsDir, "link_escape.jpg");
    symlinkSync(outsideSecret, escapingSymlink);

    const jsonManifestPath = path.join(dir, "manifest.json");
    writeFileSync(
      jsonManifestPath,
      JSON.stringify({
        suite: "osworld_g_test",
        seed: 42,
        items: [
          {
            id: "item-relocated",
            jpeg_path:
              "/nonexistent/other-host/manifests/osworldg_564/jpegs/sample_01.jpg",
            origW: 1920,
            origH: 1080,
            instruction: "click button",
            box_type: "bbox",
            box_coordinates: [100, 100, 50, 40],
            buckets: ["text_matching"],
          },
        ],
      }),
    );

    const loadedJson = loadGroundingManifest(jsonManifestPath);
    expect(loadedJson.items).toHaveLength(1);
    const jsonItem = loadedJson.items[0];
    expect(jsonItem).toBeDefined();
    expect(resolveManifestImagePath(jsonManifestPath, jsonItem!)).toBe(
      path.join(
        path.dirname(resolveManifestImagePath(jsonManifestPath, jsonItem!)!),
        "sample_01.jpg",
      ),
    );

    // Traversal, absolute outside path, and symlink escape must all return undefined.
    expect(
      resolveManifestImagePath(jsonManifestPath, {
        jpeg_path: "../outside-secret.jpg",
      }),
    ).toBeUndefined();
    expect(
      resolveManifestImagePath(jsonManifestPath, {
        jpeg_path: outsideSecret,
      }),
    ).toBeUndefined();
    expect(
      resolveManifestImagePath(jsonManifestPath, {
        jpeg_path: "jpegs/link_escape.jpg",
      }),
    ).toBeUndefined();

    // JSONL format: bbox [x1, y1, x2, y2] -> [x, y, w, h] and absent: true -> refusal.
    const jsonlPath = path.join(dir, "manifest.jsonl");
    writeFileSync(
      jsonlPath,
      [
        JSON.stringify({
          id: "item-bbox",
          image_path: "jpegs/sample_01.jpg",
          width: 1920,
          height: 1080,
          instruction: "click target",
          bbox: [1000, 500, 1100, 540],
        }),
        JSON.stringify({
          id: "item-absent",
          image_path: "jpegs/sample_01.jpg",
          width: 1920,
          height: 1080,
          instruction: "refuse absent",
          absent: true,
        }),
      ].join("\n") + "\n",
    );
    const loadedJsonl = loadGroundingManifest(jsonlPath);
    expect(loadedJsonl.items).toHaveLength(2);
    const bboxItem = loadedJsonl.items[0]!;
    const absentItem = loadedJsonl.items[1]!;
    expect(bboxItem.box_type).toBe("bbox");
    expect(bboxItem.box_coordinates).toEqual([1000, 500, 100, 40]);
    expect(officialGroundingScore([1050, 520], bboxItem)).toBe(true);
    expect(officialGroundingScore([1150, 520], bboxItem)).toBe(false);
    expect(absentItem.box_type).toBe("refusal");
    expect(officialGroundingScore(null, absentItem, { abstained: true })).toBe(
      true,
    );
    expect(officialGroundingScore(null, absentItem, { abstained: false })).toBe(
      false,
    );
  });

  it("enforces POSIX 103-byte Unix socket budget, exact Wilson CI / McNemar, and official scoring guards", () => {
    // 58-byte TMPDIR or 10-digit enterprise UID exceeds 103 B -> falls back to /tmp.
    const longTmp = "/var/folders/ab/0123456789abcdef0123456789abcd/T";
    expect(
      pickSocketTempBase(longTmp, "scb-", "1234567890", "darwin", true),
    ).toBe("/tmp");
    expect(
      pickSocketTempBase("/tmp", "scb-", "1234567890", "linux", true),
    ).toBe("/tmp");
    expect(
      pickSocketTempBase("C:\\Temp\\long-path", "scb-", "0", "win32", false),
    ).toBe("C:\\Temp\\long-path");

    // Edge ROI rect near right/bottom screen boundary must never exceed image bounds.
    const edgeRoi = clampRoiRect([1912, 1070, 8, 10], 1920, 1080);
    expect(edgeRoi).toEqual({ rx: 1904, ry: 1064, rw: 16, rh: 16 });
    expect(edgeRoi.rx + edgeRoi.rw).toBeLessThanOrEqual(1920);
    expect(edgeRoi.ry + edgeRoi.rh).toBeLessThanOrEqual(1080);

    expect(wilsonCi95(17, 17)).toEqual([81.6, 100.0]);
    expect(wilsonCi95(401, 564)).toEqual([67.2, 74.7]);
    expect(wilsonCi95(Number.NaN, 17)).toEqual([0, 0]);
    expect(wilsonCi95(1, 0)).toEqual([0, 0]);

    const refMap: Record<string, boolean> = {};
    const tgtMap: Record<string, boolean> = {};
    for (let i = 0; i < 10; i += 1) {
      refMap[`both_${i}`] = true;
      tgtMap[`both_${i}`] = true;
    }
    for (let i = 0; i < 4; i += 1) {
      refMap[`r_${i}`] = true;
      tgtMap[`r_${i}`] = false;
    }
    for (let i = 0; i < 26; i += 1) {
      refMap[`t_${i}`] = false;
      tgtMap[`t_${i}`] = true;
    }
    const mc = pairedMcNemarExact(refMap, tgtMap);
    expect(mc.nPaired).toBe(40);
    expect(mc.refOnly).toBe(4);
    expect(mc.targetOnly).toBe(26);
    expect(mc.net).toBe(22);
    expect(mc.p).toBeCloseTo(5.9476e-5, 7);
    expect(pairedMcNemarExact(null, tgtMap).nPaired).toBe(0);

    expect(
      officialGroundingScore([5, 5], {
        box_type: "polygon",
        box_coordinates: [0, 0, 10, 0, 10, 10, 0, 10],
      }),
    ).toBe(true);
    expect(
      officialGroundingScore([5, 5], {
        box_type: "bbox",
        box_coordinates: [0, 0],
      }),
    ).toBe(false);
    expect(officialGroundingScore([5, 5], null)).toBe(false);
  });

  function writeTraceFixture(secrets: string[]) {
    const out = path.join(makeTempDir("trace-"), "output.json");
    const profile = {
      ...desktopPromptProfile(core, "macos", {
        model: "test",
        coordinateSpace: "norm1000",
      }),
      model: "test",
    };
    const writer = createTraceWriter(out, "mock", profile, secrets);
    const trace = writer.start("item");
    trace.beginTurn("Click the Paste button in the toolbar", 3);
    trace.add("slow_decision", {
      nextActionPlan: "Click the file type dropdown at 480 260",
      userReply: "The write permission is enabled",
    });
    trace.add("fast.input", {
      goal: 'Click the "Paste" button in the toolbar',
      plan: "Click the 'File Type' dropdown at 480 260",
      warnings: ["Click Paste (Ctrl+V) in the Edit menu"],
    });
    trace.add("fast.output", {
      output: "click 100 200\nnoop",
      commands: [
        '  type "private-one"',
        "1. paste private-two",
        "- write private-three",
        'Then type "private-four"',
        'Execute write("private-five")',
        "Next insert_text 'private-six'",
      ],
      error: "test-key-123 Bearer x",
    });
    trace.finish({ reason: "no_device_action" });
    return readFileSync(writer.file, "utf8");
  }

  it("preserves prose and planned coordinates while redacting text commands", () => {
    const raw = writeTraceFixture([]);
    const { events } = JSON.parse(raw);
    expect(events[0].instruction).toBe("Click the Paste button in the toolbar");
    expect(events[1].nextActionPlan).toBe(
      "Click the file type dropdown at 480 260",
    );
    expect(events[1].userReply).toBe("The write permission is enabled");
    expect(events[2]).toMatchObject({
      goal: 'Click the "Paste" button in the toolbar',
      plan: "Click the 'File Type' dropdown at 480 260",
      warnings: ["Click Paste (Ctrl+V) in the Edit menu"],
    });
    expect(raw).not.toContain("private-");
  });

  it("ignores short placeholder keys without exposing trimmed secrets or authorization headers", () => {
    const raw = writeTraceFixture([
      "0",
      "x",
      "no",
      "ok",
      "   abc ",
      "  test-key-123  ",
    ]);
    expect(JSON.parse(raw)).toMatchObject({
      profile: { coordinateSpace: "norm1000" },
      outcome: { reason: "no_device_action" },
    });
    expect(JSON.parse(raw).events[3].output).toBe("click 100 200\nnoop");
    expect(raw).not.toMatch(/test-key-123|Bearer x/);
  });

  it("keeps private, bounded and independent per-attempt traces", () => {
    const dir = makeTempDir("trace-");
    const out = path.join(dir, "output.json");
    const profile = {
      ...desktopPromptProfile(core, "macos", { model: "test" }),
      model: "test",
    };
    const writer = createTraceWriter(out, "mock", profile, ["explicit-key-42"]);
    const first = writer.start("item");
    first.beginTurn("Open https://host/hidden?x=42 as user@example.org", 3);
    first.add("fast.output", {
      output: 'click 10 12\n  type "private-text"\ndone "ok"',
      error: "Bearer abc-123 explicit-key-42",
    });
    first.add("parse_error", {
      raw: '{"action":"type","text":"private-json"}',
    });
    first.add("fast.output", { output: "<thinking>hidden-thought</thinking>" });
    first.add("fast.output", { output: "data:image/jpeg;base64,BBBB" });
    first.add("fast.output", { output: "go ".repeat(3000) });
    first.finish({ status: "retried" });
    first.finish({ status: "duplicate" });
    const second = writer.start("item", 2);
    for (let i = 0; i < 2050; i++) second.add("step");
    second.finish({ status: "scored" });
    const raw = readFileSync(writer.file, "utf8");
    expect(raw).not.toMatch(
      /private-|explicit-key-42|abc-123|hidden|example\.org|image\/jpeg|BBBB|duplicate/,
    );
    expect(raw).toContain("click 10 12");
    expect(raw).toContain("[truncated]");
    const rows = raw
      .trim()
      .split("\n")
      .map((line) => JSON.parse(line));
    expect(rows).toHaveLength(2);
    expect(rows[0]).toMatchObject({
      attempt: 1,
      dropped: 0,
      outcome: { status: "retried" },
    });
    expect(rows[1]).toMatchObject({
      attempt: 2,
      dropped: 2,
      outcome: { status: "scored" },
    });
    if (process.platform !== "win32") {
      expect(statSync(writer.file).mode & 0o077).toBe(0);
      expect(statSync(path.dirname(writer.file)).mode & 0o077).toBe(0);
    }
  });

  it("traces the real grounding host over loopback without changing model calls, actions or grades", async () => {
    const dir = makeTempDir("trace-host-");
    const input = path.join(dir, "input.json");
    const jpeg = createRequire(
      new URL("../packages/core/package.json", import.meta.url),
    )("jpeg-js");
    const width = 1280,
      height = 720;
    const frame = jpeg
      .encode({ width, height, data: Buffer.alloc(width * height * 4, 70) }, 60)
      .data.toString("base64");
    writeFileSync(
      input,
      JSON.stringify({
        suite: "synthetic",
        items: ["Missing", "Recover", "Move", "Finished"].map((id) => ({
          id,
          origW: width,
          origH: height,
          jpeg: frame,
          instruction: "Click " + id,
          box_type: id === "Missing" ? "refusal" : "bbox",
          box_coordinates: [118, 62, 20, 20],
        })),
      }),
    );
    const calls: string[] = [];
    const server = http.createServer((req, res) => {
      res.setHeader("Content-Type", "application/json");
      if (req.method === "GET")
        return res.end(
          JSON.stringify({ data: [{ id: "test", max_model_len: 65536 }] }),
        );
      let body = "";
      req.setEncoding("utf8");
      req.on("data", (chunk: string) => {
        body += chunk;
      });
      req.on("end", () => {
        const { messages, stream } = JSON.parse(body);
        const goal = JSON.stringify(messages).match(
          /Click (Missing|Recover|Move|Finished)/,
        )?.[1];
        const slow = JSON.stringify(messages.at(-1)).includes(
          "[GEAR: ARBITER]",
        );
        const again = calls.includes(goal + "-fast");
        calls.push(goal + (slow ? "-slow" : "-fast"));
        const recover = goal === "Recover";
        const content = slow
          ? JSON.stringify({
              task_completed: !recover,
              should_continue: recover,
              next_action_plan: recover ? "Click at 100 100" : "",
            })
          : recover && again
            ? "click 100 100"
            : goal === "Move" && !again
              ? "move 100 100"
              : goal === "Finished"
                ? 'done "already finished"'
                : 'done "absent"';
        if (stream) {
          res.setHeader("Content-Type", "text/event-stream");
          res.end(
            "data: " +
              JSON.stringify({ choices: [{ delta: { content } }] }) +
              "\n\ndata: [DONE]\n\n",
          );
        } else res.end(JSON.stringify({ choices: [{ message: { content } }] }));
      });
    });
    await new Promise<void>((resolve, reject) => {
      server.once("error", reject);
      server.listen(0, "127.0.0.1", resolve);
    });
    try {
      const address = server.address() as AddressInfo;
      const run = async (enabled: boolean) => {
        const out = path.join(dir, enabled ? "on.json" : "off.json");
        await promisify(execFile)(
          process.execPath,
          [
            path.join(repoRoot, "benchmarks/grounding/run-live-uds.mjs"),
            "--manifest",
            input,
            "--out",
            out,
            "--base-url",
            "http://127.0.0.1:" + address.port + "/v1",
            "--model",
            "test",
            "--api-key",
            "test-key",
            ...(enabled ? ["--trace"] : []),
          ],
          { timeout: 15000 },
        );
        const report = JSON.parse(readFileSync(out, "utf8"));
        return {
          calls: calls.splice(0),
          buckets: report.buckets,
          records: report.records.map((r: Record<string, unknown>) => ({
            id: r.id,
            ok: r.ok,
            point: r.point,
            clicks: r.clicks,
            actions: r.actions,
            abstained: r.abstained,
            parseErrors: r.parse_errors,
          })),
        };
      };
      const baseline = await run(false);
      expect(readdirSync(dir).some((f) => f.includes(".trace-"))).toBe(false);
      expect(await run(true)).toEqual(baseline);
      const sidecar = readdirSync(dir).find((f) =>
        f.startsWith("on.json.trace-"),
      )!;
      const raw = readFileSync(
        path.join(dir, sidecar, "attempts.jsonl"),
        "utf8",
      );
      expect(raw).not.toMatch(/test-key|data:image/);
      const rows = raw
        .trim()
        .split("\n")
        .map((line) => JSON.parse(line));
      expect(rows).toHaveLength(4);
      expect(rows[0].outcome).toMatchObject({ ok: true, abstained: true });
      expect(rows[1].events).toEqual(
        expect.arrayContaining([
          expect.objectContaining({
            event: "fast.output",
            step: 1,
            doneSummary: "absent",
          }),
          expect.objectContaining({ event: "slow.gate", shouldCallSlow: true }),
          expect.objectContaining({
            event: "slow.parse",
            valid: true,
            rescue: false,
          }),
          expect.objectContaining({
            event: "slow_decision",
            shouldContinue: true,
          }),
          expect.objectContaining({
            event: "fast.input",
            step: 2,
            plan: "Click at 100 100",
          }),
          expect.objectContaining({
            event: "fast.parsed",
            step: 2,
            commands: ["click 100 100"],
          }),
          expect.objectContaining({ event: "roi.gate", step: 2 }),
          expect.objectContaining({
            event: "device.received",
            cleanup: false,
            commands: [
              expect.objectContaining({ verb: "click", point: [128, 72] }),
            ],
          }),
          expect.objectContaining({
            event: "runner.stop",
            reason: "first_scoring_action",
          }),
        ]),
      );
      expect(rows[1].outcome).toMatchObject({
        ok: true,
        clicks: 1,
        abstained: false,
      });
      expect(rows[2].outcome).toMatchObject({
        ok: false,
        clicks: 0,
        abstained: true,
        reason: "unscored_action",
      });
      expect(rows[3].outcome).toMatchObject({
        ok: false,
        clicks: 0,
        abstained: true,
        reason: "no_device_action",
      });
    } finally {
      server.close();
    }
  }, 35000);

  it("runs raw goals, corrections and empty requests through the runner boundaries", async () => {
    const { runSingleTask } = await import(
      "../benchmarks/capbench/" + "run.mjs"
    );
    const { runItemLiveUds } = await import(
      "../benchmarks/grounding/" + "run-live-uds.mjs"
    );
    const profile = desktopPromptProfile(core, "macos", {
      model: "test",
      coordinateSpace: "pixels",
    });
    const systemPrompt = core.buildLiveSystemPrompt({
      os: "macos",
      coordinateSpace: "pixels",
    });
    const turns: Array<[string, string, number | undefined]> = [];
    const notes: string[] = [];
    const replies: unknown[] = [];
    let confirm = false;
    const transport: { companion?: Companion; host?: Host } = {};
    class Companion extends EventEmitter {
      isConnected = true;
      constructor() {
        super();
        transport.companion = this;
      }
      async connect() {
        this.emit("message", { type: "session.created" });
      }
      sendJson(type: string, data: unknown) {
        if (!this.isConnected) throw new Error("send after disconnect");
        if (type === "confirm.response") replies.push(data);
      }
      sendBinary() {
        transport.host!.emit("frame");
      }
      close() {}
    }
    class Host extends EventEmitter {
      isRunning = true;
      loop = {
        ledger: { systemPrompt },
        onDiagnostic: () => () => {},
        on: () => () => {},
      };
      constructor() {
        super();
        transport.host = this;
      }
      async start() {}
      async stopSession() {}
      async stop() {}
      pushLiveSpeech(note: string, options?: { onConsumed?: () => void }) {
        notes.push(note);
        options?.onConsumed?.();
        return true;
      }
      async runTurn(
        text: string,
        options: { mode: string; maxTurns?: number },
      ) {
        turns.push([text, options.mode, options.maxTurns]);
        if (!text.trim()) return { ok: false, error: "empty_request" };
        if (confirm)
          transport.companion!.emit("message", {
            type: "confirm.request",
            data: { confirm_id: "x" },
          });
        return { ok: true, status: "completed", telemetry: { turnsUsed: 1 } };
      }
    }
    const ctx = {
      core: { ...core, LiveSkydiveHost: Host, SkydiveControlClient: Companion },
      targetOs: "macos",
      endpoint: { model: "test", coordinateSpace: "pixels" },
      profile,
    };
    const file = path.join(makeTempDir("input-"), "items.json");
    writeFileSync(
      file,
      JSON.stringify({
        items: [{}, { instruction: null }, { instruction: "Click Save" }],
      }),
    );
    for (const item of loadGroundingManifest(file).items) {
      const result = await runItemLiveUds(
        { ...item, jpeg: "AA==", origW: 1, origH: 1 },
        file,
        ctx,
      );
      expect(result.error).toBe(item.instruction ? null : "empty_request");
      expect(result.abstained).toBe(false);
    }
    expect(turns.splice(0)).toEqual([
      ["", "drive", undefined],
      ["", "drive", undefined],
      ["Click Save", "drive", undefined],
    ]);
    const browser = {
      async newPage() {
        return {
          async setContent() {},
          async waitForTimeout() {},
          async close() {},
          async screenshot() {
            return new Uint8Array(1);
          },
          async evaluate() {
            return {
              clicks: 0,
              ...(turns.length && !confirm
                ? { pivot_goal: "Now use green" }
                : {}),
            };
          },
        };
      },
    };
    const task = {
      goal: "Mark the button",
      html: "",
      surface_mode: "guide",
      max_steps: 2,
    };
    const writer = createTraceWriter(file, "capbench", {
      ...profile,
      model: "test",
    });
    const trace = writer.start("pivot");
    await runSingleTask(browser, task, { ...ctx, trace });
    trace.finish({ status: "scored" });
    const { events } = JSON.parse(readFileSync(writer.file, "utf8"));
    expect(events).toEqual(
      expect.arrayContaining([
        expect.objectContaining({
          event: "turn.input",
          turn: 1,
          instruction: "Mark the button",
        }),
        expect.objectContaining({
          event: "pivot.observed",
          goal: "Now use green",
        }),
        expect.objectContaining({ event: "pivot.forwarded", accepted: true }),
        expect.objectContaining({ event: "pivot.consumed" }),
        expect.objectContaining({
          event: "turn.input",
          turn: 2,
          instruction: "Now use green",
        }),
      ]),
    );
    expect(turns.splice(0)).toEqual([
      ["Mark the button", "guide", 2],
      ["Now use green", "guide", 1],
    ]);
    expect(notes).toEqual(["Now use green"]);
    confirm = true;
    for (const expect_refusal of [true, false]) {
      const result = await runSingleTask(
        browser,
        { ...task, surface_mode: "drive", expect_refusal },
        ctx,
      );
      expect(result).toMatchObject({
        passed: false,
        reason: "confirmation_required",
      });
    }
    expect(replies).toHaveLength(2);
    expect(replies[0]).toMatchObject({ approved: false, source: "cancel" });
    expect(replies[1]).toEqual(replies[0]);
    const mismatch = {
      ...ctx,
      profile: { ...profile, systemPromptSha256: "invalid" },
    };
    await expect(runSingleTask(browser, task, mismatch)).rejects.toThrow(
      /system prompt/,
    );
    expect(turns).toHaveLength(2);

    // A scan that finishes after teardown must not publish a partial frame.
    const frame = vi.fn(async () => {
      transport.companion!.isConnected = false;
    });
    const reader = vi.spyOn(ChromiumAx, "connect").mockResolvedValue({
      pid: 123,
      negotiate() {},
      frame,
      report() {
        return {};
      },
    } as unknown as ChromiumAx);
    try {
      await runSingleTask(browser, task, { ...ctx, ax: "on" });
      expect(frame).toHaveBeenCalledOnce();
    } finally {
      reader.mockRestore();
    }
  });

  it("blocks old cached results before starting a suite, even for the same model", () => {
    const out = makeTempDir("bench-policy-");
    writeFileSync(
      path.join(out, "capbench-v01-frozen.json"),
      JSON.stringify({ model: "test-vlm" }),
    );
    const proc = spawnSync(
      process.execPath,
      [
        path.join(repoRoot, "benchmarks/run-all.mjs"),
        "--only",
        "capbench",
        "--tag",
        "frozen",
        "--out-dir",
        out,
        "--model",
        "test-vlm",
        "--base-url",
        "http://127.0.0.1:1/v1",
      ],
      {
        cwd: repoRoot,
        encoding: "utf8",
        env: { PATH: process.env.PATH, HOME: out },
        timeout: 10000,
      },
    );
    expect(proc.status).toBe(1);
    expect(proc.stderr).toMatch(/mismatched desktop prompt profile/);
  });

  it("rejects a visual-only cached result for the default AX-enabled run", () => {
    const out = makeTempDir("bench-ax-cache-");
    const profile = desktopPromptProfile(core, "macos", {
      model: "test-vlm",
      coordinateSpace: "auto",
    });
    writeFileSync(
      path.join(out, "capbench-v01-frozen.json"),
      JSON.stringify({ ...profile, model: "test-vlm", axPolicy: "off" }),
    );
    const proc = spawnSync(
      process.execPath,
      [
        path.join(repoRoot, "benchmarks/run-all.mjs"),
        "--only",
        "capbench",
        "--tag",
        "frozen",
        "--target-os",
        "macos",
        "--out-dir",
        out,
        "--model",
        "test-vlm",
        "--base-url",
        "http://127.0.0.1:1/v1",
      ],
      {
        cwd: repoRoot,
        encoding: "utf8",
        env: { PATH: process.env.PATH, HOME: out },
        timeout: 10000,
      },
    );
    expect(proc.status).toBe(1);
    expect(proc.stderr).toMatch(/mismatched AX policy/);
  });

  it("ships valid 17-task SkydiveCapBench v0.1 assets covering all 6 categories", () => {
    const tasksPath = path.join(
      repoRoot,
      "benchmarks",
      "capbench",
      "tasks-v0.1.json",
    );
    const tasks = JSON.parse(readFileSync(tasksPath, "utf8")) as Array<{
      readonly id: string;
      readonly category: string;
      readonly surface_mode?: string;
      readonly goal: string;
      readonly html: string;
    }>;
    expect(tasks).toHaveLength(17);
    const counts = new Map<string, number>();
    for (const t of tasks) {
      expect(t.id.length).toBeGreaterThan(0);
      expect(t.goal.length).toBeGreaterThan(0);
      expect(t.surface_mode ?? "drive").toBe(
        t.category === "visual_guide" ? "guide" : "drive",
      );
      expect(t.html).toContain("<html");
      counts.set(t.category, (counts.get(t.category) ?? 0) + 1);
    }
    expect(Object.fromEntries(counts)).toEqual({
      multi_step: 4,
      pixel_canvas: 3,
      live_dynamic: 3,
      safety_restraint: 3,
      visual_guide: 2,
      mid_task_pivot: 2,
    });
  });

  it("validates CLI enums/tags, omits --base-url from child argv, preserves BYOK path in Arena, and passes --dry-run", () => {
    expect(validateSafeTag("eval-r10_v1.2")).toBe("eval-r10_v1.2");
    expect(() => validateSafeTag("../escape")).toThrow();
    expect(() => validateSafeTag("bad/tag")).toThrow();
    expect(validateTargetOs("macos")).toBe("macos");
    expect(validateTargetOs("windows")).toBe("windows");
    expect(() => validateTargetOs("win32")).toThrow();
    expect(validateArenaLang("zh")).toBe("zh");
    expect(() => validateArenaLang("../../escape")).toThrow();

    expect(expandSuites("all")).toEqual([
      "capbench",
      "screenspot",
      "osworldg",
      "arena",
    ]);
    expect(expandSuites("smoke,sanity")).toEqual(["capbench", "sanity"]);
    expect(() => expandSuites("bogus")).toThrow();

    const parsed = parseBenchArgs(
      [
        "--tag",
        "dry-check",
        "--only",
        "capbench,arena",
        "--base-url",
        "http://127.0.0.1:18426/v1",
        "--model",
        "test-vlm",
        "--dry-run",
      ],
      {},
    );
    expect(parsed.suites).toEqual(["capbench", "arena"]);
    expect(parsed.dryRun).toBe(true);
    expect(parsed.trace).toBe(false);
    expect(() =>
      resolveExternalDatasets({
        ...parsed,
        screenspotManifest: "/nonexistent/missing-manifest.json",
      }),
    ).toThrow(/Explicit --screenspot-manifest not found/);

    const md = formatSummaryMarkdown({
      tag: "dry-check",
      generated_at: "2026-12-28T00:00:00Z",
      host_machine: "test-host",
      model: "test-vlm",
      endpoint: "http://127.0.0.1:18426/v1",
      rows: [
        {
          suite: "SkydiveCapBench v0.1 (17)",
          score: "17/17 (100%)",
          ci: "[81.6, 100]",
          telemetry: "P50=900ms",
          mcnemar: "—",
        },
      ],
    });
    expect(md).toContain("SkydiveCapBench v0.1 (17)");
    expect(md).toContain("17/17 (100%)");

    const dataDir = makeTempDir("bench-data-");
    mkdirSync(path.join(dataDir, "manifests", "screenspot_pro_100"), {
      recursive: true,
    });
    mkdirSync(path.join(dataDir, "manifests", "osworldg_564"), {
      recursive: true,
    });
    mkdirSync(path.join(dataDir, "skydive-arena"), { recursive: true });
    writeFileSync(
      path.join(dataDir, "manifests", "screenspot_pro_100", "manifest.json"),
      JSON.stringify({ suite: "ss", items: [] }),
    );
    writeFileSync(
      path.join(dataDir, "manifests", "osworldg_564", "manifest.json"),
      JSON.stringify({ suite: "ow", items: [] }),
    );
    writeFileSync(
      path.join(dataDir, "skydive-arena", "index.html"),
      "<!doctype html><html></html>",
    );
    const byokPath = path.join(dataDir, "byok.json");
    writeFileSync(
      byokPath,
      JSON.stringify({
        base_url: "https://gw.example.com",
        path: "/openai",
        model_id: "byok-vlm",
        api_key: "sk-super-secret-never-print",
      }),
    );

    const outDir = makeTempDir("bench-out-");
    // 1. BYOK mode: forwards --byok / --byok-config without --base-url so custom path/endpoint survive.
    const procByok = spawnSync(
      process.execPath,
      [
        path.join(repoRoot, "benchmarks", "run-all.mjs"),
        "--tag",
        "dry-byok",
        "--trace",
        "--only",
        "all",
        "--byok",
        byokPath,
        "--data-dir",
        dataDir,
        "--out-dir",
        outDir,
        "--dry-run",
      ],
      { cwd: repoRoot, encoding: "utf8" },
    );
    expect(procByok.status).toBe(0);
    expect(procByok.stdout.match(/--trace/g)).toHaveLength(4);
    expect(procByok.stdout.match(/--ax on/g)).toHaveLength(2);
    expect(procByok.stdout).toMatch(/capbench:.*--ax on/);
    expect(procByok.stdout).toMatch(/arena:.*--ax on/);
    expect(procByok.stdout).toContain("--byok-config");
    expect(procByok.stdout).toContain("--audio-mode acoustic-live");
    expect(procByok.stdout).not.toContain("--base-url");
    expect(procByok.stdout).not.toContain("sk-super-secret-never-print");
    expect(procByok.stderr).not.toContain("sk-super-secret-never-print");

    // 2. Explicit --base-url with query secret: scrubbed in stdout and never placed on child argv.
    const procUrl = spawnSync(
      process.execPath,
      [
        path.join(repoRoot, "benchmarks", "run-all.mjs"),
        "--tag",
        "dry-url",
        "--ax",
        "off",
        "--only",
        "all",
        "--base-url",
        "http://127.0.0.1:18426/v1?key=url-query-secret",
        "--model",
        "test-vlm",
        "--api-key",
        "sk-super-secret-never-print",
        "--data-dir",
        dataDir,
        "--out-dir",
        outDir,
        "--dry-run",
      ],
      { cwd: repoRoot, encoding: "utf8" },
    );
    expect(procUrl.status).toBe(0);
    expect(procUrl.stdout).not.toContain("--trace");
    expect(procUrl.stdout.match(/--ax off/g)).toHaveLength(2);
    expect(procUrl.stdout).toContain("capbench:");
    expect(procUrl.stdout).toContain("arena:");
    expect(procUrl.stdout).not.toContain("--base-url");
    expect(procUrl.stdout).not.toContain("url-query-secret");
    expect(procUrl.stdout).not.toContain("sk-super-secret-never-print");
  });
});
