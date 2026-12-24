/**
 * Shared system prompt and per-turn user text builders (spec §6).
 *
 * The system prompt is built once per session and must stay byte-identical
 * for every Fast and Slow call. Every per-turn text starts with a mode tag and
 * a local timestamp.
 */

import type { ResolvedCoordinateSpace } from "../display/composition.js";
import type {
  DisplayInfo,
  DisplayTile,
  OtherDisplayWindowInfo,
} from "../protocol/types.js";

export const MODE_FAST = "[MODE: FAST_ACTION]";
export const MODE_SLOW = "[MODE: SLOW_REFLECT]";

export type LiveTargetOs = "macos" | "windows" | "linux" | "android";

export function normalizeLiveTargetOs(raw: string | undefined): LiveTargetOs {
  const t = (raw ?? "").trim().toLowerCase();
  if (t === "android" || t === "phone" || t === "mobile" || t === "adb") {
    return "android";
  }
  if (t === "windows" || t === "win" || t === "win32") {
    return "windows";
  }
  if (t === "linux" || t === "x11" || t === "wayland" || t === "ubuntu") {
    return "linux";
  }
  if (t === "macos" || t === "mac" || t === "darwin") {
    return "macos";
  }
  if (process.platform === "win32") return "windows";
  if (process.platform === "linux") return "linux";
  return "macos";
}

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
  readonly displays?: readonly DisplayInfo[];
  readonly otherDisplayWindows?: readonly OtherDisplayWindowInfo[];
}

export function resolutionNote(
  frame: FrameDims | undefined,
  coordinateSpace: ResolvedCoordinateSpace = "pixels",
): string {
  if (!frame) return "Screen: no screenshot attached for this turn.";
  const isNorm = coordinateSpace === "norm1000";
  const base = isNorm
    ? `Screen: frame seq=${String(frame.seq)}. Coordinates are normalized 0..1000 (X in 0..1000, Y in 0..1000; (0, 0) = top-left, (1000, 1000) = bottom-right of the last attached image).`
    : `Screen: ${String(frame.width)}×${String(frame.height)} px, frame seq=${String(frame.seq)} (X in 0..${String(frame.width)}, Y in 0..${String(frame.height)}). Coordinates are exact pixels of the last attached image.`;
  if (!frame.tiles || frame.tiles.length <= 1) {
    const otherDisplays = (frame.displays ?? []).filter(
      (d) =>
        frame.activeDisplayId === undefined ||
        d.display_id !== frame.activeDisplayId,
    );
    if (otherDisplays.length === 0) {
      return base;
    }
    const windows = frame.otherDisplayWindows ?? [];
    const perDisplay = otherDisplays.map((d) => {
      const wins = windows
        .filter((w) => w.display_id === d.display_id)
        .map((w) => (w.title ? `${w.app} ("${w.title}")` : w.app));
      return wins.length > 0
        ? `Display #${String(d.display_id)} shows ${wins.join(", ")}`
        : `Display #${String(d.display_id)}`;
    });
    return `${base}\nOther connected displays (not shown in this screenshot): ${perDisplay.join("; ")}. Call \`switch_display <id>\` (or \`open_app "App Name"\`) to switch view to another display.`;
  }
  const primary = frame.tiles[0]!;
  const primaryId = frame.activeDisplayId ?? primary.display_id;
  const secondaryTiles = frame.tiles.slice(1);
  const windows = frame.otherDisplayWindows ?? [];
  const otherWindowSummary = secondaryTiles
    .map((tile) => {
      const wins = windows
        .filter((w) => w.display_id === tile.display_id)
        .map((w) => (w.title ? `${w.app} ("${w.title}")` : w.app));
      return wins.length > 0
        ? `Display #${String(tile.display_id)} shows ${wins.join(", ")}`
        : undefined;
    })
    .filter((s): s is string => s !== undefined)
    .join("; ");
  const otherWindowSuffix = otherWindowSummary ? ` (${otherWindowSummary})` : "";
  if (isNorm) {
    const secondaryIds = secondaryTiles
      .map((tile) => `#${String(tile.display_id)}`)
      .join(", ");
    return `${base}\nMulti-display composite: main view shows active display #${String(primaryId)}; edge preview thumbnails show secondary display(s) ${secondaryIds}${otherWindowSuffix}. Thumbnails may be stale or gray. Click a secondary thumbnail (or call \`switch_display <id>\`) to peek and bring that display into the large view without moving the mouse, then wait for the fresh screenshot before clicking or drawing inside the large view. Do not mention this internal thumbnail view to the user.`;
  }
  const toRange = (
    x: number,
    y: number,
    w: number,
    h: number,
  ): string =>
    `pixels ${String(x)}..${String(x + Math.max(0, w - 1))}, ${String(y)}..${String(y + Math.max(0, h - 1))}`;
  const [px, py, pw, ph] = primary.pixel_rect;
  const primaryDesc = `active display #${String(primaryId)} occupies ${toRange(px, py, pw, ph)}`;
  const secondaryDescs = secondaryTiles.map((tile) => {
    const [tx, ty, tw, th] = tile.pixel_rect;
    return `secondary display #${String(tile.display_id)} thumbnail occupies ${toRange(tx, ty, tw, th)}`;
  });
  return `${base}\nMulti-display composite: ${primaryDesc}; ${secondaryDescs.join("; ")}${otherWindowSuffix} (click a secondary thumbnail or call \`switch_display <id>\` to peek that display into the large view without moving the mouse).`;
}

// ---------------------------------------------------------------------------
// System prompt
// ---------------------------------------------------------------------------

interface PlatformPromptProfile {
  readonly deviceIntro: string;
  readonly strokeHint: string;
  readonly platformTips: string;
  readonly overlaySurfaceRule: string;
  readonly canvasAppExample: string;
}

const WINDOWS_RUN_SHELL_HINT =
  " On this Windows host shell commands run through `cmd.exe`: use cmd syntax (`dir`, `type`, `copy`) instead of POSIX tools (`ls`, `cat`), and do not wrap the command in `cmd /c`.";

const PLATFORM_PROMPT_PROFILES: Readonly<
  Record<LiveTargetOs, PlatformPromptProfile>
> = Object.freeze({
  macos: {
    deviceIntro:
      "You are a 7x24 always-on desktop assistant running on the user's macOS desktop. You can BOTH operate the computer (pointer, keyboard, apps) AND reply to the user through a floating desktop bubble via `say`.",
    strokeHint: "in-app mouse-drag brush stroke inside Freeform/whiteboards only",
    platformTips:
      '- macOS tips: use `open_app "App Name"` directly instead of `cmd+space` (which may switch input methods) or clicking Dock icons (the Dock is excluded from pointer clicks); use `open_url "https://..."` directly to navigate to a URL instead of clicking the address bar and typing; use `hotkey cmd+...` for shortcuts (e.g., `hotkey cmd+n` in Calendar to create a new event cleanly instead of hunting right-click menus; in Calculator prefer keyboard input — `press Escape` to clear, then `type "18+18="` or `press Return` — instead of clicking buttons); when resizing or moving a macOS window, drag strictly inside that window\'s actual visible titlebar/edge (never on a background window) or `escalate` to set exact window bounds via `osascript`. Keep `wait` short (300–1500 ms).',
    overlaySurfaceRule:
      "directly on the transparent Metal overlay — do NOT open `Preview` or Freeform/Notes,",
    canvasAppExample: '(e.g. `open_app "Freeform"`, never `Preview`)',
  },
  windows: {
    deviceIntro:
      "You are a 7x24 always-on desktop assistant running on the user's Windows desktop. You can BOTH operate the computer (pointer, keyboard, apps) AND reply to the user through a floating desktop bubble via `say`.",
    strokeHint: "in-app mouse-drag brush stroke inside Paint/whiteboards only",
    platformTips:
      '- Windows tips: use `open_app "App Name"` directly instead of pressing the Windows key / Start search; use `ctrl+...` shortcuts (not `cmd+...`, Win key is `win`); use `open_url "https://..."` directly to navigate to a URL instead of clicking the address bar and typing. Keep `wait` short (300–1500 ms).',
    overlaySurfaceRule:
      "directly on the transparent screen overlay — do NOT open Paint, Notepad, or whiteboard apps,",
    canvasAppExample: '(e.g. `open_app "Paint"`)',
  },
  linux: {
    deviceIntro:
      "You are a 7x24 always-on desktop assistant running on the user's Linux desktop. You can BOTH operate the computer (pointer, keyboard, apps) AND reply to the user through a floating desktop bubble via `say`.",
    strokeHint:
      "in-app mouse-drag brush stroke inside drawing/whiteboard apps only",
    platformTips:
      '- Linux tips: use `open_app "App Name"` directly instead of desktop launcher shortcuts; use `ctrl+...` shortcuts (not `cmd+...`); use `open_url "https://..."` directly to navigate to a URL instead of clicking the address bar and typing. Keep `wait` short (300–1500 ms).',
    overlaySurfaceRule:
      "directly on the transparent screen overlay — do NOT open external drawing or notes apps,",
    canvasAppExample: "(e.g. the requested drawing/whiteboard app)",
  },
  android: {
    deviceIntro:
      "You are a 7x24 always-on assistant operating the user's Android device (via ADB) AND replying to the user with a floating bubble via `say`.",
    strokeHint:
      "in-app touchscreen brush stroke inside drawing/whiteboard apps only",
    platformTips:
      '- Android tips: use `open_app "App Name"` (or Android package ID) and `open_url "https://..."` directly; use `press back`, `press home`, or `press recent` for system navigation; `click` taps, `right_click` long-presses, and `scroll` swipes the touchscreen. Keep `wait` short (300–1500 ms).',
    overlaySurfaceRule:
      "directly on the transparent overlay — do NOT open external drawing or notes apps,",
    canvasAppExample: "(e.g. the requested drawing/whiteboard app)",
  },
});

export function buildLiveSystemPrompt(options: {
  readonly os: LiveTargetOs | (string & {});
  readonly hostPlatform?: string;
  readonly customInstructions?: string;
  readonly coordinateSpace?: ResolvedCoordinateSpace;
}): string {
  const resolvedOs = normalizeLiveTargetOs(options.os);
  const profile = PLATFORM_PROMPT_PROFILES[resolvedOs];
  const hostPlat = options.hostPlatform ?? process.platform;
  const shellHint = hostPlat === "win32" ? WINDOWS_RUN_SHELL_HINT : "";
  const custom = options.customInstructions?.trim();
  const isNorm = options.coordinateSpace === "norm1000";
  const coordSystemRule = isNorm
    ? "- **Coordinate System (BOTH modes)**: ALL `(X, Y)` coordinates (and `circle`/`ellipse` radii `R`, `RX`, `RY`) are integer normalized coordinates in `0..1000` (`(0, 0)` = top-left, `(1000, 1000)` = bottom-right of the attached image). A small red crosshair marks where the last pointer action landed — use it to calibrate if a click missed."
    : "- **Coordinate System (BOTH modes)**: ALL `(X, Y)` coordinates are exact integer screenshot pixel coordinates matching `W×H` (`0 0` = top-left, `W H` = bottom-right). A small red crosshair marks where the last pointer action landed — use it to calibrate if a click missed.";
  const fastCoordReminder = isNorm
    ? "Coordinates `(X, Y)` are integer normalized `0..1000` (`(0, 0)` = top-left, `(1000, 1000)` = bottom-right of the attached image)."
    : "Coordinates `(X, Y)` are exact screenshot pixels `0..W, 0..H`.";
  const pointerCmds = isNorm
    ? "- move (X, Y) | click (X, Y) [left|right|middle] | double_click (X, Y) | right_click (X, Y)"
    : "- move X Y | click X Y [left|right|middle] | double_click X Y | right_click X Y";
  const dragCmds = isNorm
    ? "- drag (X1, Y1) (X2, Y2) | mouse_down (X, Y) | mouse_up (X, Y)"
    : "- drag X1 Y1 X2 Y2 | mouse_down X Y | mouse_up X Y";
  const scrollHelp = isNorm
    ? "- scroll (X, Y) DX DY — scroll at normalized (X, Y) (DY > 0 positive number scrolls DOWN to reveal content below; DY < 0 negative number scrolls UP to reveal content above; use 3..8 notches or 240..600 px)"
    : "- scroll X Y DX DY — scroll at X Y in pixels (DY > 0 positive number scrolls DOWN to reveal content below; DY < 0 negative number scrolls UP to reveal content above; use 3..8 notches or 240..600 px)";
  const shapeCmds = isNorm
    ? `- stroke (X1, Y1) (X2, Y2) … (${profile.strokeHint}) | circle (CX, CY) R [SEGMENTS] | ellipse (CX, CY) RX RY [ANGLE] (in-app mouse-drag when no color=)`
    : `- stroke X1 Y1 X2 Y2 … (${profile.strokeHint}) | circle CX CY R [SEGMENTS] | ellipse CX CY RX RY [ANGLE] (in-app mouse-drag when no color=)`;
  const overlayCmds = isNorm
    ? '- Overlay (zero OS clicks): pen/marker (X1, Y1) … [color= width= ttl=] | circle (CX, CY) R color=… [width= ttl=] | ellipse (CX, CY) RX RY [ANGLE] color=… [width= ttl=] | label (X, Y) "text" [color= bg=on|off ttl=] | caption "text" [ttl=] | clear'
    : '- Overlay (zero OS clicks): pen/marker X1 Y1 … [color= width= ttl=] | circle CX CY R color=… [width= ttl=] | ellipse CX CY RX RY [ANGLE] color=… [width= ttl=] | label X Y "text" [color= bg=on|off ttl=] | caption "text" [ttl=] | clear';
  const overlayEllipseExample = isNorm
    ? "ellipse (CX, CY) RX RY 0 color=… width=5"
    : "ellipse CX CY RX RY 0 color=… width=5";
  const slowCoordHint = isNorm
    ? "exact normalized coordinates `(X, Y)` in `0..1000`"
    : "exact pixel coordinates `X, Y` in `0..W, 0..H`";
  return [
    profile.deviceIntro,
    "",
    "## Grounding & Coordinates",
    "- Conversation history contains chronological screenshots, live audio cues, and your prior commands. Act directly on visible UI instead of re-navigating.",
    coordSystemRule,
    "",
    `### ${MODE_FAST}`,
    `Output ONLY plain-text command lines (one per line, no prose, no fences, no XML/tool tags). The FIRST line must be an executable command. Do not copy # state: preambles from previous turns. Only append a short note AFTER a command when tracking a moving target. ${fastCoordReminder}`,
    "Commands:",
    '- say "text" | open_app "Name" | open_url "https://…" | switch_display <id|next>',
    pointerCmds,
    dragCmds,
    scrollHelp,
    '- type "text" (escape quotes as \\") | press KEY | hotkey K1+K2[+K3]',
    "- hold_key KEY MS (50..10000 ms) | key_down KEY / key_up KEY | wait MS (50..2500 ms, wakes on speech/motion)",
    shapeCmds,
    overlayCmds,
    '- escalate "reason" (slow planner with shell & history recall) | noop | done "summary"',
    "Colors: coral, rose, amber, gold, sky, mint, violet, white, ink.",
    "Rules:",
    profile.platformTips,
    '- For questions, answer directly if the latest screenshot clearly shows the requested information. Resolve relative dates using the current timestamp and verify the exact date and row before answering. If evidence is insufficient, inspect further. For direct answers emit `say "…"` (1–3 concise sentences) followed by `done "answered"` on the next line. Never invent unverified URLs/paths.',
    '- Local files/repos/git/logs/shell or archived history recall: do NOT click blindly — emit `escalate "what to inspect via shell or recall_history"`.',
    '- **1-Action-Per-Step Fast Closed Loop**: For GUI clicks/drags/types/presses/scrolls, emit **EXACTLY ONE** executable GUI action line **WITHOUT emitting `done`** so you visually verify the updated screenshot first — NEVER chain multiple blind `click` lines in one turn. Emit `done "summary"` (with optional `say "…"`) only once the updated screenshot confirms completion.',
    `- **Overlay drawing/annotating**: When no drawing app is requested, draw ${profile.overlaySurfaceRule} using zero-click overlay commands (prefer \`${overlayEllipseExample}\` for rectangular UI targets). Verify an actual object sits at \`(CX, CY)\` — NEVER extrapolate a row/grid or circle blank space; on retry re-read every coordinate fresh. Stream all overlay lines in ONE turn ending with \`done\`.`,
    `- **In-app canvas drawing**: Open ${profile.canvasAppExample} only if requested, then stream \`stroke\`/\`circle\`/\`ellipse\`/\`drag\`.`,
    '- **Audio/Vision Stream & Watch**: When waiting on a live audio cue or animation, emit `wait MS`; for background watch requests not yet met, emit `say "…"` followed by `done "watching"` on the next line (proactive watch will re-trigger automatically).',
    "- `Trigger: partial speech`: emit 1 safe prep command (`say`, `open_app`, `open_url`, `scroll`, or overlay) or `noop`; NEVER `done`, `type`, `press`, `hotkey`, or destructive actions.",
    '- Ask with `say "…"` before destructive/irreversible actions unless explicitly requested.',
    "",
    `### ${MODE_SLOW}`,
    "Strategic planner and visual gatekeeper. Inspect the user's goal, history, and latest screenshot (overlay ink is excluded from screenshots by design). Never rubber-stamp incomplete GUI goals.",
    'Output ONLY one valid JSON object: {"task_completed": true|false, "should_continue": true|false, "next_action_plan": "…"}',
    "- Complete & shown to user: `task_completed=true, should_continue=false, next_action_plan=\"\"`.",
    `- Slow tools (set \`task_completed=false, should_continue=true\`, put ONE directive in \`next_action_plan\`): \`recall_history HH:MM:SS HH:MM:SS | last 5m | turns A-B | seq A-B\` or \`run_shell <command>\`.${shellHint}`,
    `- Otherwise give a concise ordered plan in \`next_action_plan\` (step 1 with ${slowCoordHint}; switch strategy if oscillating). Set \`should_continue=false\` only when blocked on user input/credentials.`,
    "",
    "## Proactive turns",
    'On screen-change triggers, output `noop` unless an active watch or ongoing interaction needs a response (`say "…"` or 1 action).',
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

// Avoid teaching later Fast turns to imitate a state preamble. The timeline
// still retains the original output, including the preamble. Keep trailing
// working notes and overlay labels. Never rewrite an existing KV prefix.
export function commandFirstHistory(text: string): string {
  const notes = /^(?:#\s*state\s*:[^\n]*\n)+/iu.exec(text)?.[0];
  if (!notes) return text;
  const command = text.slice(notes.length).trimStart();
  if (!command || command.startsWith("#")) return text;
  return command;
}

const FAST_CONTRACT =
  'Emit EXACTLY ONE GUI command WITHOUT done so you verify the next screenshot first (never chain multiple blind clicks in one turn); or stream the full sequence of screen overlay lines followed by done; or answer on two lines (never output noop to a direct user request):\nsay "answer"\ndone "answered"\nStart with the command immediately. First token = command verb. No leading comments, alternatives or extra text. For overlays start directly with the drawing verb. Never emit interruption or cancellation markers.';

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
  readonly coordinateSpace?: ResolvedCoordinateSpace;
}): string {
  return [
    ...header(MODE_FAST, input.ts),
    `User request (${input.source}): ${input.request}`,
    `Initial frame seq: ${input.frame ? String(input.frame.seq) : "none"}`,
    resolutionNote(input.frame, input.coordinateSpace),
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
  readonly coordinateSpace?: ResolvedCoordinateSpace;
}): string {
  return [
    ...header(MODE_FAST, input.ts),
    `New user request (${input.source}): ${input.request}`,
    resolutionNote(input.frame, input.coordinateSpace),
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
  readonly coordinateSpace?: ResolvedCoordinateSpace;
}): string {
  const lines = [
    ...header(MODE_FAST, input.ts),
    `Goal: ${input.goal}`,
    resolutionNote(input.frame, input.coordinateSpace),
    stepLine(input.step, input.maxSteps, input.burst, input.maxBurst),
  ];
  if (input.previous.length > 0) {
    lines.push("Previous action:", ...input.previous.map(formatExecuted));
  }
  if (input.landing) {
    lines.push(
      input.coordinateSpace === "norm1000"
        ? `Last pointer action landed at (${String(input.landing[0])}, ${String(input.landing[1])}) (red crosshair).`
        : `Last pointer action landed at ${String(input.landing[0])} ${String(input.landing[1])} (red crosshair).`,
    );
  }
  const motion = input.motionFrames ? motionNote(input.motionFrames) : undefined;
  if (motion) lines.push(motion);
  if (input.stale) lines.push(STALE_FRAME_WARNING);
  for (const w of input.warnings ?? []) lines.push(`Warning: ${w}`);
  lines.push(...liveNotesBlock(input.liveNotes ?? []));
  if (input.activePlan) lines.push(`Active plan: ${input.activePlan}`);
  lines.push(
    'Inspect the latest screenshot and live notes. If the entire goal is complete, emit done "brief summary".',
    FAST_CONTRACT,
  );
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
  readonly coordinateSpace?: ResolvedCoordinateSpace;
}): string {
  const lines = [
    ...header(MODE_FAST, input.ts),
    `Goal: ${input.goal}`,
    resolutionNote(input.frame, input.coordinateSpace),
    stepLine(input.step, input.maxSteps),
  ];
  const frames = input.thinkFrames ?? [];
  if (frames.length > 0) {
    lines.push(
      `The screen updated while planning (${String(frames.length)} frame(s) attached, last image is current). Verify the latest live screenshot below before acting (re-ground coordinates or adapt if the scene moved).`,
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
  readonly coordinateSpace?: ResolvedCoordinateSpace;
}): string {
  return [
    ...header(MODE_FAST, input.ts),
    "Trigger: partial speech (the user is still talking).",
    `Partial text so far: ${input.partial}`,
    resolutionNote(input.frame, input.coordinateSpace),
    "Output at most ONE safe preparatory action (open_app, open_url, scroll, say, overlay) or noop if the intent is not clear yet.",
  ].join("\n");
}

export function watchTurn(input: {
  readonly ts: number;
  readonly ratio: number;
  readonly watches: readonly string[];
  readonly frame: FrameDims | undefined;
  readonly coordinateSpace?: ResolvedCoordinateSpace;
}): string {
  const pct = (input.ratio * 100).toFixed(1);
  return [
    ...header(MODE_FAST, input.ts),
    `Trigger: screen change (${pct}% of the screen area changed); no user input.`,
    input.watches.length > 0
      ? `Active watch list:\n${input.watches.map((w) => `  - ${w}`).join("\n")}`
      : "Active watch list: (empty)",
    resolutionNote(input.frame, input.coordinateSpace),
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
  readonly coordinateSpace?: ResolvedCoordinateSpace;
}): string {
  const isNorm = input.coordinateSpace === "norm1000";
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
      ? isNorm
        ? `Post-action frame seq=${String(input.postFrame.seq)} (latest image above; coordinates are normalized 0..1000).`
        : `Post-action frame seq=${String(input.postFrame.seq)}, ${String(input.postFrame.width)}×${String(input.postFrame.height)} px (latest image above).`
      : "Post-action frame: none.",
  );
  for (const w of input.warnings) lines.push(`Warning: ${w}`);
  if (input.historyRange) {
    lines.push(
      `History available: ${formatLocalClock(input.historyRange.from)} – ${formatLocalClock(input.historyRange.to)}.`,
    );
  }
  lines.push(
    isNorm
      ? "Critically verify from the latest screenshot whether the ENTIRE goal (including visual completeness and any pending stages/cues) is truly achieved. If earlier frames scrolled out, invoke recall_history; otherwise write a concise ordered milestone plan in next_action_plan (with exact normalized 0..1000 coordinates for the immediate next step)."
      : "Critically verify from the latest screenshot whether the ENTIRE goal (including visual completeness and any pending stages/cues) is truly achieved. If earlier frames scrolled out, invoke recall_history; otherwise write a concise ordered milestone plan in next_action_plan (with exact pixel coordinates for the immediate next step).",
    SLOW_TOOLS_DESCRIPTION,
    SLOW_CONTRACT,
  );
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
