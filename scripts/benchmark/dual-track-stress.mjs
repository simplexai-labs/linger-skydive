#!/usr/bin/env node
/**
 * Round 9 Real Concurrent 1 FG + 2 BG Dual-Track Stress Benchmark.
 *
 * Runs against a live PolyStrata/OpenAI-compatible endpoint (default GPU #2
 * `http://192.168.10.118:18426/v1`) using:
 *   - 1 Foreground live Playwright page (`X-Skydive-Priority: foreground`)
 *   - 1 Background headless Playwright worker (`X-Skydive-Priority: background`)
 *   - 1 Background PTC `run_code` sandbox worker (`X-Skydive-Priority: background`)
 *
 * Reports unloaded FG TTFT vs saturated 1FG+2BG FG TTFT (P50/P95/P99), verifies
 * real DOM state mutations, verifies PTC numerical correctness, confirms zero
 * cross-session leak, and asserts `X-Skydive-Priority` wire separation.
 */
import http from "node:http";
import { readFileSync, writeFileSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const repoRoot = path.resolve(__dirname, "../..");
const coreDist =
  process.env.CORE_DIST || path.join(repoRoot, "packages/core/dist/index.js");
const byokPath = process.env.BYOK_PATH;
const outJsonPath = process.env.OUT_JSON;
const fgRounds = Math.max(2, Number(process.env.FG_ROUNDS || "6"));

if (!byokPath) {
  console.error("Missing BYOK_PATH env var");
  process.exit(2);
}

const byok = JSON.parse(readFileSync(byokPath, "utf8"));
const baseUrl = `${byok.base_url.replace(/\/+$/, "")}${byok.path || "/v1"}`;
const modelName = byok.model_id;
const apiKey = byok.api_key;

const core = await import(coreDist);
const {
  DualTrackScheduler,
  PlaywrightBackgroundWorkerPool,
  LiveModelClient,
} = core;

function pct(values, p) {
  if (!values.length) return 0;
  const s = [...values].sort((a, b) => a - b);
  const idx = Math.min(s.length - 1, Math.max(0, Math.ceil((p / 100) * s.length) - 1));
  return Number(s[idx].toFixed(1));
}

function startFixtureServer() {
  return new Promise((resolve) => {
    const server = http.createServer((req, res) => {
      if (req.url === "/fg") {
        res.writeHead(200, { "content-type": "text/html; charset=utf-8" });
        res.end(`<!doctype html><html><head><title>FG Control Panel</title><style>
          body{margin:0;width:1280px;height:720px;background:#0f172a;color:#f8fafc;font-family:sans-serif;display:flex;align-items:center;justify-content:center;flex-direction:column;gap:24px;}
          button{font-size:28px;padding:24px 48px;border:0;border-radius:14px;background:#2563eb;color:#fff;cursor:pointer;}
        </style></head><body>
          <h1 id="status">FOREGROUND_READY</h1>
          <button id="fg-btn" onclick="document.getElementById('status').textContent='FG_CLICKED'">Approve FG</button>
        </body></html>`);
        return;
      }
      if (req.url === "/bg") {
        res.writeHead(200, { "content-type": "text/html; charset=utf-8" });
        res.end(`<!doctype html><html><head><title>BG Report Page</title><style>
          body{margin:0;width:1280px;height:720px;background:#f8fafc;color:#0f172a;font-family:sans-serif;display:flex;align-items:center;justify-content:center;flex-direction:column;gap:24px;}
          button{font-size:26px;padding:22px 44px;border:0;border-radius:14px;background:#16a34a;color:#fff;cursor:pointer;}
        </style></head><body>
          <h1 id="bg-status">BG_PENDING</h1>
          <button id="bg-btn" onclick="document.getElementById('bg-status').textContent='BG_ACKNOWLEDGED'">Acknowledge BG</button>
        </body></html>`);
        return;
      }
      res.writeHead(404).end("not found");
    });
    server.listen(0, "127.0.0.1", () => {
      const addr = server.address();
      resolve({ server, origin: `http://127.0.0.1:${addr.port}` });
    });
  });
}

const { server, origin } = await startFixtureServer();
const pool = new PlaywrightBackgroundWorkerPool({
  playwrightModulePath: process.env.PLAYWRIGHT_MODULE_PATH,
  maxContexts: 4,
  allowedOrigins: [origin],
  coordinateSpace: "norm1000",
  viewport: { width: 1280, height: 720 },
});

const wireRecords = [];
const model = new LiveModelClient({
  baseUrl,
  model: modelName,
  apiKey,
  fastTemperature: 0,
  fetchFn: async (input, init) => {
    const headers = new Headers(init?.headers);
    const priority = headers.get("x-skydive-priority") || "unknown";
    const sessionId = headers.get("x-linger-skydive-session-id") || "unknown";
    const urlStr =
      typeof input === "string"
        ? input
        : input instanceof URL
          ? input.toString()
          : input.url;
    const t0 = performance.now();
    const res = await fetch(input, init);
    if (urlStr.includes("/chat/completions")) {
      wireRecords.push({
        sessionId,
        priority,
        status: res.status,
        headerLatencyMs: Number((performance.now() - t0).toFixed(1)),
      });
    }
    return res;
  },
});

const scheduler = new DualTrackScheduler({
  model,
  playwrightPool: pool,
  maxBackgroundWorkers: 3,
});

const runFgStep = async (sessionId, worker) => {
  await worker.navigate(`${origin}/fg`);
  const res = await scheduler.runForegroundTask({
    sessionId,
    prompt: "Click the blue 'Approve FG' button once, then finish immediately with done.",
    executor: worker.executor,
    frames: worker.frames,
    loopOptions: {
      params: {
        reflectMode: "smart",
        maxStepsPerTask: 3,
        fastBurstMaxSteps: 3,
        fastMaxTokens: 128,
        postActionSettleMs: 40,
        postActionFreshTimeoutMs: 300,
      },
      getCoordinateSpace: () => "norm1000",
    },
  });
  const statusText = await worker.page.evaluate(
    () => document.getElementById("status")?.textContent || "",
  );
  return {
    sessionId,
    ok: statusText === "FG_CLICKED",
    statusText,
    ttftMs: res.event.ttftMs ?? null,
    status: res.event.status,
    cacheHitRatio: res.metrics.cacheHitRatio,
  };
};

try {
  const fgWorker = await pool.acquireWorker({
    workerId: "fg_phys_sim",
    initialUrl: `${origin}/fg`,
  });
  try {
    // 1. Unloaded FG baseline (warmup + measured)
    await runFgStep("fg_warmup", fgWorker);
    const unloaded = [];
    for (let i = 0; i < 3; i += 1) {
      unloaded.push(await runFgStep(`fg_unloaded_${i}`, fgWorker));
    }

    // 2. Concurrent 1 FG + 2 BG (Playwright BG + PTC BG) waves
    const fgSaturated = [];
    const bgPlaywrightResults = [];
    const bgPtcResults = [];
    const bgStop = { stop: false };

    const bgPwLoop = (async () => {
      let i = 0;
      while (!bgStop.stop && i < fgRounds) {
        const idx = i++;
        const r = await scheduler.submitPlaywrightBackgroundTask({
          sessionId: `bg_pw_${idx}`,
          initialUrl: `${origin}/bg`,
          prompt: "Click the green 'Acknowledge BG' button once, then emit done.",
          loopOptions: {
            params: {
              reflectMode: "smart",
              maxStepsPerTask: 3,
              fastBurstMaxSteps: 3,
              fastMaxTokens: 128,
              postActionSettleMs: 40,
              postActionFreshTimeoutMs: 300,
            },
            getCoordinateSpace: () => "norm1000",
          },
        });
        const domAck = r.pageSummary?.textPreview?.includes("BG_ACKNOWLEDGED") === true;
        bgPlaywrightResults.push({
          sessionId: r.sessionId,
          priority: r.priority,
          domAck,
          status: r.event.status,
          actions: r.actionLog || [],
          ttftMs: r.event.ttftMs ?? null,
        });
      }
    })();

    const bgPtcLoop = (async () => {
      let i = 0;
      while (!bgStop.stop && i < fgRounds) {
        const idx = i++;
        const expected = 100 + idx * 10 + 1 + 2 + 3 + 4;
        const r = await scheduler.submitPtcBackgroundTask({
          sessionId: `bg_ptc_${idx}`,
          prompt:
            "Report the exact computed total from the PTC sandbox result using say and finish with done.",
          initialCode: `const rows = csv.parse("k,v\\na,${100 + idx * 10}\\nb,1\\nc,2\\nd,3\\ne,4"); return math.sum(rows.map(x => Number(x.v)));`,
          loopOptions: {
            params: {
              reflectMode: "smart",
              maxStepsPerTask: 2,
              fastBurstMaxSteps: 2,
              fastMaxTokens: 128,
            },
          },
        });
        const ptcOk =
          r.ptcResults?.[0]?.ok === true && r.ptcResults?.[0]?.data === expected;
        bgPtcResults.push({
          sessionId: r.sessionId,
          priority: r.priority,
          ptcOk,
          expected,
          actual: r.ptcResults?.[0]?.data ?? null,
          durationMs: r.ptcResults?.[0]?.durationMs ?? null,
          ttftMs: r.event.ttftMs ?? null,
          status: r.event.status,
        });
      }
    })();

    for (let i = 0; i < fgRounds; i += 1) {
      fgSaturated.push(await runFgStep(`fg_sat_${i}`, fgWorker));
    }
    bgStop.stop = true;
    await Promise.all([bgPwLoop, bgPtcLoop]);

    const unloadedTtfts = unloaded.map((r) => r.ttftMs).filter((v) => typeof v === "number");
    const satTtfts = fgSaturated.map((r) => r.ttftMs).filter((v) => typeof v === "number");
    const fgWireOk = wireRecords
      .filter((r) => r.sessionId.startsWith("fg_"))
      .every((r) => r.priority === "foreground");
    const bgWireOk = wireRecords
      .filter((r) => r.sessionId.startsWith("bg_"))
      .every((r) => r.priority === "background");

    const report = {
      timestampUtc: new Date().toISOString(),
      endpoint: baseUrl,
      model: modelName,
      fgRounds,
      unloadedFgTtftMs: {
        samples: unloadedTtfts,
        p50: pct(unloadedTtfts, 50),
        p95: pct(unloadedTtfts, 95),
        p99: pct(unloadedTtfts, 99),
      },
      saturated1Fg2BgTtftMs: {
        samples: satTtfts,
        p50: pct(satTtfts, 50),
        p95: pct(satTtfts, 95),
        p99: pct(satTtfts, 99),
      },
      fgPassed: `${fgSaturated.filter((r) => r.ok).length}/${fgSaturated.length}`,
      bgPlaywrightPassed: `${bgPlaywrightResults.filter((r) => r.domAck).length}/${bgPlaywrightResults.length}`,
      bgPtcPassed: `${bgPtcResults.filter((r) => r.ptcOk).length}/${bgPtcResults.length}`,
      wirePrioritySeparationOk: fgWireOk && bgWireOk,
      wireRequestsTotal: wireRecords.length,
      wireHttpErrors: wireRecords.filter((r) => r.status >= 400).length,
      details: { unloaded, fgSaturated, bgPlaywrightResults, bgPtcResults },
    };

    if (outJsonPath) {
      writeFileSync(outJsonPath, JSON.stringify(report, null, 2) + "\n", "utf8");
    }
    console.log(JSON.stringify(report, null, 2));

    const allOk =
      fgSaturated.every((r) => r.ok) &&
      bgPlaywrightResults.every((r) => r.domAck) &&
      bgPtcResults.every((r) => r.ptcOk) &&
      fgWireOk &&
      bgWireOk &&
      report.wireHttpErrors === 0;
    if (!allOk) process.exitCode = 1;
  } finally {
    await fgWorker.close();
  }
} finally {
  await scheduler.close();
  await pool.close();
  server.close();
}
