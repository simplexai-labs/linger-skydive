// Stream two generated targets through the repository adapter. Never execute its commands.
import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import { pathToFileURL } from "node:url";
import { compatibleEndpoint } from "./compatible.mjs";
const { createModelAdapter } = await import(
  pathToFileURL(resolve("core/index.js"))
);
const endpoint = await compatibleEndpoint();
const adapter = createModelAdapter({
  ...endpoint,
  provider: "openai-compatible",
  supportsVision: true,
  enableThinking: false,
  maxTokens: 512,
});
const frame = {
  seq: 1,
  frame_gen: 1,
  display_id: 1,
  width: 800,
  height: 400,
  scale: 1,
  displays: [],
  cursor: { x: 400, y: 100 },
  active_display_rect: [0, 0, 800, 400],
};
const normalized = process.argv.includes("--normalized");
const record = {
  model: endpoint.model,
  coordinateSpace: normalized ? "norm1000" : "pixels",
};
for (const [name, slot, describe] of [
  ["text", 0],
  ["left", 1],
  ["right", 2],
  ["identifyRight", 2, true],
  ["identifyLeft", 1, true],
]) {
  const item = { chunks: 0 };
  const start = Date.now();
  let answer = "";
  try {
    for await (const chunk of adapter.planStream(
      {
        turnId: "practice",
        mode: slot && !describe ? "drive" : "guide",
        userText: describe
          ? "Which half of the image contains the blue Select button? Reply LEFT or RIGHT only. Do not act."
          : slot
            ? "Click the blue Select button on the newest screen. Output only one click command with " +
              (normalized ? "0-1000 normalized" : "pixel") +
              " coordinates."
            : "Reply with exactly the two words BLUE TULIP. Do not act.",
        coordinateSpace: record.coordinateSpace,
        requiresVision: !!slot,
        ...(slot
          ? {
              frameJpeg: readFileSync("target-" + slot + ".jpg"),
              frameMeta: frame,
            }
          : {}),
        turnNumber: 1,
        maxTurns: 3,
        visualFollow: !!slot && !describe,
      },
      AbortSignal.timeout(60000),
    )) {
      item.first ??= Date.now() - start;
      item.chunks++;
      answer += chunk;
    }
    if (describe) {
      const sides = new Set(answer.toLowerCase().match(/\b(left|right)\b/g));
      item.ok = sides.size === 1 && sides.has(slot === 1 ? "left" : "right");
    } else if (slot) {
      const point = /\bclick\s+(\d+)\s+(\d+)/.exec(answer);
      if (point) {
        item.raw = [Number(point[1]), Number(point[2])];
        item.point = normalized
          ? [item.raw[0] * 0.8, item.raw[1] * 0.4]
          : item.raw;
      }
      item.ok =
        !!point &&
        Math.abs(item.point[0] - (slot === 1 ? 160 : 640)) <= 82 &&
        Math.abs(item.point[1] - 200) <= 38;
    } else item.ok = /blue\s+tulip/i.test(answer);
  } catch (e) {
    item.status = Number(/status (\d{3})/.exec(String(e.message))?.[1]) || 0;
    item.ok = false;
  }
  item.ms = Date.now() - start;
  record[name] = item;
  if ([401, 403].includes(item.status)) break;
}
record.ok = [
  record.text,
  record.left,
  record.right,
  record.identifyRight,
  record.identifyLeft,
].every((t) => t?.ok && t.chunks > 1);
console.log(JSON.stringify(record));
if (!record.ok) process.exitCode = 1;
