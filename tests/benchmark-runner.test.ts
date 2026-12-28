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
  it("resolves VLM endpoints (CLI > BYOK > env), rejects embedded URL credentials, and strips query/hash secrets", () => {
    const dir = makeTempDir("bench-byok-");
    const byokPath = path.join(dir, "byok.json");
    writeFileSync(
      byokPath,
      JSON.stringify({
        base_url: "http://127.0.0.1:18000/",
        path: "/openai",
        model: "byok-fallback-model",
        api_key: "sk-byok-secret",
      }),
    );

    const fromByok = resolveVlmEndpoint({ byokPath }, {});
    expect(fromByok.baseUrl).toBe("http://127.0.0.1:18000/openai");
    expect(fromByok.safeEndpoint).toBe("http://127.0.0.1:18000/openai");
    expect(fromByok.model).toBe("byok-fallback-model");
    expect(fromByok.apiKey).toBe("sk-byok-secret");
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
      readonly goal: string;
      readonly html: string;
    }>;
    expect(tasks).toHaveLength(17);
    const counts = new Map<string, number>();
    for (const t of tasks) {
      expect(t.id.length).toBeGreaterThan(0);
      expect(t.goal.length).toBeGreaterThan(0);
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
