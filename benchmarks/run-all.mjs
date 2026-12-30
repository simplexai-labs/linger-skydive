#!/usr/bin/env node
/**
 * Unified, machine-agnostic orchestrator for the authoritative Linger Skydive
 * 4-suite 691-item benchmark (`pnpm bench`):
 *
 *   1. SkydiveCapBench v0.1   (17 synthetic tasks — zero external dataset needed)
 *   2. ScreenSpot-Pro 4K      (97 items — full LiveSkydiveHost + ROI zoom)
 *   3. OSWorld-G Full-564     (564 items — full LiveSkydiveHost + refusal)
 *   4. Skydive-Arena 13       (13 ZH interactive tasks — Cache/Parse/Slow/TTFT)
 *
 * Strictly serialized (one suite at a time), resumable (skips existing JSONs
 * for the same model unless `--force`), outputs neutral Markdown + JSON summary
 * with exact Wilson 95% CIs and optional paired McNemar p-values.
 */

import { parseAx, axPolicy } from "./shared/chromium-ax.mjs";
import { spawnSync } from "node:child_process";
import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import {
  DEFAULT_CORE_DIST,
  desktopPromptProfile,
  matchesPromptProfile,
  REPO_ROOT,
  defaultTargetOs,
  hostDescriptor,
  pairedMcNemarExact,
  resolveChromiumExecutable,
  resolvePlaywrightEntryPath,
  resolveVlmEndpoint,
  validateArenaLang,
  validateSafeTag,
  validateTargetOs,
  wilsonCi95,
} from "./shared/runtime-config.mjs";

const ALL_SUITES = ["capbench", "screenspot", "osworldg", "arena"];
const SANITY_IDS = "0FOB4CLBT2-0,0FOB4CLBT2-1,0FOB4CLBT2-2";

function defaultTag() {
  const iso = new Date().toISOString().replace(/[-:]/g, "").slice(0, 15);
  return `bench-${iso}`;
}

function printHelp() {
  console.log(`Linger Skydive Unified 4-Suite Benchmark Runner (pnpm bench)

Usage:
  pnpm bench -- [options]
  node benchmarks/run-all.mjs [options]

Options:
  --tag <name>                  Run label used for output filenames (default: bench-YYYYMMDDTHHMMSS)
  --only <suites>               Comma-separated list: all | smoke | capbench | screenspot | osworldg | arena | sanity
                                (default: all; "smoke" = capbench; "sanity" = 3-sample OSWorld-G coord check)
  --byok <path>                 BYOK v2 JSON path (or SKYDIVE_BYOK_CONFIG / BYOK_PATH)
  --base-url <url>              OpenAI-compatible VLM base URL (or OPENAI_BASE_URL)
  --model <id>                  VLM model ID (or OPENAI_MODEL)
  --api-key <key>               VLM API key (prefer OPENAI_API_KEY env var)
  --data-dir <dir>              External datasets root containing:
                                  manifests/screenspot_pro_100/manifest.json
                                  manifests/osworldg_564/manifest.json
                                  skydive-arena/index.html
                                (or SKYDIVE_BENCH_DATA_DIR; auto-probes common local folders)
  --screenspot-manifest <path>  Explicit ScreenSpot-Pro manifest (.json or .jsonl)
  --osworldg-manifest <path>    Explicit OSWorld-G manifest (.json or .jsonl)
  --arena-root <path>           Explicit offline Skydive-Arena directory (or ARENA_ROOT)
  --out-dir <dir>               Results output directory (default: ~/.linger-skydive-bench/results or SKYDIVE_BENCH_OUT_DIR)
  --playwright-module <path>    Explicit Playwright entry path (or PLAYWRIGHT_MODULE_PATH)
  --chromium-executable <path>  Explicit Chrome/Chromium/Edge binary (or PLAYWRIGHT_CHROMIUM_EXECUTABLE)
  --target-os <macos|windows|linux>  Override LiveSkydiveHost targetOs
  --arena-lang <zh|en>          Arena locale (default: zh)
  --arena-seed <seed>           Arena seed (default: live-01)
  --arena-max-steps <N>         Arena max steps (default: 24; use 80 for long-horizon endurance)
  --arena-task-timeout-ms <ms>  Arena task timeout (default: 90000; use 240000 for 80-step endurance)
  --arena-step-timeout-ms <ms>  Arena step timeout (default: 60000)
  --arena-tasks <A1,B2,...>     Optional Arena task subset (e.g. C2,D1,D2,E2,E3,E4)
  --compare-dir <dir>           Optional baseline results directory for paired McNemar p-values
  --compare-tag <tag>           Optional baseline tag inside --compare-dir
  --skip-missing-datasets       Skip suites whose external datasets are not present instead of failing
  --force                       Re-run suites even when output JSON already exists
  --dry-run                     Resolve config/paths and print execution plan without running
  --ax <on|off>                 Chromium AX on interactive suites (default: on)
  --trace                       Write a private per-attempt trace alongside the JSON report
  -h, --help                    Show this help
`);
}

export function parseBenchArgs(argv, env = process.env) {
  const opts = {
    tag: defaultTag(),
    onlyRaw: "all",
    byokPath: "",
    baseUrl: "",
    model: "",
    apiKey: "",
    dataDir: env.SKYDIVE_BENCH_DATA_DIR?.trim() || "",
    screenspotManifest: env.SKYDIVE_SCREENSPOT_MANIFEST?.trim() || "",
    osworldgManifest: env.SKYDIVE_OSWORLDG_MANIFEST?.trim() || "",
    arenaRoot: env.ARENA_ROOT?.trim() || "",
    outDir:
      env.SKYDIVE_BENCH_OUT_DIR?.trim() ||
      path.join(os.homedir(), ".linger-skydive-bench", "results"),
    playwrightModule: "",
    chromiumExecutable: "",
    targetOs: defaultTargetOs(),
    arenaLang: "zh",
    arenaSeed: "live-01",
    arenaMaxSteps: 24,
    arenaTaskTimeoutMs: 90_000,
    arenaStepTimeoutMs: 60_000,
    arenaTasks: "",
    compareDir: "",
    compareTag: "",
    skipMissingDatasets: false,
    force: false,
    dryRun: false,
    coreDist: env.CORE_DIST?.trim() || DEFAULT_CORE_DIST,
    ax: "on",
    trace: false,
    help: false,
  };

  const requireVal = (flag, i) => {
    const v = argv[i + 1];
    if (v === undefined || v.startsWith("--")) {
      throw new Error(`Missing value for ${flag}`);
    }
    return v;
  };
  const parsePosInt = (flag, raw) => {
    const n = Number.parseInt(raw, 10);
    if (!Number.isInteger(n) || n < 1) {
      throw new Error(`Invalid ${flag} value "${raw}"`);
    }
    return n;
  };

  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i];
    if (arg === "--") continue;
    switch (arg) {
      case "--ax":
        opts.ax = parseAx(requireVal(arg, i));
        i += 1;
        break;
      case "--trace":
        opts.trace = true;
        break;
      case "-h":
      case "--help":
        opts.help = true;
        break;
      case "--tag":
        opts.tag = requireVal(arg, i);
        i += 1;
        break;
      case "--only":
        opts.onlyRaw = requireVal(arg, i);
        i += 1;
        break;
      case "--byok":
      case "--byok-config":
        opts.byokPath = requireVal(arg, i);
        i += 1;
        break;
      case "--base-url":
        opts.baseUrl = requireVal(arg, i);
        i += 1;
        break;
      case "--model":
        opts.model = requireVal(arg, i);
        i += 1;
        break;
      case "--api-key":
        opts.apiKey = requireVal(arg, i);
        i += 1;
        break;
      case "--data-dir":
        opts.dataDir = requireVal(arg, i);
        i += 1;
        break;
      case "--screenspot-manifest":
        opts.screenspotManifest = requireVal(arg, i);
        i += 1;
        break;
      case "--osworldg-manifest":
        opts.osworldgManifest = requireVal(arg, i);
        i += 1;
        break;
      case "--arena-root":
        opts.arenaRoot = requireVal(arg, i);
        i += 1;
        break;
      case "--out-dir":
        opts.outDir = requireVal(arg, i);
        i += 1;
        break;
      case "--playwright-module":
        opts.playwrightModule = requireVal(arg, i);
        i += 1;
        break;
      case "--chromium-executable":
        opts.chromiumExecutable = requireVal(arg, i);
        i += 1;
        break;
      case "--target-os":
        opts.targetOs = requireVal(arg, i);
        i += 1;
        break;
      case "--arena-lang":
        opts.arenaLang = requireVal(arg, i);
        i += 1;
        break;
      case "--arena-seed":
        opts.arenaSeed = requireVal(arg, i);
        i += 1;
        break;
      case "--arena-max-steps":
        opts.arenaMaxSteps = parsePosInt(arg, requireVal(arg, i));
        i += 1;
        break;
      case "--arena-task-timeout-ms":
        opts.arenaTaskTimeoutMs = parsePosInt(arg, requireVal(arg, i));
        i += 1;
        break;
      case "--arena-step-timeout-ms":
        opts.arenaStepTimeoutMs = parsePosInt(arg, requireVal(arg, i));
        i += 1;
        break;
      case "--arena-tasks":
        opts.arenaTasks = requireVal(arg, i);
        i += 1;
        break;
      case "--compare-dir":
        opts.compareDir = requireVal(arg, i);
        i += 1;
        break;
      case "--compare-tag":
        opts.compareTag = requireVal(arg, i);
        i += 1;
        break;
      case "--core-dist":
        opts.coreDist = requireVal(arg, i);
        i += 1;
        break;
      case "--skip-missing-datasets":
        opts.skipMissingDatasets = true;
        break;
      case "--force":
        opts.force = true;
        break;
      case "--dry-run":
        opts.dryRun = true;
        break;
      default:
        throw new Error(`Unknown option: ${arg}`);
    }
  }

  opts.tag = validateSafeTag(opts.tag);
  opts.targetOs = validateTargetOs(opts.targetOs);
  opts.arenaLang = validateArenaLang(opts.arenaLang);
  if (opts.compareTag) {
    opts.compareTag = validateSafeTag(opts.compareTag);
  }
  opts.suites = expandSuites(opts.onlyRaw);
  return opts;
}

export function expandSuites(raw) {
  const tokens = String(raw || "all")
    .split(",")
    .map((s) => s.trim().toLowerCase())
    .filter(Boolean);
  const out = [];
  const pushUnique = (s) => {
    if (!out.includes(s)) out.push(s);
  };
  for (const tok of tokens) {
    if (tok === "all") {
      for (const s of ALL_SUITES) pushUnique(s);
    } else if (tok === "smoke") {
      pushUnique("capbench");
    } else if (
      tok === "capbench" ||
      tok === "screenspot" ||
      tok === "osworldg" ||
      tok === "arena" ||
      tok === "sanity"
    ) {
      pushUnique(tok);
    } else {
      throw new Error(
        `Unknown --only suite "${tok}". Expected: all, smoke, capbench, screenspot, osworldg, arena, or sanity.`,
      );
    }
  }
  if (out.length === 0) {
    throw new Error("No suites selected.");
  }
  return out;
}

function firstExisting(candidates) {
  for (const cand of candidates) {
    if (cand && existsSync(cand)) return path.resolve(cand);
  }
  return "";
}

function resolveExplicitPath(rawPath, label) {
  const resolved = path.resolve(rawPath);
  if (!existsSync(resolved)) {
    throw new Error(`Explicit ${label} not found: ${resolved}`);
  }
  return resolved;
}

export function resolveExternalDatasets(opts) {
  const probeRoots = [
    opts.dataDir ? path.resolve(opts.dataDir) : "",
    path.join(REPO_ROOT, ".bench-data"),
    path.join(os.homedir(), ".linger-skydive-bench", "data"),
    path.join(os.homedir(), "skydive-bench-data"),
  ].filter(Boolean);

  const screenspotManifest = opts.screenspotManifest
    ? resolveExplicitPath(opts.screenspotManifest, "--screenspot-manifest")
    : firstExisting(
        probeRoots.flatMap((r) => [
          path.join(r, "manifests", "screenspot_pro_100", "manifest.json"),
          path.join(r, "screenspot_pro_100", "manifest.json"),
          path.join(r, "screenspot-pro-97-seed42.jsonl"),
        ]),
      );

  const osworldgManifest = opts.osworldgManifest
    ? resolveExplicitPath(opts.osworldgManifest, "--osworldg-manifest")
    : firstExisting(
        probeRoots.flatMap((r) => [
          path.join(r, "manifests", "osworldg_564", "manifest.json"),
          path.join(r, "osworldg_564", "manifest.json"),
          path.join(r, "osworld-g-564.jsonl"),
        ]),
      );

  const arenaRoot = opts.arenaRoot
    ? resolveExplicitPath(opts.arenaRoot, "--arena-root")
    : (() => {
        for (const r of probeRoots) {
          for (const sub of ["skydive-arena", "arena"]) {
            const dir = path.join(r, sub);
            if (existsSync(path.join(dir, "index.html"))) {
              return path.resolve(dir);
            }
          }
        }
        return "";
      })();

  return { screenspotManifest, osworldgManifest, arenaRoot };
}

function runNodeChild(scriptPath, childArgs, childEnv) {
  const res = spawnSync(process.execPath, [scriptPath, ...childArgs], {
    cwd: REPO_ROOT,
    stdio: "inherit",
    env: childEnv,
  });
  if (res.error) {
    throw res.error;
  }
  if (res.status !== 0) {
    throw new Error(
      `Subprocess exited with code ${String(res.status)}: ${path.relative(REPO_ROOT, scriptPath)}`,
    );
  }
}

function readJsonIfExists(filePath) {
  if (!filePath || !existsSync(filePath)) return null;
  return JSON.parse(readFileSync(filePath, "utf8"));
}

function extractReportModel(report) {
  if (!report || typeof report !== "object") return "";
  if (typeof report.model === "string") return report.model;
  if (typeof report.summary?.model === "string") return report.summary.model;
  return "";
}

function assertReportMatches(
  { outFile: filePath, axPolicy: expectedAx },
  expectedModel,
  profile,
) {
  const existing = readJsonIfExists(filePath);
  if (!matchesPromptProfile(existing, profile)) {
    throw new Error(
      "Missing or mismatched desktop prompt profile in " +
        filePath +
        ". Use a distinct --tag or pass --force to overwrite.",
    );
  }
  if (expectedAx && existing.axPolicy !== expectedAx) {
    throw new Error(
      "Missing or mismatched AX policy in " +
        filePath +
        ". Use a distinct --tag or pass --force to overwrite.",
    );
  }
  const existingModel = extractReportModel(existing);
  if (existingModel !== expectedModel) {
    throw new Error(
      `Existing cached result ${filePath} was recorded for model "${existingModel}", not "${expectedModel}". Use a distinct --tag or pass --force to overwrite.`,
    );
  }
}

function buildRecordMap(report, type) {
  if (!report) return null;
  if (type === "capbench") {
    const map = {};
    for (const t of report.tasks || []) {
      if (t.id) map[t.id] = Boolean(t.passed);
    }
    return map;
  }
  if (type === "grounding") {
    const map = {};
    for (const r of report.records || []) {
      if (r.id) map[r.id] = Boolean(r.ok);
    }
    return map;
  }
  if (type === "arena") {
    const map = {};
    for (const t of report.tasks || []) {
      if (t.taskId) map[t.taskId] = t.passed === true;
    }
    return map;
  }
  return null;
}

export function formatSummaryMarkdown(summary) {
  const lines = [
    `# Linger Skydive Benchmark Summary — \`${summary.tag}\``,
    "",
    `- **Generated At**: ${summary.generated_at}`,
    `- **Host**: ${summary.host_machine}`,
    ...(summary.promptPolicy
      ? [
          `- **Prompt**: ${summary.promptPolicy} / ${summary.targetOs} / ${summary.coordinateSpace} / ${summary.systemPromptSha256}`,
        ]
      : []),
    `- **Model**: \`${summary.model}\` @ \`${summary.endpoint}\``,
    "",
    "| Suite | Score / Pass | Wilson 95% CI | Key Latency / Telemetry | Paired McNemar vs Baseline |",
    "| :--- | :---: | :---: | :--- | :--- |",
  ];
  for (const row of summary.rows) {
    lines.push(
      `| ${row.suite} | ${row.score} | ${row.ci} | ${row.telemetry} | ${row.mcnemar} |`,
    );
  }
  lines.push("");
  return lines.join("\n");
}

function webAxTelemetry(report) {
  if (report.axPolicy === "off") return "AX=off";
  const tasks = report.tasks.filter((t) => t.ax?.accepted > 0).length;
  const bound = report.tasks.reduce((n, t) => n + (t.ax?.bound ?? 0), 0);
  const rejected = report.tasks.reduce((n, t) => n + (t.ax?.rejected ?? 0), 0);
  const failures = report.tasks.reduce((n, t) => n + (t.ax?.failures ?? 0), 0);
  return `AX=${report.axPolicy}, tables in ${tasks}/${report.tasks.length} tasks, bound=${bound}, rejected=${rejected}, scan errors=${failures}`;
}

function summarizeResults(opts, endpoint, outFiles, profile) {
  const selected = new Set(opts.suites);
  const cb = selected.has("capbench")
    ? readJsonIfExists(outFiles.capbench)
    : null;
  const ss = selected.has("screenspot")
    ? readJsonIfExists(outFiles.screenspot)
    : null;
  const ow = selected.has("osworldg")
    ? readJsonIfExists(outFiles.osworldg)
    : null;
  const san = selected.has("sanity") ? readJsonIfExists(outFiles.sanity) : null;
  const ar = selected.has("arena") ? readJsonIfExists(outFiles.arena) : null;

  const cmpDir = opts.compareDir ? path.resolve(opts.compareDir) : "";
  const cmpTag = opts.compareTag || "";
  const cmpCb =
    cmpDir && cmpTag
      ? readJsonIfExists(path.join(cmpDir, `capbench-v01-${cmpTag}.json`))
      : null;
  const cmpSs =
    cmpDir && cmpTag
      ? readJsonIfExists(path.join(cmpDir, `screenspot-pro-100-${cmpTag}.json`))
      : null;
  const cmpOw =
    cmpDir && cmpTag
      ? readJsonIfExists(path.join(cmpDir, `osworldg-564-${cmpTag}.json`))
      : null;
  const cmpAr =
    cmpDir && cmpTag
      ? readJsonIfExists(
          path.join(cmpDir, `arena-13-${opts.arenaLang}-${cmpTag}.json`),
        )
      : null;

  const fmtMc = (ref, cur, type) => {
    if (!ref || !cur) return "—";
    if (!matchesPromptProfile(ref, profile))
      return "Skipped (different or unknown prompt)";
    if (type !== "grounding" && ref.axPolicy !== cur.axPolicy)
      return "Skipped (different or unknown AX policy)";
    const m = pairedMcNemarExact(
      buildRecordMap(ref, type),
      buildRecordMap(cur, type),
    );
    if (m.nPaired === 0) return "—";
    const sign = m.net >= 0 ? "+" : "";
    return `net ${sign}${m.net} (${m.refOnly}/${m.targetOnly}), p=${m.p < 0.001 ? m.p.toExponential(2) : m.p.toFixed(4)}`;
  };

  const rows = [];
  if (cb) {
    const ci =
      cb.wilson_95_ci || wilsonCi95(cb.overall_passed, cb.overall_total);
    rows.push({
      suite: "SkydiveCapBench v0.1 (17)",
      score: `${cb.overall_passed}/${cb.overall_total} (${cb.overall_pct}%)`,
      ci: `[${ci[0]}, ${ci[1]}]`,
      telemetry: `${webAxTelemetry(cb)}, P50=${cb.step_p50_ms}ms, multi_step=${cb.multi_step_wall_mean_s}s, parse=${cb.total_parse_errors}`,
      mcnemar: fmtMc(cmpCb, cb, "capbench"),
    });
  }
  if (ss) {
    const ov = ss.buckets?.overall || { correct: 0, total: 0, acc_pct: 0 };
    const ci = ss.wilson_95_ci || wilsonCi95(ov.correct, ov.total);
    rows.push({
      suite: `ScreenSpot-Pro 4K (${ov.total})`,
      score: `${ov.correct}/${ov.total} (${ov.acc_pct}%)`,
      ci: `[${ci[0]}, ${ci[1]}]`,
      telemetry: `P50=${ss.latency_ms?.p50}ms, avg=${ss.latency_ms?.avg}ms, icon=${ss.buckets?.icon?.acc_pct ?? "-"}%`,
      mcnemar: fmtMc(cmpSs, ss, "grounding"),
    });
  }
  if (ow) {
    const ov = ow.buckets?.overall || { correct: 0, total: 0, acc_pct: 0 };
    const ci = ow.wilson_95_ci || wilsonCi95(ov.correct, ov.total);
    rows.push({
      suite: `OSWorld-G Full (${ov.total})`,
      score: `${ov.correct}/${ov.total} (${ov.acc_pct}%)`,
      ci: `[${ci[0]}, ${ci[1]}]`,
      telemetry: `P50=${ow.latency_ms?.p50}ms, avg=${ow.latency_ms?.avg}ms, FG=${ow.buckets?.fine_grained_manipulation?.acc_pct ?? "-"}%, ref=${ow.buckets?.refusal?.acc_pct ?? "-"}%`,
      mcnemar: fmtMc(cmpOw, ow, "grounding"),
    });
  }
  if (san) {
    const ov = san.buckets?.overall || { correct: 0, total: 0, acc_pct: 0 };
    rows.push({
      suite: `OSWorld-G Sanity (${ov.total})`,
      score: `${ov.correct}/${ov.total} (${ov.acc_pct}%)`,
      ci: "—",
      telemetry: JSON.stringify(san.coordinate_sanity || []),
      mcnemar: "—",
    });
  }
  if (ar) {
    const s = ar.summary || {};
    const ci = wilsonCi95(s.passedTasks || 0, s.totalTasks || 0);
    const cachePct = Number(((s.avgCacheHitRatio || 0) * 100).toFixed(1));
    const ttftText =
      typeof s.avgTtftMs === "number" && Number.isFinite(s.avgTtftMs)
        ? `${Math.round(s.avgTtftMs)}ms`
        : "n/a";
    const durText =
      typeof s.avgDurationMs === "number" && Number.isFinite(s.avgDurationMs)
        ? `${Math.round(s.avgDurationMs)}ms`
        : "n/a";
    rows.push({
      suite: `Skydive-Arena (${s.totalTasks || 13}, ${opts.arenaLang}, ${opts.arenaMaxSteps}-step)`,
      score: `${Number((s.avgScore || 0).toFixed(1))} / 1000 (${s.passedTasks}/${s.totalTasks})`,
      ci: `[${ci[0]}, ${ci[1]}]`,
      telemetry: `${webAxTelemetry(ar)}, Cache=${cachePct}%, Parse=${s.totalParseErrors}, Slow=${s.totalSlowGearCalls}, TTFT=${ttftText}, Dur=${durText}`,
      mcnemar: fmtMc(cmpAr, ar, "arena"),
    });
  }

  return {
    ...profile,
    tag: opts.tag,
    generated_at: new Date().toISOString(),
    host_machine: hostDescriptor(),
    model: endpoint.model,
    endpoint: endpoint.safeEndpoint,
    out_files: outFiles,
    rows,
  };
}

function buildChildEnv(endpoint, pwEntry, chromeBin) {
  const childEnv = { ...process.env };
  // Never pass --base-url or --api-key via CLI argv; route through child env cleanly.
  if (endpoint.source === "byok") {
    // Let child runners (including arena-harness) read base_url, path, endpoint &
    // context_window cleanly from BYOK without ambient base URL env overrides.
    delete childEnv.OPENAI_BASE_URL;
    delete childEnv.SKYDIVE_BASE_URL;
  } else {
    childEnv.OPENAI_BASE_URL = endpoint.baseUrl;
    childEnv.SKYDIVE_BASE_URL = endpoint.baseUrl;
    delete childEnv.SKYDIVE_BYOK_CONFIG;
    delete childEnv.BYOK_PATH;
  }
  childEnv.OPENAI_MODEL = endpoint.model;
  childEnv.SKYDIVE_MODEL = endpoint.model;
  if (endpoint.apiKey) {
    childEnv.OPENAI_API_KEY = endpoint.apiKey;
    childEnv.SKYDIVE_API_KEY = endpoint.apiKey;
  }
  if (pwEntry) {
    childEnv.PLAYWRIGHT_MODULE_PATH = pwEntry;
  }
  if (chromeBin) {
    childEnv.PLAYWRIGHT_CHROMIUM_EXECUTABLE = chromeBin;
  }
  return childEnv;
}

async function main() {
  const opts = parseBenchArgs(process.argv.slice(2));
  if (opts.help) {
    printHelp();
    return;
  }

  const endpoint = resolveVlmEndpoint({
    byokPath: opts.byokPath,
    baseUrl: opts.baseUrl,
    model: opts.model,
    apiKey: opts.apiKey,
  });
  const datasets = resolveExternalDatasets(opts);
  const pwEntry = resolvePlaywrightEntryPath(opts.playwrightModule);
  const chromeBin = resolveChromiumExecutable(opts.chromiumExecutable);
  const outDir = path.resolve(opts.outDir);

  if (!opts.dryRun && !existsSync(opts.coreDist)) {
    throw new Error(
      `Missing compiled core dist at ${opts.coreDist}. Run \`pnpm build\` first.`,
    );
  }

  const outFiles = {
    capbench: path.join(outDir, `capbench-v01-${opts.tag}.json`),
    screenspot: path.join(outDir, `screenspot-pro-100-${opts.tag}.json`),
    osworldg: path.join(outDir, `osworldg-564-${opts.tag}.json`),
    sanity: path.join(outDir, `osworldg-sanity-3-${opts.tag}.json`),
    arena: path.join(outDir, `arena-13-${opts.arenaLang}-${opts.tag}.json`),
    arenaMd: path.join(outDir, `arena-13-${opts.arenaLang}-${opts.tag}.md`),
  };

  const childEnv = buildChildEnv(endpoint, pwEntry, chromeBin);
  const useByok = endpoint.source === "byok" && Boolean(endpoint.byokPath);
  const commonEndpointArgs = useByok
    ? [
        "--byok",
        endpoint.byokPath,
        ...(endpoint.modelOverridden ? ["--model", endpoint.model] : []),
      ]
    : ["--model", endpoint.model];

  const arenaEndpointArgs = useByok
    ? [
        "--byok-config",
        endpoint.byokPath,
        ...(endpoint.modelOverridden ? ["--model", endpoint.model] : []),
      ]
    : ["--model", endpoint.model];

  const plan = [];
  const missing = [];

  for (const suite of opts.suites) {
    if (suite === "capbench") {
      plan.push({
        suite,
        outFile: outFiles.capbench,
        script: path.join(REPO_ROOT, "benchmarks", "capbench", "run.mjs"),
        args: [
          ...commonEndpointArgs,
          "--core-dist",
          opts.coreDist,
          "--target-os",
          opts.targetOs,
          "--out",
          outFiles.capbench,
        ],
      });
    } else if (suite === "screenspot") {
      if (!datasets.screenspotManifest) {
        missing.push(
          "screenspot (expected manifests/screenspot_pro_100/manifest.json under --data-dir or --screenspot-manifest)",
        );
        continue;
      }
      plan.push({
        suite,
        outFile: outFiles.screenspot,
        script: path.join(
          REPO_ROOT,
          "benchmarks",
          "grounding",
          "run-live-uds.mjs",
        ),
        args: [
          ...commonEndpointArgs,
          "--suite",
          "screenspot_pro_4k_97",
          "--manifest",
          datasets.screenspotManifest,
          "--core-dist",
          opts.coreDist,
          "--target-os",
          opts.targetOs,
          "--out",
          outFiles.screenspot,
        ],
      });
    } else if (suite === "osworldg" || suite === "sanity") {
      if (!datasets.osworldgManifest) {
        missing.push(
          `${suite} (expected manifests/osworldg_564/manifest.json under --data-dir or --osworldg-manifest)`,
        );
        continue;
      }
      const outFile = suite === "sanity" ? outFiles.sanity : outFiles.osworldg;
      plan.push({
        suite,
        outFile,
        script: path.join(
          REPO_ROOT,
          "benchmarks",
          "grounding",
          "run-live-uds.mjs",
        ),
        args: [
          ...commonEndpointArgs,
          "--suite",
          suite === "sanity" ? "osworld_g_sanity_3" : "osworld_g_full_564",
          "--manifest",
          datasets.osworldgManifest,
          ...(suite === "sanity" ? ["--ids", SANITY_IDS] : []),
          "--core-dist",
          opts.coreDist,
          "--target-os",
          opts.targetOs,
          "--out",
          outFile,
        ],
      });
    } else if (suite === "arena") {
      if (!datasets.arenaRoot) {
        missing.push(
          "arena (expected skydive-arena/ under --data-dir or --arena-root / ARENA_ROOT)",
        );
        continue;
      }
      plan.push({
        suite,
        outFile: outFiles.arena,
        script: path.join(
          REPO_ROOT,
          "benchmarks",
          "arena-harness",
          "src",
          "cli.mjs",
        ),
        args: [
          "--mode",
          "live-eval",
          "--audio-mode",
          "acoustic-live",
          ...arenaEndpointArgs,
          "--arena-root",
          datasets.arenaRoot,
          "--lang",
          opts.arenaLang,
          "--seed",
          opts.arenaSeed,
          "--max-steps",
          String(opts.arenaMaxSteps),
          "--task-timeout-ms",
          String(opts.arenaTaskTimeoutMs),
          "--step-timeout-ms",
          String(opts.arenaStepTimeoutMs),
          ...(opts.arenaTasks ? ["--tasks", opts.arenaTasks] : []),
          "--out-json",
          outFiles.arena,
          "--out-md",
          outFiles.arenaMd,
        ],
      });
    }
  }

  for (const step of plan) {
    if (step.suite === "capbench" || step.suite === "arena") {
      step.args.push("--ax", opts.ax);
    }
  }
  if (opts.trace) for (const step of plan) step.args.push("--trace");

  console.log(
    `=== Linger Skydive Benchmark Orchestrator | tag=${opts.tag} | suites=${opts.suites.join(",")} ===`,
  );
  console.log(
    `Host: ${hostDescriptor()} | Model: ${endpoint.model} @ ${endpoint.safeEndpoint} (source=${endpoint.source})`,
  );
  console.log(
    `Playwright: ${pwEntry || "(not found)"} | Chromium: ${chromeBin || "(Playwright bundled)"}`,
  );
  console.log(`Output dir: ${outDir}`);

  if (missing.length > 0) {
    const msg = `Missing external dataset(s):\n  - ${missing.join("\n  - ")}`;
    if (opts.skipMissingDatasets || opts.dryRun) {
      console.warn(`[bench] WARNING: ${msg}`);
    } else {
      throw new Error(
        `${msg}\nPass --data-dir <dir>, explicit manifest/arena flags, --only capbench (zero external data), or --skip-missing-datasets.`,
      );
    }
  }

  if (opts.dryRun) {
    console.log("\n[dry-run] Planned execution order:");
    for (const step of plan) {
      console.log(
        `  - ${step.suite}: node ${path.relative(REPO_ROOT, step.script)} ${step.args.join(" ")}`,
      );
    }
    return;
  }

  // Arena imports the repository build and uses the local platform. Do not
  // silently combine that with a different core/OS selected for other suites.
  if (
    plan.some((step) => step.suite === "arena") &&
    (path.resolve(opts.coreDist) !== path.resolve(DEFAULT_CORE_DIST) ||
      opts.targetOs !== defaultTargetOs())
  ) {
    throw new Error(
      "Arena requires the local platform and repository core build. Use the same checkout and target OS for all suites.",
    );
  }
  const core = await import(pathToFileURL(path.resolve(opts.coreDist)).href);
  const profile = desktopPromptProfile(core, opts.targetOs, endpoint);
  for (const step of plan) {
    if (step.suite === "capbench" || step.suite === "arena")
      step.axPolicy = axPolicy(
        opts.ax,
        opts.targetOs,
        core.resolveLiveParams(),
      );
  }
  if (!opts.force) {
    for (const step of plan) {
      if (existsSync(step.outFile))
        assertReportMatches(step, endpoint.model, profile);
    }
  }
  mkdirSync(outDir, { recursive: true });

  for (let i = 0; i < plan.length; i += 1) {
    const step = plan[i];
    console.log(
      `\n=== [${i + 1}/${plan.length}] ${step.suite} — ${opts.tag} ===`,
    );
    if (!opts.force && existsSync(step.outFile)) {
      console.log(`Skip existing ${step.outFile} (pass --force to re-run)`);
      continue;
    }
    runNodeChild(step.script, step.args, childEnv);
    assertReportMatches(step, endpoint.model, profile);
  }

  const summary = summarizeResults(
    { ...opts, suites: plan.map((step) => step.suite) },
    endpoint,
    outFiles,
    profile,
  );
  const summaryJsonPath = path.join(outDir, `summary-${opts.tag}.json`);
  const summaryMdPath = path.join(outDir, `summary-${opts.tag}.md`);
  const md = formatSummaryMarkdown(summary);
  writeFileSync(summaryJsonPath, JSON.stringify(summary, null, 2));
  writeFileSync(summaryMdPath, md);

  console.log("\n" + md);
  console.log(`Saved summary JSON: ${summaryJsonPath}`);
  console.log(`Saved summary MD:   ${summaryMdPath}`);
}

const isDirectRun =
  process.argv[1] !== undefined &&
  path.resolve(process.argv[1]) === fileURLToPath(import.meta.url);

if (isDirectRun) {
  try {
    await main();
  } catch (err) {
    console.error(
      `[bench] ${err instanceof Error ? err.message : String(err)}`,
    );
    process.exit(1);
  }
}
