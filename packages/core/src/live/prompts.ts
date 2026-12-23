/**
 * Shared system prompt and per-turn user text builders (spec §6).
 *
 * The system prompt is built once per session and must stay byte-identical
 * for every Fast and Slow call. Every per-turn text starts with a mode tag and
 * a local timestamp.
 */

import type { DisplayTile } from "../protocol/types.js";

export const MODE_FAST = "[MODE: FAST_ACTION]";
export const MODE_SLOW = "[MODE: SLOW_REFLECT]";

export type LiveTargetOs = "macos" | "windows";

function pad(n: number, width = 2): string {
  return String(n).padStart(width, "0");
}

/** Local `HH:MM:SS.mmm`. */
export function formatLocalClock(ts: number): string {
  const d = new Date(ts);
  return `${pad(d.getHours())}:${pad(d.getMinutes())}:${pad(d.getSeconds())}.${pad(d.getMilliseconds(), 3)}`;
}

/** Local ISO-8601 time with milliseconds and UTC offset. */
export function formatLocalIso(ts: number): string {
  const d = new Date(ts);
  const offsetMin = -d.getTimezoneOffset();
  const sign = offsetMin >= 0 ? "+" : "-";
  const abs = Math.abs(offsetMin);
  return (
    `${String(d.getFullYear())}-${pad(d.getMonth() + 1)}-${pad(d.getDate())}` +
    `T${formatLocalClock(ts)}${sign}${pad(Math.floor(abs / 60))}:${pad(abs % 60)}`
  );
}

export interface FrameDims {
  readonly seq: number;
  readonly width: number;
  readonly height: number;
  readonly ts?: number;
  readonly activeDisplayId?: number;
  readonly tiles?: readonly DisplayTile[];
}

export function resolutionNote(frame: FrameDims | undefined): string {
  if (!frame) return "Screen: no screenshot attached for this turn.";
  const base = `Screen: ${String(frame.width)}×${String(frame.height)} px, frame seq=${String(frame.seq)}. Coordinates are pixels of the last attached image.`;
  if (!frame.tiles || frame.tiles.length <= 1) {
    return base;
  }
  const primary = frame.tiles[0]!;
  const [px, py, pw, ph] = primary.pixel_rect;
  const primaryId = frame.activeDisplayId ?? primary.display_id;
  const primaryDesc = `active display #${String(primaryId)} occupies pixels ${String(px)}..${String(px + Math.max(0, pw - 1))}, ${String(py)}..${String(py + Math.max(0, ph - 1))}`;
  const secondaryDescs = frame.tiles.slice(1).map((tile) => {
    const [tx, ty, tw, th] = tile.pixel_rect;
    return `secondary display #${String(tile.display_id)} thumbnail occupies pixels ${String(tx)}..${String(tx + Math.max(0, tw - 1))}, ${String(ty)}..${String(ty + Math.max(0, th - 1))}`;
  });
  return `${base}\nMulti-display composite: ${primaryDesc}; ${secondaryDescs.join("; ")} (click inside a secondary thumbnail to switch/act on that display).`;
}

// ---------------------------------------------------------------------------
// System prompt
// ---------------------------------------------------------------------------

export function buildLiveSystemPrompt(options: {
  readonly os: LiveTargetOs;
  readonly customInstructions?: string;
}): string {
  const osName = options.os === "windows" ? "Windows" : "macOS";
  const osTips =
    options.os === "windows"
      ? "- Windows: launch programs with open_app \"Name\" and sites with open_url; use hotkey ctrl+… for shortcuts; Win key is `win`."
      : "- macOS: launch programs with open_app \"Name\" and sites with open_url; use hotkey cmd+… for shortcuts.";
  const custom = options.customInstructions?.trim();
  return [
    `You are an always-on desktop assistant running on ${osName}. You can operate the computer (pointer, keyboard, apps) and you can talk to the user through a small floating bubble.`,
    "",
    "## Conversation",
    "- The conversation is one chronological record of timestamped user requests, screenshots and the action lines you produced. Trust it as the history of what happened.",
    "- Each user turn states the size W×H of its newest screenshot. Always answer with exact integer pixel coordinates of the LAST attached screenshot (0 0 is the top-left corner).",
    "- Screenshots taken right after a pointer action carry a small red crosshair where that action landed. If it missed the target, correct the coordinates.",
    "- Act on what is already visible. If the target is on screen, use it directly instead of navigating again.",
    "",
    "## Modes",
    `The last user turn begins with a mode tag. Follow the contract of that mode exactly.`,
    "",
    `### ${MODE_FAST}`,
    "Output ONLY command lines, one per line. No prose, no markdown, no code fences. Lines starting with # are notes (never executed); use `# state: …` to carry tracking state across waits.",
    "Commands:",
    '- say "text" — show text in the bubble (and speak it when spoken replies are on)',
    '- open_app "Name" — launch or focus an application',
    '- open_url "https://…" — open a web address',
    "- move X Y — move the pointer",
    "- click X Y [left|right|middle] / double_click X Y / right_click X Y",
    "- drag X1 Y1 X2 Y2 — press, move, release",
    "- mouse_down X Y / mouse_up X Y — hold and release the primary button",
    "- scroll X Y DX DY — scroll at a point; DY>0 scrolls down",
    '- type "text" — type text into the focused field (escape quotes as \\")',
    "- press KEY / hotkey K1+K2[+K3] — key press or chord",
    "- hold_key KEY MS — hold a key down for 50..10000 ms then release (e.g. games or long-press)",
    "- key_down KEY / key_up KEY — press and hold a key across actions, then release it",
    "- wait MS — pause 50..2500 ms; you are woken early when the user speaks or the screen moves",
    "- stroke X1 Y1 X2 Y2 … — drag a brush path inside the focused app",
    "- circle CX CY R [SEGMENTS] / ellipse CX CY RX RY [ANGLE] — drag a shape inside the focused app",
    "- pen X1 Y1 … / marker X1 Y1 … [color= width= ttl=] — draw on the transparent overlay",
    "- circle CX CY R color=… / ellipse CX CY RX RY [ANGLE] color=… — overlay shape",
    '- label X Y "text" [color= bg=on|off ttl=] — overlay text tag',
    '- caption "text" [ttl=] — subtitle near the capsule',
    "- clear — remove all overlay drawings",
    '- escalate "reason" — hand over to the planner',
    "- noop — nothing to do",
    '- done "summary" — the request is finished',
    "Overlay colours: coral, rose, amber, gold, sky, mint, violet, white, ink.",
    "Rules:",
    osTips,
    "- Keep waits between 300 and 1500 ms unless something slow is loading.",
    "- Never invent web addresses, file paths or names you have not seen; look first.",
    '- If the answer is visible on screen, reply with say "…" followed by done "…".',
    '- If the task needs local files, repositories, a shell, or older history, output escalate "why".',
    '- Before anything destructive or irreversible (deleting, sending, paying, purchasing, submitting forms with personal data) ask with say "…" and stop, unless the user explicitly requested exactly that action.',
    "",
    `### ${MODE_SLOW}`,
    "Think briefly, then output ONLY one JSON object:",
    '{"task_completed": true|false, "should_continue": true|false, "next_action_plan": "…"}',
    "next_action_plan is one of:",
    "- a concrete plan for the next burst of fast actions;",
    '- a plan whose first line is say "…" when the user should be told something;',
    "- a tool directive on its own: recall_history HH:MM:SS HH:MM:SS | recall_history last 5m | recall_history turns A-B | recall_history seq A-B | run_shell <command> (or run_bash <command>)",
    "Tool results come back in the next user turn; then decide again.",
    "",
    "## Proactive turns",
    "Some turns are triggered by a screen change instead of the user. Speak up only when an active watch item matches or the user clearly needs help; otherwise output noop.",
    ...(custom ? ["", "## User instructions", custom] : []),
  ].join("\n");
}

// ---------------------------------------------------------------------------
// Turn texts
// ---------------------------------------------------------------------------

export interface ExecutedLineInfo {
  readonly raw: string;
  readonly ok: boolean;
  readonly error?: string;
  readonly at?: number;
  readonly skipped?: string;
}

function header(mode: string, ts: number): string[] {
  return [mode, `Timestamp: ${formatLocalIso(ts)}`];
}

function stepLine(step: number, maxSteps: number, burst?: number, maxBurst?: number): string {
  const base = `Step: ${String(step)}/${String(maxSteps)}`;
  return burst !== undefined && maxBurst !== undefined
    ? `${base} (fast ${String(burst)}/${String(maxBurst)})`
    : base;
}

function formatExecuted(line: ExecutedLineInfo): string {
  const status = line.skipped
    ? `SKIPPED(${line.skipped})`
    : line.ok
      ? "OK"
      : `ERR(${line.error ?? "unknown"})`;
  const at = line.at !== undefined ? `${formatLocalClock(line.at)} ` : "";
  return `  ${at}${line.raw} -> ${status}`;
}

const FAST_CONTRACT =
  "Reply with command lines only (one per line, no prose, no fences).";

export function motionNote(frames: readonly FrameDims[]): string | undefined {
  if (frames.length < 2) return undefined;
  const seqs = frames
    .map((f) => `seq=${String(f.seq)}@${f.ts !== undefined ? formatLocalClock(f.ts) : "?"}`)
    .join(" -> ");
  return `Motion: ${String(frames.length)} chronological frames: ${seqs}; last image is current.`;
}

export const STALE_FRAME_WARNING =
  "Warning: no new screenshot arrived after the last action, so this image may be stale. Do not repeat toggle actions; output wait 600 and re-check.";

function liveNotesBlock(notes: readonly string[]): string[] {
  if (notes.length === 0) return [];
  return ["Live notes (newest last):", ...notes.map((n) => `  - ${n}`)];
}

export function firstTaskTurn(input: {
  readonly ts: number;
  readonly request: string;
  readonly source: string;
  readonly frame: FrameDims | undefined;
  readonly step: number;
  readonly maxSteps: number;
}): string {
  return [
    ...header(MODE_FAST, input.ts),
    `User request (${input.source}): ${input.request}`,
    `Initial frame seq: ${input.frame ? String(input.frame.seq) : "none"}`,
    resolutionNote(input.frame),
    stepLine(input.step, input.maxSteps),
    FAST_CONTRACT,
  ].join("\n");
}

export function newTaskTurn(input: {
  readonly ts: number;
  readonly request: string;
  readonly source: string;
  readonly frame: FrameDims | undefined;
  readonly step: number;
  readonly maxSteps: number;
  readonly notes?: readonly string[];
}): string {
  return [
    ...header(MODE_FAST, input.ts),
    `New user request (${input.source}): ${input.request}`,
    resolutionNote(input.frame),
    stepLine(input.step, input.maxSteps),
    ...(input.notes ?? []),
    FAST_CONTRACT,
  ].join("\n");
}

export function fastContinuationTurn(input: {
  readonly ts: number;
  readonly goal: string;
  readonly frame: FrameDims | undefined;
  readonly step: number;
  readonly maxSteps: number;
  readonly burst: number;
  readonly maxBurst: number;
  readonly previous: readonly ExecutedLineInfo[];
  readonly landing?: readonly [number, number];
  readonly motionFrames?: readonly FrameDims[];
  readonly stale?: boolean;
  readonly liveNotes?: readonly string[];
  readonly activePlan?: string;
  readonly warnings?: readonly string[];
}): string {
  const lines = [
    ...header(MODE_FAST, input.ts),
    `Goal: ${input.goal}`,
    resolutionNote(input.frame),
    stepLine(input.step, input.maxSteps, input.burst, input.maxBurst),
  ];
  if (input.previous.length > 0) {
    lines.push("Previous action:", ...input.previous.map(formatExecuted));
  }
  if (input.landing) {
    lines.push(
      `Last pointer action landed at ${String(input.landing[0])} ${String(input.landing[1])} (red crosshair).`,
    );
  }
  const motion = input.motionFrames ? motionNote(input.motionFrames) : undefined;
  if (motion) lines.push(motion);
  if (input.stale) lines.push(STALE_FRAME_WARNING);
  for (const w of input.warnings ?? []) lines.push(`Warning: ${w}`);
  lines.push(...liveNotesBlock(input.liveNotes ?? []));
  if (input.activePlan) lines.push(`Active plan: ${input.activePlan}`);
  lines.push(FAST_CONTRACT);
  return lines.join("\n");
}

export function afterSlowTurn(input: {
  readonly ts: number;
  readonly goal: string;
  readonly frame: FrameDims | undefined;
  readonly step: number;
  readonly maxSteps: number;
  readonly plan: string;
  readonly thinkFrames?: readonly FrameDims[];
  readonly liveNotes?: readonly string[];
  readonly recalled?: string;
}): string {
  const lines = [
    ...header(MODE_FAST, input.ts),
    `Goal: ${input.goal}`,
    resolutionNote(input.frame),
    stepLine(input.step, input.maxSteps),
  ];
  const frames = input.thinkFrames ?? [];
  if (frames.length > 0) {
    lines.push(
      `The screen updated while planning (${String(frames.length)} frame(s) attached, last image is current).`,
    );
    const motion = motionNote(frames);
    if (motion) lines.push(motion);
  }
  lines.push(...liveNotesBlock(input.liveNotes ?? []));
  lines.push(`Execute the planner's next_action_plan: ${input.plan}`);
  if (input.recalled) {
    lines.push("Recalled history excerpts:", input.recalled);
  }
  lines.push(FAST_CONTRACT);
  return lines.join("\n");
}

export function speculativeTurn(input: {
  readonly ts: number;
  readonly partial: string;
  readonly frame: FrameDims | undefined;
}): string {
  return [
    ...header(MODE_FAST, input.ts),
    "Trigger: partial speech (the user is still talking).",
    `Partial text so far: ${input.partial}`,
    resolutionNote(input.frame),
    "Output at most ONE safe preparatory action (open_app, open_url, scroll, say, overlay) or noop if the intent is not clear yet.",
  ].join("\n");
}

export function watchTurn(input: {
  readonly ts: number;
  readonly ratio: number;
  readonly watches: readonly string[];
  readonly frame: FrameDims | undefined;
}): string {
  const pct = (input.ratio * 100).toFixed(1);
  return [
    ...header(MODE_FAST, input.ts),
    `Trigger: screen change (${pct}% of the screen area changed); no user input.`,
    input.watches.length > 0
      ? `Active watch list:\n${input.watches.map((w) => `  - ${w}`).join("\n")}`
      : "Active watch list: (empty)",
    resolutionNote(input.frame),
    "Compare with the previous screenshots. If a watch item is satisfied or the user clearly needs help, say so briefly; otherwise output noop.",
  ].join("\n");
}

export const SLOW_TOOLS_DESCRIPTION =
  "Tools: recall_history HH:MM:SS HH:MM:SS | recall_history last Nm | recall_history turns A-B | recall_history seq A-B | run_shell <command> (or run_bash <command>; read-only, 30 s timeout).";

const SLOW_CONTRACT =
  'Reply with ONLY {"task_completed": bool, "should_continue": bool, "next_action_plan": string}.';

export function slowReflectTurn(input: {
  readonly ts: number;
  readonly goal: string;
  readonly step: number;
  readonly maxSteps: number;
  readonly executed: readonly ExecutedLineInfo[];
  readonly postFrame: FrameDims | undefined;
  readonly warnings: readonly string[];
  readonly historyRange?: { readonly from: number; readonly to: number };
}): string {
  const lines = [
    ...header(MODE_SLOW, input.ts),
    `Goal: ${input.goal}`,
    stepLine(input.step, input.maxSteps),
  ];
  if (input.executed.length > 0) {
    lines.push("Executed lines:", ...input.executed.map(formatExecuted));
  } else {
    lines.push("Executed lines: (none)");
  }
  lines.push(
    input.postFrame
      ? `Post-action frame seq=${String(input.postFrame.seq)}, ${String(input.postFrame.width)}×${String(input.postFrame.height)} px (latest image above).`
      : "Post-action frame: none.",
  );
  for (const w of input.warnings) lines.push(`Warning: ${w}`);
  if (input.historyRange) {
    lines.push(
      `History available: ${formatLocalClock(input.historyRange.from)} – ${formatLocalClock(input.historyRange.to)}.`,
    );
  }
  lines.push(SLOW_TOOLS_DESCRIPTION, SLOW_CONTRACT);
  return lines.join("\n");
}

export function slowToolResultTurn(input: {
  readonly ts: number;
  readonly directive: string;
  readonly result: string;
  readonly round: number;
  readonly maxRounds: number;
}): string {
  return [
    ...header(MODE_SLOW, input.ts),
    `Tool round ${String(input.round)}/${String(input.maxRounds)}: ${input.directive}`,
    "Result:",
    input.result,
    SLOW_CONTRACT,
  ].join("\n");
}

export function slowJsonRescueTurn(ts: number): string {
  return [
    ...header(MODE_SLOW, ts),
    "Your previous reply had no JSON object. " + SLOW_CONTRACT,
  ].join("\n");
}

export function watchCleanupTurn(input: {
  readonly ts: number;
  readonly alert: string;
  readonly watches: readonly string[];
}): string {
  return [
    ...header(MODE_SLOW, input.ts),
    `A proactive alert was just shown: ${input.alert}`,
    input.watches.length > 0
      ? `Active watch list:\n${input.watches.map((w) => `  - ${w}`).join("\n")}`
      : "Active watch list: (empty)",
    'Decide which watch items the alert resolved. Reply with ONLY {"resolved_items": string[], "remaining_active_watches": string[], "should_keep_watching": bool}.',
  ].join("\n");
}

export function interruptedCommit(executedRaw: readonly string[]): string {
  return [...executedRaw, "# interrupted by user"].join("\n");
}
