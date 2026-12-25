// One observation, no executor. The scoring process never sends labels,
// answer boxes, image names, bucket names or the other prediction to a model.
import { createInterface } from "node:readline";
import { readFileSync } from "node:fs";
import { createRequire } from "node:module";
import { pathToFileURL } from "node:url";

const coreRequire = createRequire(
  new URL("../../packages/core/package.json", import.meta.url),
);
const jpegPkg = coreRequire("jpeg-js");
import {
  LineParser,
  MultiDisplayComposition,
  OpenAICompatibleModelAdapter,
} from "../../packages/core/dist/index.js";
import { pairedModel } from "./paired-model.mjs";

const coordinateSpace = "norm1000";
const pointVerbs = new Set([
  "click",
  "double",
  "move",
  "point",
  "drag",
  "scroll",
]);
const ask =
  'This is a single screenshot grounding task. Return exactly one command. To identify the requested target, even for typing or dragging, return click X Y left at its center on the full 0-1000 grid. If the target is absent or impossible, return done "absent". Do not operate any computer, explain, or use tools.';

export async function ground(
  { instruction, jpeg, shotW, shotH, origW, origH },
  adapter,
) {
  if (
    ![shotW, shotH, origW, origH].every(
      (x) => Number.isSafeInteger(x) && x > 0 && x <= 32768,
    ) ||
    typeof instruction !== "string" ||
    !instruction.trim() ||
    instruction.length > 8192 ||
    typeof jpeg !== "string" ||
    !jpeg.startsWith("/9j/") ||
    jpeg.length > 16 * 1024 * 1024
  )
    throw Error("bad_sample");
  const frameMeta = {
    seq: 1,
    frame_gen: 1,
    display_id: 1,
    width: shotW,
    height: shotH,
    active_display_rect: [0, 0, origW, origH],
    scale: 1,
    displays: [{ id: 1, origin: [0, 0], size: [origW, origH], scale: 1 }],
    cursor: { x: Math.round(origW / 2), y: Math.round(origH / 2) },
    tile_budget_tier: "standard",
    tile_count: Math.ceil(shotW / 32) * Math.ceil(shotH / 32),
  };
  const comp = new MultiDisplayComposition();
  comp.updateFromMeta(frameMeta);
  const parser = new LineParser({
    coordinateSpace,
    maxWidth: 1000,
    maxHeight: 1000,
  });
  const result = {
    point: null,
    grid: null,
    refusal: false,
    parse_errors: 0,
    empty_action: true,
    valid_action_count: 0,
    commands: 0,
    fractional_pairs: 0,
    first_action_ms: null,
    takeover_latency_ms: null,
  };
  const t = performance.now();
  const accept = (events) => {
    for (const e of events) {
      if (!e.ok) {
        result.parse_errors++;
        continue;
      }
      const c = e.command;
      ++result.commands;
      if (c.verb === "done" && c.text?.trim().toLowerCase() === "absent")
        result.refusal = true;
      const xy = c.targetPoint ?? c.args;
      if (
        !pointVerbs.has(c.verb) ||
        !xy ||
        !Number.isFinite(xy[0]) ||
        !Number.isFinite(xy[1])
      )
        continue;
      if (/^\w+\s+(?:0?\.\d+|1\.0+)\s+(?:0?\.\d+|1\.0+)(?:\s|$)/u.test(c.line))
        result.fractional_pairs++;
      ++result.valid_action_count;
      if (result.point) continue;
      result.first_action_ms = Math.round(performance.now() - t);
      result.grid = [xy[0], xy[1]];
      const { x, y } = comp.toGlobalPoint(xy[0], xy[1], coordinateSpace);
      result.point = [+x.toFixed(2), +y.toFixed(2)];
      result.empty_action = false;
    }
  };
  const turn = {
    turnId: "grounding",
    mode: "drive",
    coordinateSpace,
    userText: instruction,
    systemPrompt: ask,
    requiresVision: true,
    turnNumber: 1,
    maxTurns: 1,
    frameJpeg: Buffer.from(jpeg, "base64"),
    frameMeta,
  };
  for await (const chunk of adapter.planStream(turn))
    accept(parser.push(chunk));
  accept(parser.flush());
  // Empty, partial, rejected, mixed or invalid output is never an abstention.
  result.refusal &&=
    result.commands === 1 && !result.point && !result.parse_errors;
  result.protocol_ok =
    !result.parse_errors &&
    result.commands === 1 &&
    (!!result.point || result.refusal);
  return result;
}

export function cropJpegNorm1000(base64Jpeg, cxNorm, cyNorm, windowNorm = 280) {
  const raw = jpegPkg.decode(Buffer.from(base64Jpeg, "base64"), {
    useTArray: true,
  });
  const half = windowNorm / 2;
  const x0N = Math.max(0, Math.min(1000 - windowNorm, cxNorm - half));
  const y0N = Math.max(0, Math.min(1000 - windowNorm, cyNorm - half));
  const px0 = Math.max(0, Math.floor((x0N / 1000) * raw.width));
  const py0 = Math.max(0, Math.floor((y0N / 1000) * raw.height));
  const pw = Math.max(
    16,
    Math.min(raw.width - px0, Math.round((windowNorm / 1000) * raw.width)),
  );
  const ph = Math.max(
    16,
    Math.min(raw.height - py0, Math.round((windowNorm / 1000) * raw.height)),
  );
  const cropped = new Uint8Array(pw * ph * 4);
  for (let row = 0; row < ph; row += 1) {
    const srcStart = ((py0 + row) * raw.width + px0) * 4;
    const dstStart = row * pw * 4;
    cropped.set(raw.data.subarray(srcStart, srcStart + pw * 4), dstStart);
  }
  const encoded = jpegPkg.encode({ data: cropped, width: pw, height: ph }, 88);
  return {
    jpegBase64: Buffer.from(encoded.data).toString("base64"),
    width: pw,
    height: ph,
    normOrigin: [
      (px0 / raw.width) * 1000,
      (py0 / raw.height) * 1000,
      (pw / raw.width) * 1000,
      (ph / raw.height) * 1000,
    ],
  };
}

export async function groundWithRoiZoom(sample, adapter) {
  const stage1 = await ground(sample, adapter);
  if (!stage1.grid || stage1.refusal) {
    return { ...stage1, roi_zoom_used: false };
  }
  // Stage-2 high-resolution 1:1 ROI zoom around Stage-1 coarse proposal for >= 2K/4K screenshots
  if (Math.max(sample.origW, sample.origH) < 2200) {
    return { ...stage1, roi_zoom_used: false };
  }
  const crop = cropJpegNorm1000(
    sample.jpeg,
    stage1.grid[0],
    stage1.grid[1],
    260,
  );
  const stage2 = await ground(
    {
      instruction: sample.instruction,
      jpeg: crop.jpegBase64,
      shotW: crop.width,
      shotH: crop.height,
      origW: crop.width,
      origH: crop.height,
    },
    adapter,
  );
  if (!stage2.grid || stage2.refusal) {
    return { ...stage1, roi_zoom_used: false };
  }
  const [ox, oy, ow, oh] = crop.normOrigin;
  const refinedNormX = ox + (stage2.grid[0] / 1000) * ow;
  const refinedNormY = oy + (stage2.grid[1] / 1000) * oh;
  const refinedPoint = [
    +((refinedNormX / 1000) * sample.origW).toFixed(2),
    +((refinedNormY / 1000) * sample.origH).toFixed(2),
  ];
  return {
    ...stage1,
    coarse_point: stage1.point,
    grid: [+refinedNormX.toFixed(2), +refinedNormY.toFixed(2)],
    point: refinedPoint,
    roi_zoom_used: true,
    stage2_ms: stage2.first_action_ms,
  };
}

async function runByokJsonl(args) {
  let manifestPath = "";
  let baseUrl = process.env.OPENAI_BASE_URL ?? "http://127.0.0.1:8000/v1";
  let modelName = process.env.OPENAI_MODEL ?? "";
  let apiKey = process.env.OPENAI_API_KEY ?? "sk-local";
  let useRoiZoom = false;
  for (let i = 0; i < args.length; i += 1) {
    const a = args[i];
    if (a === "--manifest" && args[i + 1]) manifestPath = args[++i];
    else if (a === "--base-url" && args[i + 1]) baseUrl = args[++i];
    else if (a === "--model" && args[i + 1]) modelName = args[++i];
    else if (a === "--api-key" && args[i + 1]) apiKey = args[++i];
    else if (a === "--roi-zoom") useRoiZoom = true;
  }
  if (!manifestPath || !modelName) {
    throw new Error(
      "Usage: grounding.mjs --byok --manifest <file.jsonl> --base-url <url> --model <id> [--roi-zoom]",
    );
  }
  const adapter = new OpenAICompatibleModelAdapter({
    baseUrl,
    model: modelName,
    apiKey,
    enableThinking: false,
    maxTokens: 256,
  });
  const lines = readFileSync(manifestPath, "utf8")
    .split(/\r?\n/)
    .filter((l) => l.trim().length > 0);
  let hits = 0;
  let total = 0;
  for (const line of lines) {
    const item = JSON.parse(line);
    const out = useRoiZoom
      ? await groundWithRoiZoom(item, adapter)
      : await ground(item, adapter);
    let hit = false;
    if (Array.isArray(item.bbox) && item.bbox.length === 4 && out.point) {
      const [bx0, by0, bx1, by1] = item.bbox;
      hit =
        out.point[0] >= bx0 &&
        out.point[0] <= bx1 &&
        out.point[1] >= by0 &&
        out.point[1] <= by1;
    } else if (item.absent === true && out.refusal === true) {
      hit = true;
    }
    total += 1;
    if (hit) hits += 1;
    process.stdout.write(
      `${JSON.stringify({ id: item.id ?? total, hit, ...out })}\n`,
    );
  }
  process.stderr.write(
    `[grounding-summary] hits=${String(hits)}/${String(total)} (${total > 0 ? ((hits / total) * 100).toFixed(1) : "0.0"}%) roi_zoom=${String(useRoiZoom)}\n`,
  );
}

async function main() {
  if (process.argv.includes("--byok")) {
    await runByokJsonl(process.argv.slice(2));
    return;
  }
  const dir = process.argv[2];
  for await (const line of createInterface({
    input: process.stdin,
    crlfDelay: Infinity,
  })) {
    let stats;
    try {
      const { backend, ...item } = JSON.parse(line);
      const model = pairedModel(dir, backend, (v) => {
        stats = v;
      });
      const result = await ground(item, model);
      process.stdout.write(JSON.stringify({ ...stats, ...result }) + "\n");
    } catch {
      process.stdout.write(
        JSON.stringify({
          ...stats,
          error: stats?.error ?? "invalid_sample_or_output",
        }) + "\n",
      );
    }
  }
}
if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href)
  main().catch(() => {
    process.exitCode = 1;
  });
