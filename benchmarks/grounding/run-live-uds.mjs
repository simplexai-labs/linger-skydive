#!/usr/bin/env node
/**
 * Machine-agnostic full-pipeline grounding evaluator for OSWorld-G Full-564
 * and ScreenSpot-Pro 4K (97) via `LiveSkydiveHost` + UDS / Windows Named Pipe.
 *
 * Exercises the complete production `LiveLoop` stack: native-resolution frame
 * transport, red-crosshair feedback, Stage-2 1:1 ROI zoom (`computer.inspect.request`),
 * 4K 2x2 quadrant rescue, and official bbox / polygon / refusal scoring.
 */

import { existsSync, mkdirSync, rmSync, writeFileSync } from "node:fs";

import path from "node:path";
import { createTraceWriter } from "../shared/trace.mjs";
import { fileURLToPath, pathToFileURL } from "node:url";
import {
  DEFAULT_CORE_DIST,
  assertDesktopSystemPrompt,
  unavailableShell,
  desktopPromptProfile,
  clamp,
  clampRoiRect,
  defaultTargetOs,
  hostDescriptor,
  loadGroundingManifest,
  loadItemJpegBuffer,
  makeSocketTempDir,
  median,
  officialGroundingScore,
  resolveVlmEndpoint,
  validateTargetOs,
  wilsonCi95,
} from "../shared/runtime-config.mjs";

let cachedJpegCodec;
async function loadJpegCodec(coreDist = DEFAULT_CORE_DIST) {
  const codecPath = path.join(
    path.dirname(path.resolve(coreDist)),
    "live",
    "jpeg-codec.js",
  );
  if (cachedJpegCodec?.path === codecPath) return cachedJpegCodec.mod;
  const mod = await import(pathToFileURL(codecPath).href);
  cachedJpegCodec = { path: codecPath, mod };
  return mod;
}

const SANITY_REFERENCES = Object.freeze({
  "0FOB4CLBT2-0": [1430, 344],
  "0FOB4CLBT2-1": [1144, 528],
  "0FOB4CLBT2-2": [472, 448],
});

const activeTempDirs = new Set();
let signalCleanupInstalled = false;

function installSignalCleanup() {
  if (signalCleanupInstalled) return;
  signalCleanupInstalled = true;
  const onSignal = (sig) => {
    for (const dir of [...activeTempDirs]) {
      try {
        rmSync(dir, { recursive: true, force: true });
      } catch {
        // best-effort cleanup
      }
      activeTempDirs.delete(dir);
    }
    process.exit(sig === "SIGINT" ? 130 : 143);
  };
  process.once("SIGINT", () => onSignal("SIGINT"));
  process.once("SIGTERM", () => onSignal("SIGTERM"));
}

function scrubSecretText(text, secret) {
  let out = String(text || "");
  if (secret) {
    out = out.split(secret).join("[REDACTED]");
  }
  return out.replace(/\/\/[^/\s]*@/g, "//");
}

function printHelp() {
  console.log(`Linger Skydive Full-Pipeline Grounding Evaluator (LiveSkydiveHost + IPC)

Usage:
  node benchmarks/grounding/run-live-uds.mjs --manifest <path> --out <path> [options]

Options:
  --manifest <path>             Ground-truth manifest (.json or .jsonl) [required]
  --out <path>                  Output JSON report path [required]
  --suite <name>                Override suite name stored in JSON report
  --byok <path>                 BYOK v2 JSON path (or SKYDIVE_BYOK_CONFIG / BYOK_PATH)
  --base-url <url>              OpenAI-compatible VLM base URL (or OPENAI_BASE_URL)
  --model <id>                  VLM model identifier (or OPENAI_MODEL)
  --api-key <key>               VLM API key (prefer OPENAI_API_KEY env var)
  --ids <id1,id2,...>           Run only specific item IDs (e.g. 3-sample coordinate sanity)
  --limit <N>                   Run only the first N items
  --frame-max-edge <N>          Optional LiveParams.frameMaxEdge override
  --core-dist <path>            Path to packages/core/dist/index.js
  --target-os <macos|windows|linux>  Override LiveSkydiveHost targetOs
  --trace                       Write a private per-attempt trace alongside the JSON report
  -h, --help                    Show this help
`);
}

function parseCliArgs(argv) {
  const opts = {
    manifestPath: "",
    outPath: "",
    suiteName: "",
    byokPath: "",
    baseUrl: "",
    model: "",
    apiKey: "",
    ids: null,
    limit: 0,
    frameMaxEdge: 0,
    coreDist: process.env.CORE_DIST || DEFAULT_CORE_DIST,
    targetOs: defaultTargetOs(),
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
  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i];
    switch (arg) {
      case "--trace":
        opts.trace = true;
        break;
      case "-h":
      case "--help":
        opts.help = true;
        break;
      case "--manifest":
        opts.manifestPath = requireVal(arg, i);
        i += 1;
        break;
      case "--out":
        opts.outPath = requireVal(arg, i);
        i += 1;
        break;
      case "--suite":
        opts.suiteName = requireVal(arg, i);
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
      case "--ids":
        opts.ids = new Set(
          requireVal(arg, i)
            .split(",")
            .map((s) => s.trim())
            .filter(Boolean),
        );
        i += 1;
        break;
      case "--limit": {
        const parsed = Number.parseInt(requireVal(arg, i), 10);
        if (!Number.isInteger(parsed) || parsed < 1) {
          throw new Error(`Invalid --limit value`);
        }
        opts.limit = parsed;
        i += 1;
        break;
      }
      case "--frame-max-edge": {
        const parsed = Number.parseInt(requireVal(arg, i), 10);
        if (!Number.isInteger(parsed) || parsed < 0) {
          throw new Error(`Invalid --frame-max-edge value`);
        }
        opts.frameMaxEdge = parsed;
        i += 1;
        break;
      }
      case "--core-dist":
        opts.coreDist = requireVal(arg, i);
        i += 1;
        break;
      case "--target-os":
        opts.targetOs = requireVal(arg, i);
        i += 1;
        break;
      case "--backend":
        // Accepted for backward compatibility (`linger-uds` is the sole backend).
        requireVal(arg, i);
        i += 1;
        break;
      default:
        throw new Error(`Unknown option: ${arg}`);
    }
  }
  opts.targetOs = validateTargetOs(opts.targetOs);
  return opts;
}

export async function runItemLiveUds(item, manifestPath, ctx) {
  const {
    core: {
      LiveSkydiveHost,
      SkydiveControlClient,
      BINARY_KIND_JPEG,
      BINARY_KIND_ROI_JPEG,
      DEFAULT_HOST_CAPABILITIES,
    },
    endpoint,
    frameMaxEdge,
    targetOs,
  } = ctx;

  const jpegBuf = loadItemJpegBuffer(manifestPath, item);
  const jpegCodec = ctx.jpegCodec ?? (await loadJpegCodec(ctx.coreDist));
  const W = item.origW;
  const H = item.origH;
  const t0 = performance.now();

  let socketDir;
  let host;
  let companion;
  let point = null;
  let clicks = 0;
  const actions = [];
  let ttfaMs = null;
  let seq = 0;
  let exclusionEpoch = 0;
  let cursorX = Math.round(W / 2);
  let cursorY = Math.round(H / 2);
  let captureMonotonicMs = Math.max(100, Math.round(performance.now()));

  const nextCaptureMono = () => {
    captureMonotonicMs = Math.max(
      captureMonotonicMs + 16,
      Math.round(performance.now()),
    );
    return captureMonotonicMs;
  };

  try {
    socketDir = makeSocketTempDir("grd-");
    activeTempDirs.add(socketDir);

    host = new LiveSkydiveHost({
      baseDir: socketDir,
      dbPath: ":memory:",
      targetOs,
      // Strict headless isolation: never open real host apps or capture the physical desktop.
      enableHostDirectOpen: false,
      enableLocalScreenCaptureFallback: false,
      voiceIntent: false,
      settings: {
        mode: "drive",
        provider: "openai-compatible",
        modelName: endpoint.model,
        coordinateSpace: endpoint.coordinateSpace,
        baseUrl: endpoint.safeEndpoint,
        supportsVision: true,
        spokenRepliesEnabled: false,
      },
      modelConfigResolver: () => ({
        provider: "openai-compatible",
        model: endpoint.model,
        baseUrl: endpoint.baseUrl,
        apiKey: endpoint.apiKey,
        supportsVision: true,
      }),
      shellRunner: unavailableShell,
      params: {
        executionStepLimit: 3,
        ...(frameMaxEdge > 0 ? { frameMaxEdge } : {}),
      },
    });
    ctx.trace?.attach(host);
    await host.start();
    assertDesktopSystemPrompt(host, ctx.profile);

    companion = new SkydiveControlClient({
      socketPath: host.socketPath,
      authToken: host.authToken,
      capabilities: [
        "vision",
        "ink",
        "settings",
        "permissions",
        ...DEFAULT_HOST_CAPABILITIES.filter((cap) => !cap.startsWith("ax")),
      ],
    });

    const pushFrame = (requestId) => {
      if (!companion?.isConnected) return;
      seq += 1;
      const mono = nextCaptureMono();
      const meta = {
        seq,
        frame_gen: 1,
        exclusion_epoch: exclusionEpoch,
        display_id: 1,
        width: W,
        height: H,
        scale: 1,
        active_display_rect: [0, 0, W, H],
        displays: [
          {
            display_id: 1,
            rect: [0, 0, W, H],
            x: 0,
            y: 0,
            width: W,
            height: H,
            scale: 1,
            is_active: true,
            is_primary: true,
          },
        ],
        cursor: { x: cursorX, y: cursorY },
        capture_monotonic_ms: mono,
        frontmost_app: "Desktop",
        frontmost_bundle_id: "com.apple.finder",
        ...(requestId ? { request_id: requestId } : {}),
      };
      companion.sendJson("media.frame.meta", meta);
      companion.sendBinary(BINARY_KIND_JPEG, Date.now(), seq, jpegBuf);
    };

    let resolveSessionCreated;
    const sessionCreatedPromise = new Promise((r) => {
      resolveSessionCreated = r;
    });

    companion.on("message", (msg) => {
      if (msg.type === "session.created") {
        exclusionEpoch = msg.data?.exclusion_epoch ?? 0;
        resolveSessionCreated?.();
        return;
      }
      if (msg.type === "ui.excluded_windows") {
        exclusionEpoch = msg.data?.exclusion_epoch ?? exclusionEpoch;
        return;
      }
      if (msg.type === "confirm.request") {
        ctx.trace?.add("device.confirm", { approved: true });
        companion.sendJson("confirm.response", {
          confirm_id: msg.data.confirm_id,
          cmd_id: msg.data.cmd_id,
          check_id: msg.data.check_id,
          approved: true,
          source: "tab",
          ...(msg.data.session_id && msg.data.turn_id && msg.data.action_id
            ? {
                session_id: msg.data.session_id,
                turn_id: msg.data.turn_id,
                action_id: msg.data.action_id,
              }
            : {}),
        });
        return;
      }
      if (msg.type === "computer.inspect.request") {
        ctx.trace?.add("device.inspect", { rect: msg.data?.rect });
        const roi = msg.data?.rect;
        if (Array.isArray(roi) && roi.length === 4 && companion.isConnected) {
          try {
            const decoded = jpegCodec.decode(jpegBuf);
            const { rx, ry, rw, rh } = clampRoiRect(
              roi,
              decoded.width,
              decoded.height,
            );
            const cropped = new Uint8Array(rw * rh * 4);
            for (let row = 0; row < rh; row += 1) {
              const sOff = ((ry + row) * decoded.width + rx) * 4;
              cropped.set(
                decoded.data.subarray(sOff, sOff + rw * 4),
                row * rw * 4,
              );
            }
            const roiJpeg = jpegCodec.encode(
              { data: cropped, width: rw, height: rh },
              88,
            ).data;
            seq += 1;
            const mono = nextCaptureMono();
            companion.sendJson("media.frame.meta", {
              seq,
              frame_gen: 1,
              exclusion_epoch: exclusionEpoch,
              display_id: 1,
              width: rw,
              height: rh,
              scale: 1,
              active_display_rect: [0, 0, W, H],
              displays: [
                {
                  display_id: 1,
                  rect: [0, 0, W, H],
                  scale: 1,
                  is_active: true,
                },
              ],
              cursor: { x: cursorX, y: cursorY },
              capture_monotonic_ms: mono,
              roi_rect: [rx, ry, rw, rh],
              roi_native_1x: true,
              tile_budget_tier: "inspect",
              ...(msg.data?.request_id
                ? { request_id: msg.data.request_id }
                : {}),
            });
            companion.sendBinary(
              BINARY_KIND_ROI_JPEG,
              Date.now(),
              seq,
              roiJpeg,
            );
            return;
          } catch {
            // fall through to full-frame push
          }
        }
        pushFrame(msg.data?.request_id);
        return;
      }
      if (msg.type === "computer.commands") {
        ctx.trace?.device(msg.data);
        const cmds = msg.data?.cmds || [];
        const isReleaseAll =
          cmds.length === 1 &&
          cmds[0]?.verb === "release" &&
          cmds[0]?.args?.[0] === "all";
        for (const c of cmds) {
          if (c.verb === "release" && c.args?.[0] === "all") continue;
          actions.push(`${c.verb}(${(c.args || []).slice(0, 2).join(",")})`);
          if (["click", "double", "drag", "move"].includes(c.verb)) {
            const x = clamp(
              Math.round(Number(c.target?.x ?? c.from?.x ?? c.args?.[0] ?? -1)),
              0,
              W - 1,
            );
            const y = clamp(
              Math.round(Number(c.target?.y ?? c.from?.y ?? c.args?.[1] ?? -1)),
              0,
              H - 1,
            );
            cursorX = x;
            cursorY = y;
            if (ttfaMs === null) ttfaMs = Math.round(performance.now() - t0);
            if (
              c.verb === "click" ||
              c.verb === "double" ||
              c.verb === "drag"
            ) {
              if (clicks === 0) {
                point = [x, y];
              }
              clicks += 1;
            }
          }
        }
        if (companion.isConnected) {
          companion.sendJson("computer.command.results", {
            cmd_id: msg.data.cmd_id,
            ok: true,
            status: "succeeded",
            code: "ok",
          });
          ctx.trace?.add("device.receipt", {
            cmdId: msg.data.cmd_id,
            ok: true,
            simulated: true,
          });
          if (!isReleaseAll) {
            pushFrame();
          }
        }
        if (!isReleaseAll && clicks >= 1) {
          ctx.trace?.add("runner.stop", {
            reason: "first_scoring_action",
            point,
          });
          void host?.stopSession("user_stop");
        }
      }
    });

    await companion.connect(true);
    await Promise.race([
      sessionCreatedPromise,
      new Promise((r) => setTimeout(r, 1500)),
    ]);
    companion.sendJson("permissions.status", {
      screen_recording: "granted",
      accessibility: "granted",
      microphone: "not_determined",
      relaunch_required: false,
    });
    const frameOnce = new Promise((r) => host.once("frame", () => r()));
    pushFrame();
    await Promise.race([frameOnce, new Promise((r) => setTimeout(r, 400))]);

    ctx.trace?.beginTurn(item.instruction, 3);
    const turnRes = await host.runTurn(item.instruction, {
      mode: "drive",
    });
    ctx.trace?.endTurn(turnRes);
    const parseErrors = turnRes?.parseErrors?.length ?? 0;
    const turnOk = Boolean(turnRes?.ok);
    const turnError = turnRes?.error
      ? scrubSecretText(turnRes.error, endpoint.apiKey).slice(0, 160)
      : null;
    // Only explicit, error-free `done` completions with 0 clicks count as a valid abstention/refusal.
    const abstained =
      clicks === 0 &&
      turnOk &&
      turnRes?.status === "completed" &&
      Boolean(turnRes?.doneSummary) &&
      parseErrors === 0;

    const snap = host?.getFullDuplexRuntimeSnapshot?.();
    const fastStages = snap?.fastTtft?.stages;
    const fastStagesP50 = fastStages
      ? Object.fromEntries(
          Object.entries(fastStages)
            .filter(([, v]) => v && typeof v.p50Ms === "number")
            .map(([k, v]) => [k, v.p50Ms]),
        )
      : undefined;

    return {
      point: clicks > 0 ? point : null,
      clicks,
      actions,
      ttfa_ms: ttfaMs,
      fast_ttft_ms: snap?.fastTtft?.all?.p50Ms ?? null,
      ...(fastStagesP50 && Object.keys(fastStagesP50).length > 0
        ? { fast_stages_p50_ms: fastStagesP50 }
        : {}),
      elapsed_ms: Number((performance.now() - t0).toFixed(1)),
      turn_ok: turnOk,
      abstained,
      parse_errors: parseErrors,
      error: turnError,
    };
  } finally {
    try {
      await host?.stopSession("user_stop");
    } catch {
      // ignore teardown errors
    }
    try {
      companion?.close();
    } catch {
      // ignore teardown errors
    }
    try {
      await host?.stop();
    } catch {
      // ignore teardown errors
    }
    if (socketDir) {
      activeTempDirs.delete(socketDir);
      try {
        rmSync(socketDir, { recursive: true, force: true });
      } catch {
        // ignore cleanup errors
      }
    }
  }
}

async function main() {
  const opts = parseCliArgs(process.argv.slice(2));
  if (opts.help) {
    printHelp();
    return;
  }
  if (!opts.manifestPath) {
    throw new Error("Missing required --manifest <path>");
  }
  if (!opts.outPath) {
    throw new Error("Missing required --out <path>");
  }
  if (!existsSync(opts.coreDist)) {
    throw new Error(
      `Missing compiled core module at ${opts.coreDist}. Run \`pnpm build\` first.`,
    );
  }

  const endpoint = resolveVlmEndpoint({
    byokPath: opts.byokPath,
    baseUrl: opts.baseUrl,
    model: opts.model,
    apiKey: opts.apiKey,
  });
  const manifest = loadGroundingManifest(opts.manifestPath);
  let items = manifest.items;
  if (opts.ids) {
    items = items.filter((item) => opts.ids.has(item.id));
  }
  if (opts.limit > 0) {
    items = items.slice(0, opts.limit);
  }
  if (items.length === 0) {
    throw new Error("No grounding items matched the manifest / filter.");
  }

  const core = await import(pathToFileURL(path.resolve(opts.coreDist)).href);
  const profile = desktopPromptProfile(core, opts.targetOs, endpoint);
  const traces = opts.trace
    ? createTraceWriter(
        opts.outPath,
        opts.suiteName || manifest.suite,
        { ...profile, model: endpoint.model },
        [endpoint.apiKey],
      )
    : undefined;
  const ctx = {
    core,
    coreDist: opts.coreDist,
    profile,
    endpoint,
    frameMaxEdge: opts.frameMaxEdge,
    targetOs: opts.targetOs,
  };

  installSignalCleanup();

  console.log(
    `Running Grounding (${opts.suiteName || manifest.suite}, ${items.length} items) via Linger Skydive (LiveSkydiveHost + IPC)`,
  );
  console.log(
    `Host: ${hostDescriptor()} | Model: ${endpoint.model} @ ${endpoint.safeEndpoint}`,
  );

  const bucketHits = Object.create(null);
  bucketHits.overall = [];
  bucketHits.overall_grounding = [];
  const lats = [];
  const records = [];
  let totalErrors = 0;

  for (let i = 0; i < items.length; i += 1) {
    const item = items[i];
    let trace = traces?.start(item.id);
    const runAttempt = () => {
      if (!trace) return runItemLiveUds(item, manifest.manifestPath, ctx);
      return runItemLiveUds(item, manifest.manifestPath, {
        ...ctx,
        trace,
      }).catch((error) => {
        trace?.finish({
          status: "exception",
          error: error instanceof Error ? error.message : String(error),
        });
        throw error;
      });
    };
    let res = await runAttempt();
    // Label-blind transient retry: retry once only on transport/turn errors with 0 clicks.
    if (
      !res.turn_ok &&
      res.clicks === 0 &&
      Boolean(res.error) &&
      res.error !== "empty_request"
    ) {
      trace?.finish({ status: "retried", error: res.error });
      await new Promise((r) => setTimeout(r, 1500));
      trace = traces?.start(item.id, 2);
      res = await runAttempt();
    }
    if (res.error) totalErrors += 1;
    const ok = officialGroundingScore(res.point, item, {
      abstained: res.abstained,
    });
    // Answer fields only enter the sidecar after the official score is final.
    trace?.finish({
      status: "scored",
      ok,
      point: res.point,
      clicks: res.clicks,
      abstained: res.abstained,
      turnOk: res.turn_ok,
      error: res.error,
      parseErrors: res.parse_errors,
      boxType: item.box_type,
      box: item.box_coordinates,
      reason: ok
        ? "passed"
        : item.box_type === "refusal"
          ? res.point
            ? "unexpected_action"
            : "invalid_abstention"
          : res.point
            ? "outside_target"
            : res.actions.length
              ? "unscored_action"
              : res.error || "no_device_action",
    });
    bucketHits.overall.push(ok);
    if (item.box_type !== "refusal") {
      bucketHits.overall_grounding.push(ok);
    }
    for (const b of item.buckets || []) {
      if (!Object.prototype.hasOwnProperty.call(bucketHits, b)) {
        bucketHits[b] = [];
      }
      bucketHits[b].push(ok);
    }
    if (res.elapsed_ms > 0) lats.push(res.elapsed_ms);
    records.push({
      id: item.id,
      box_type: item.box_type,
      buckets: item.buckets || [],
      ok,
      point: res.point,
      clicks: res.clicks,
      abstained: res.abstained,
      parse_errors: res.parse_errors,
      ...(res.error ? { error: res.error } : {}),
      actions: res.actions,
      ttfa_ms: res.ttfa_ms,
      ...(res.fast_ttft_ms !== null && res.fast_ttft_ms !== undefined
        ? { fast_ttft_ms: res.fast_ttft_ms }
        : {}),
      ...(res.fast_stages_p50_ms
        ? { fast_stages_p50_ms: res.fast_stages_p50_ms }
        : {}),
      elapsed_ms: res.elapsed_ms,
    });
    if ((i + 1) % 10 === 0 || i + 1 === items.length) {
      const acc = (
        (100 * bucketHits.overall.filter(Boolean).length) /
        bucketHits.overall.length
      ).toFixed(1);
      console.log(
        `  [${i + 1}/${items.length}] overall=${acc}% | p50=${median(lats).toFixed(1)}ms`,
      );
    }
  }

  const bucketsSummary = {};
  for (const [k, arr] of Object.entries(bucketHits).sort(([a], [b]) =>
    a.localeCompare(b),
  )) {
    const c = arr.filter(Boolean).length;
    bucketsSummary[k] = {
      correct: c,
      total: arr.length,
      acc_pct: Number(((100 * c) / Math.max(1, arr.length)).toFixed(1)),
    };
  }

  const sanityRows = records.filter((r) =>
    Object.prototype.hasOwnProperty.call(SANITY_REFERENCES, r.id),
  );
  const coordinateSanity =
    sanityRows.length > 0
      ? sanityRows.map((r) => ({
          id: r.id,
          ok: r.ok,
          point: r.point,
          reference: SANITY_REFERENCES[r.id],
        }))
      : undefined;

  const fastTtfts = records
    .map((r) => r.fast_ttft_ms)
    .filter((x) => typeof x === "number" && Number.isFinite(x) && x >= 0);
  const stageBuckets = Object.create(null);
  for (const r of records) {
    if (!r.fast_stages_p50_ms) continue;
    for (const [k, v] of Object.entries(r.fast_stages_p50_ms)) {
      if (typeof v === "number" && Number.isFinite(v) && v >= 0) {
        (stageBuckets[k] ??= []).push(v);
      }
    }
  }
  const fastStagesP50 = Object.fromEntries(
    Object.entries(stageBuckets).map(([k, arr]) => [
      k,
      Number(median(arr).toFixed(1)),
    ]),
  );

  const overall = bucketsSummary.overall;
  const report = {
    ...profile,
    suite: opts.suiteName || manifest.suite,
    backend: "linger-uds",
    host_machine: hostDescriptor(),
    model: endpoint.model,
    endpoint: endpoint.safeEndpoint,
    seed: manifest.seed,
    samples: items.length,
    total_errors: totalErrors,
    timestamp_utc: new Date().toISOString(),
    wilson_95_ci: wilsonCi95(overall.correct, overall.total),
    buckets: bucketsSummary,
    latency_ms: {
      p50: Number(median(lats).toFixed(1)),
      avg: Number(
        (lats.reduce((a, b) => a + b, 0) / Math.max(1, lats.length)).toFixed(1),
      ),
      ...(fastTtfts.length > 0
        ? {
            fast_ttft_p50: Number(median(fastTtfts).toFixed(1)),
            fast_ttft_avg: Number(
              (
                fastTtfts.reduce((a, b) => a + b, 0) /
                Math.max(1, fastTtfts.length)
              ).toFixed(1),
            ),
          }
        : {}),
      ...(Object.keys(fastStagesP50).length > 0
        ? { fast_stages_p50: fastStagesP50 }
        : {}),
    },
    ...(coordinateSanity ? { coordinate_sanity: coordinateSanity } : {}),
    records,
  };

  const resolvedOut = path.resolve(opts.outPath);
  mkdirSync(path.dirname(resolvedOut), { recursive: true });
  writeFileSync(resolvedOut, JSON.stringify(report, null, 2));

  console.log("\n=== LINGER SKYDIVE GROUNDING SUMMARY ===");
  console.log(
    JSON.stringify(
      {
        suite: report.suite,
        backend: report.backend,
        wilson_95_ci: report.wilson_95_ci,
        total_errors: report.total_errors,
        buckets: bucketsSummary,
        latency_ms: report.latency_ms,
        ...(coordinateSanity ? { coordinate_sanity: coordinateSanity } : {}),
      },
      null,
      2,
    ),
  );
  if (coordinateSanity) {
    const anyBad = coordinateSanity.some((s) => !s.ok);
    if (anyBad) {
      console.warn(
        "[grounding] WARNING: 3-sample coordinate sanity check detected a miss — check norm1000 Y-scaling!",
      );
    }
  }
  console.log(`Saved report to ${resolvedOut}`);
}

const isDirectRun =
  process.argv[1] !== undefined &&
  path.resolve(process.argv[1]) === fileURLToPath(import.meta.url);

if (isDirectRun) {
  main().catch((err) => {
    console.error(
      `[grounding] ${err instanceof Error ? err.message : String(err)}`,
    );
    process.exit(1);
  });
}
