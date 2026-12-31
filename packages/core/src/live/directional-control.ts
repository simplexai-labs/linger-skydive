import {
  computeMotionKinematics,
  formatMotionKinematicsNote,
  type MotionBlobSummary,
} from "./frames.js";
import { LIVE_HOLD_KEY_MIN_MS, movementPair } from "./grammar.js";
import type { LiveCommand, LiveFrame } from "./types.js";

// Preserve the original frames as the action basis. Only the kinematics
// calculation uses native capture intervals instead of host arrival times.
function captureTimeline(frames: readonly LiveFrame[]) {
  if (frames.every((f) => f.captureMonotonicMs === undefined)) return frames;
  if (frames.some((f) => f.captureMonotonicMs === undefined)) return [];
  return frames.map((f) => ({ ...f, ts: f.captureMonotonicMs! }));
}

// The native grid samples a small sprite in the same cell for several
// captures. Check two longer intervals only when short ones cannot track it.
// Report past drift, never a predicted landing from a sparse observation.
export function movementNote(
  frames: readonly LiveFrame[],
  coordinateSpace: "pixels" | "norm1000",
  leadTimeMs?: number,
) {
  if (frames.some((frame) => frame.secureInput)) return;
  frames = captureTimeline(frames);
  const options = { coordinateSpace, leadTimeMs, smallTargets: true };
  const recent = computeMotionKinematics(frames.slice(-5), options);
  const note = formatMotionKinematicsNote(recent);
  if (recent?.tracked.length || frames.length < 6) return note;
  const first = frames[0]!,
    last = frames.at(-1)!;
  const span = last.ts - first.ts;
  if (span < 900 || span > 1500) return note;
  const half = (first.ts + last.ts) / 2;
  const middle = frames.reduce((a, b) =>
    Math.abs(a.ts - half) < Math.abs(b.ts - half) ? a : b,
  );
  if (Math.abs(middle.ts - half) > span / 10) return note;
  const sparse = computeMotionKinematics([first, middle, last], options);
  const track = sparse?.tracked[0];
  if (!sparse || !track || (track.vx === 0) === (track.vy === 0)) return note;
  const horizontal = track.vy === 0;
  const extent = horizontal ? last.width : last.height;
  const cell =
    (coordinateSpace === "pixels" ? extent : 1000) / (horizontal ? 64 : 36);
  const center = (item: MotionBlobSummary) => (horizontal ? item.cx : item.cy);
  // Require a single pair on each interval, shifting exactly one cell
  // along a common axis. Reject flicker, reversals and camera pans.
  const [a, b] = sparse.transitions;
  const onePair = (blobs: readonly MotionBlobSummary[]) => {
    const item = blobs[0];
    return (
      blobs.length === 1 &&
      item?.cells === 2 &&
      Math.abs(
        (horizontal
          ? item.bbox[2] - item.bbox[0]
          : item.bbox[3] - item.bbox[1]) -
          2 * cell,
      ) <= 1
    );
  };
  if (
    !a ||
    !b ||
    !onePair(a.blobs) ||
    !onePair(b.blobs) ||
    Math.abs(Math.abs(center(a.blobs[0]!) - center(b.blobs[0]!)) - cell) > 1
  )
    return note;
  return `Small motion near (${track.cx},${track.cy}) averaged about ${horizontal ? "vx" : "vy"}=${horizontal ? track.vx : track.vy}/s over ${span}ms. Check current direction before acting.`;
}

// Summarize successful commands without treating time spent holding a key
// as proof of displacement. The model decides how to steer on the next view.
export function movementHint(
  latencyMs: number | undefined,
  recent: readonly LiveCommand[],
) {
  const facts = [];
  if (latencyMs !== undefined)
    facts.push(`Last frame to input took ${latencyMs}ms.`);
  if (recent.length > 1) {
    const totals = new Map<string, number>();
    for (const { args } of recent) {
      for (const key of String(args.key).toLowerCase().split("+"))
        totals.set(key, (totals.get(key) ?? 0) + Number(args.ms));
    }
    const keys = [...totals.keys()].sort().map((k) => `${k}=${totals.get(k)}`);
    facts.push(
      `Last ${recent.length} holds (commanded ms per key): ${keys.join(" ")}.`,
    );
  }
  return facts.join(" ");
}

// These bounds only govern two commands sharing one decision. A single
// hold keeps the duration accepted by the regular action grammar.
const TURN_FIRST_MAX_MS = 300;
const TURN_SECOND_MAX_MS = 400;
export const GUARDED_TURN_NOTE = `If needed, two perpendicular hold_key lines in the same key family count as one guarded turn. Mark the first with control=motion. Specify both durations (${LIVE_HOLD_KEY_MIN_MS}–${TURN_FIRST_MAX_MS} ms then ${LIVE_HOLD_KEY_MIN_MS}–${TURN_SECOND_MAX_MS} ms). Check the receipts.`;

export function isShortDirection(cmd: LiveCommand) {
  return (
    cmd.verb === "hold_key" &&
    Number(cmd.args.ms) >= LIVE_HOLD_KEY_MIN_MS &&
    Number(cmd.args.ms) <= TURN_FIRST_MAX_MS &&
    /^(?:[wasd]|left|right|up|down)$/iu.test(String(cmd.args.key))
  );
}

export function isOrthogonalFollowup(
  first: LiveCommand | undefined,
  next: LiveCommand,
) {
  return (
    !!first &&
    isShortDirection(first) &&
    next.verb === "hold_key" &&
    Number(next.args.ms) >= LIVE_HOLD_KEY_MIN_MS &&
    Number(next.args.ms) <= TURN_SECOND_MAX_MS &&
    movementPair(`${String(first.args.key)}+${String(next.args.key)}`) !==
      undefined
  );
}
