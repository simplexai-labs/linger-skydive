// One observation, no executor. The scoring process never sends labels,
// answer boxes, image names, bucket names or the other prediction to a model.
import { createInterface } from "node:readline";
import { pathToFileURL } from "node:url";
import {
  LineParser,
  MultiDisplayComposition,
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

async function main() {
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
