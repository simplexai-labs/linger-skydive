import * as core from "../packages/core/dist/index.js";
import { EventEmitter } from "node:events";
import { spawnSync } from "node:child_process";
import {
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { afterEach, describe, expect, it } from "vitest";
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
  groundingOutcome,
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
        if (type === "confirm.response") replies.push(data);
      }
      sendBinary() {
        transport.host!.emit("frame");
      }
      close() {}
    }
    class Host extends EventEmitter {
      isRunning = true;
      loop = { ledger: { systemPrompt } };
      constructor() {
        super();
        transport.host = this;
      }
      async start() {}
      async stopSession() {}
      async stop() {}
      pushLiveSpeech(note: string) {
        notes.push(note);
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
    await runSingleTask(browser, task, ctx);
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
    expect(procUrl.stdout).toContain("capbench:");
    expect(procUrl.stdout).toContain("arena:");
    expect(procUrl.stdout).not.toContain("--base-url");
    expect(procUrl.stdout).not.toContain("url-query-secret");
    expect(procUrl.stdout).not.toContain("sk-super-secret-never-print");
  });
});

it("scores only an explicit unlocated target with no action as a refusal", () => {
  const turn = { status: "paused", reason: "target_not_found" };
  expect(groundingOutcome(turn, 0, 0)).toBe("refusal");
  expect(groundingOutcome(turn, 1, 1)).toBe("point");
  expect(groundingOutcome(turn, 0, 1)).toBe("error");
  expect(groundingOutcome({ ...turn, parseErrors: ["invalid"] }, 0, 0)).toBe(
    "error",
  );
  expect(
    groundingOutcome({ ...turn, reason: "needs_clarification" }, 0, 0),
  ).toBe("clarification");
  expect(groundingOutcome({ ok: true, status: "completed" }, 0, 0)).toBe(
    "no_action",
  );
});
