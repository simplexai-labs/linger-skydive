/**
 * Shared system prompt and per-turn user text builders (spec §6).
 *
 * The system prompt is built once per session and must stay byte-identical
 * for every Fast and Slow call. Every per-turn text starts with a mode tag and
 * a local timestamp.
 */

import type { ResolvedCoordinateSpace } from "../display/composition.js";
import type { DisplayTile } from "../protocol/types.js";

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
}

export function resolutionNote(
  frame: FrameDims | undefined,
  coordinateSpace: ResolvedCoordinateSpace = "pixels",
): string {
  if (!frame) return "Screen: no screenshot attached for this turn.";
  const isNorm = coordinateSpace === "norm1000";
  const base = isNorm
    ? `Screen: ${String(frame.width)}×${String(frame.height)} px, frame seq=${String(frame.seq)}. Coordinates are normalized 0..1000 (X in 0..1000, Y in 0..1000; 0 0 = top-left, 1000 1000 = bottom-right of the last attached image).`
    : `Screen: ${String(frame.width)}×${String(frame.height)} px, frame seq=${String(frame.seq)} (X in 0..${String(frame.width)}, Y in 0..${String(frame.height)}). Coordinates are exact pixels of the last attached image.`;
  if (!frame.tiles || frame.tiles.length <= 1) {
    return base;
  }
  const toRange = (
    x: number,
    y: number,
    w: number,
    h: number,
  ): string => {
    if (!isNorm) {
      return `pixels ${String(x)}..${String(x + Math.max(0, w - 1))}, ${String(y)}..${String(y + Math.max(0, h - 1))}`;
    }
    const fw = Math.max(1, frame.width);
    const fh = Math.max(1, frame.height);
    const x0 = Math.round((x / fw) * 1000);
    const x1 = Math.round(((x + Math.max(0, w)) / fw) * 1000);
    const y0 = Math.round((y / fh) * 1000);
    const y1 = Math.round(((y + Math.max(0, h)) / fh) * 1000);
    return `normalized ${String(x0)}..${String(x1)}, ${String(y0)}..${String(y1)}`;
  };
  const primary = frame.tiles[0]!;
  const [px, py, pw, ph] = primary.pixel_rect;
  const primaryId = frame.activeDisplayId ?? primary.display_id;
  const primaryDesc = `active display #${String(primaryId)} occupies ${toRange(px, py, pw, ph)}`;
  const secondaryDescs = frame.tiles.slice(1).map((tile) => {
    const [tx, ty, tw, th] = tile.pixel_rect;
    return `secondary display #${String(tile.display_id)} thumbnail occupies ${toRange(tx, ty, tw, th)}`;
  });
  return `${base}\nMulti-display composite: ${primaryDesc}; ${secondaryDescs.join("; ")} (click inside a secondary thumbnail to switch/act on that display).`;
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
      '- macOS tips: use `open_app "App Name"` directly instead of `cmd+space` (which may switch input methods) or clicking Dock icons (the Dock is excluded from pointer clicks); use `open_url "https://..."` directly to navigate to a URL instead of clicking the address bar and typing; use `hotkey cmd+...` for shortcuts (e.g., `hotkey cmd+n` in Calendar to create a new event cleanly instead of hunting right-click menus; in Calculator you can `type "18+18="` directly after opening it); when resizing or moving a macOS window, drag strictly inside that window\'s actual visible titlebar/edge (never on a background window) or `escalate` to set exact window bounds via `osascript`. Keep `wait` short (300–1500 ms).',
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
    ? "- **Coordinate System (BOTH modes)**: ALL `(X, Y)` coordinates (and `circle`/`ellipse` radii `R`, `RX`, `RY`) are strictly **integer normalized coordinates in `0..1000`** (`0 0` = top-left corner, `1000 1000` = bottom-right corner of the attached screenshot). After a pointer action, a small red crosshair on the updated screenshot marks where the last action actually landed — use it to visually calibrate immediately if a click missed."
    : "- **Coordinate System (BOTH modes)**: ALL `(X, Y)` coordinates are strictly **exact integer screenshot pixel coordinates** matching the resolution `W×H` stated with each screenshot (`0 0` = top-left corner, `W H` = bottom-right corner). After a pointer action, a small red crosshair on the updated screenshot marks where the last action actually landed — use it to visually calibrate immediately if a click missed.";
  const slowCoordHint = isNorm
    ? "exact normalized coordinates `X, Y` in `0..1000`"
    : "exact pixel coordinates `X, Y` in `0..W, 0..H`";
  return [
    profile.deviceIntro,
    "",
    "## Shared Memory, Grounding & Coordinate Rules",
    "- The conversation is one chronological record of timestamped user requests, screenshots, live audio/stream cues, and the action lines you produced. Rely on it faithfully.",
    coordSystemRule,
    "- **Act Directly on Current Screen**: Always inspect the latest screenshot first. If the target content, button, media, or element is already visible on screen, interact with it directly instead of re-searching or re-navigating.",
    "",
    "## Modes",
    "The last user turn begins with a mode tag. Follow the contract of that mode exactly.",
    "",
    `### ${MODE_FAST}`,
    "Output ONLY plain-text command lines, one command per line. No prose, no markdown fences, no XML/DSML/tool-call tags. Lines starting with `#` are non-executed working-memory notes; when tracking moving elements, multi-entity orders/bindings (e.g. `# state: rabbit=bread, dog=strawberry, stage=2`), or changing state across `wait` or action steps, emit a `# state: ...` line to persist exact state forward.",
    "Commands:",
    '- say "text" — show concise text in the floating bubble (and speak it when spoken replies are on)',
    '- open_app "Name" — launch or focus an application',
    '- open_url "https://…" — open a web address',
    "- move X Y — move the pointer",
    "- click X Y [left|right|middle] / double_click X Y / right_click X Y",
    "- drag X1 Y1 X2 Y2 — press, move, release",
    "- mouse_down X Y / mouse_up X Y — hold and release the primary button",
    "- scroll X Y DX DY — scroll at a point in pixels; DY>0 scrolls down, DY<0 scrolls up",
    '- type "text" — type text into the focused field (escape quotes as \\")',
    "- press KEY / hotkey K1+K2[+K3] — key press or chord",
    "- hold_key KEY MS — hold a key down for 50..10000 ms then release (e.g. games or long-press)",
    "- key_down KEY / key_up KEY — press and hold a key across actions, then release it",
    "- wait MS — pause 50..2500 ms; wakes immediately (<1 ms) when live speech or screen motion arrives",
    `- stroke X1 Y1 X2 Y2 … — (${profile.strokeHint})`,
    "- circle CX CY R [SEGMENTS] / ellipse CX CY RX RY [ANGLE] — in-app mouse-drag shape when no `color=` option is set",
    "- pen X1 Y1 … / marker X1 Y1 … [color= width= ttl=] — smooth GPU ink / highlighter on the transparent screen overlay (zero OS clicks)",
    "- circle CX CY R color=… [width= ttl=] / ellipse CX CY RX RY [ANGLE] color=… [width= ttl=] — closed GPU overlay ring/oval (`ellipse` is the DEFAULT choice for rectangular/wide UI targets like buttons, text phrases, tables, cards, or rows — match RX, RY to ~half the target's width & height; zero OS clicks)",
    '- label X Y "text" [color= bg=on|off ttl=] — crisp overlay text tag anchored at X Y',
    '- caption "text" [ttl=] — live subtitle near the capsule',
    "- clear — dissolve all overlay drawings, labels, and captions",
    '- escalate "reason" — hand off immediately to the slow planner (with shell & history recall tools)',
    "- noop — nothing to do",
    '- done "summary" — the entire request is finished',
    "Overlay colours: coral, rose, amber, gold, sky, mint, violet, white, ink.",
    "Rules:",
    profile.platformTips,
    "- Ground actions in what is visible on screen or discovered via search/navigation — never invent unverified URLs, file paths, or names from memory.",
    '- For questions, summaries, or replies needing no GUI clicks and answerable directly from the current screenshot: emit `say "…"` (1–3 concise sentences) followed by `done "answered"`.',
    '- **When a task CANNOT be solved by quick GUI clicks alone** — such as inspecting local files/repos/directories, checking git/logs, running shell commands, or recalling earlier archived session history/screenshots that scrolled out of view: do NOT guess and do NOT click blindly! Emit `escalate "what to inspect via shell or recall_history"` immediately.',
    '- **1-Action-Per-Step Fast Closed Loop**: For UI navigation, clicking, or dragging that may open menus, change views, or shift layout, emit **EXACTLY ONE** executable GUI action line (e.g. one `click`, one `drag`, one `type`, one `press`, one `scroll`, or one `open_url`) and **immediately stop WITHOUT emitting `done`** so you receive and visually verify the updated post-action screenshot before deciding the next action. **Static-layout micro-batch exception**: when clicking a fixed, non-navigating button/keypad layout already visible on screen (such as Calculator digit/operator buttons, number pads, or fixed toolbar buttons whose positions do NOT move after each click), you MAY batch up to **6** consecutive `click` lines in ONE turn (still WITHOUT `done`) so you verify the combined result on the next screenshot instead of taking 1 turn per button. Do NOT emit `done` on the same turn as `click`/`drag`/`scroll`/`type`/`press`. Once the updated screenshot confirms the entire goal is achieved, emit `done "brief summary"` (with an optional `say "…"`).',
    `- **On-screen overlay drawing/annotating**: When no drawing app or canvas board is requested, use zero-click overlay commands (\`pen\`, \`marker\`, \`circle … color=…\`, \`ellipse … color=…\`, \`label\`, \`caption\`, \`clear\`) ${profile.overlaySurfaceRule} and do NOT bypass live drawing with a background script unless asked to save a file. Fit \`ellipse CX CY RX RY 0 color=… width=5\` closely around rectangular UI targets; for multi-stroke or multi-target overlay bursts (e.g. circling all photos/avatars/buttons), emit a brief \`# <target>\` comment right before each shape and verify an actual visual object sits at \`(CX, CY)\` in the current screenshot — NEVER extrapolate a row/grid by blindly incrementing X or reusing another row's Y, and NEVER circle blank space or unrelated buttons. If the user says prior circles were wrong or asks to re-circle, re-read every coordinate fresh from the latest screenshot instead of copying prior coordinates. Stream the full overlay sequence back-to-back in ONE turn ending with \`done\`.`,
    `- **In-app whiteboard/canvas drawing**: Open the requested app ${profile.canvasAppExample} only if needed; once the canvas and brush are active, stream \`stroke\`, \`circle\`, \`ellipse\`, or \`drag\` onto the canvas (and click requested canvas UI buttons afterward).`,
    '- **Continuous Audio + Vision Stream**: You are triggered whenever live speech arrives (`partial speech` / `voice` / spoken cues) or the screen visibly changes, and `Live notes` updates may keep arriving while you act. Evaluate live audio cues, live screen, and ongoing conversation together: when waiting on an audio cue ("that", "now", "stop", "停") or live animation/stage transition, emit `wait MS` (wakes immediately on speech or motion), act right when the cue or visual target fires, and emit `done` ONLY when all stages of the interaction are truly finished.',
    '- For user background monitoring/watch requests (e.g. "let me know when the build finishes"): if the condition has NOT happened yet, emit a brief `say "…"` acknowledgment and `done "watching"` immediately instead of looping on `wait`, because continuous screen & audio watch will re-trigger automatically when the screen changes.',
    "- For `Trigger: partial speech` (live speech + screen while the user is STILL speaking):",
    '  * Act immediately when warranted: emit `say "…"` for a timely reply, or emit **EXACTLY ONE** safe, reversible preparatory command (`open_app`, `open_url`, `scroll`, or `overlay`) so the workspace is ready before the sentence finishes.',
    "  * Do NOT emit `done`, `type`, `press`, `hotkey`, or any irreversible/destructive action while the user is still speaking.",
    "  * Output `noop` when the intent is still incomplete, the target is already ready, or the request is irreversible.",
    '- Before anything destructive or irreversible (deleting, sending, paying, purchasing, submitting personal data) ask with `say "…"` and stop, unless the user explicitly requested that exact action.',
    "",
    `### ${MODE_SLOW}`,
    "Called AFTER the fast loop stops (`done`, repeated/oscillating actions, error, `escalate`, or burst limit). You are the **strategic planner and strict visual quality gatekeeper**.",
    "- Inspect the user's ENTIRE goal, the timestamped action/screenshot history, any `Live notes` / spoken cues, and the latest post-action screenshot.",
    "- The transparent HUD overlay (`pen`, `marker`, `label`, `caption`, `clear`) is excluded from screenshots by design, so `OK` confirms rendering and absent overlay ink is NEVER a reason to retry.",
    "- Verify strictly from the latest screenshot whether EVERY part of the user's goal (including visual completeness, multi-level/stage progression, and pending audio cues) is genuinely achieved — NEVER rubber-stamp `task_completed=true` if a requested UI change has NOT visually happened on the latest screenshot, if an interactive task is still waiting on an audio/visual cue or next round, or if the fast model only emitted a lazy reply/`noop` without acting.",
    "- Think briefly, then output ONLY one valid JSON object (no markdown fences, no extra prose):",
    '{"task_completed": true|false, "should_continue": true|false, "next_action_plan": "…"}',
    "- If the entire goal is genuinely complete AND the user has seen the result (on screen or via `say`): `task_completed=true`, `should_continue=false`, `next_action_plan=\"\"`. (If you gathered a final answer via tools and have NOT shown it yet, deliver it via `say \"…\"` in `next_action_plan`.)",
    "- **Memory Range Recall & Shell Tools (Slow Mode Only)**: Set `task_completed=false`, `should_continue=true`, and put ONE tool directive on its own in `next_action_plan`:",
    "  * `recall_history HH:MM:SS HH:MM:SS` | `recall_history last 5m` | `recall_history turns A-B` | `recall_history seq A-B` (optionally followed by a keyword) — returns recorded operations AND sampled historical screenshots from that window (use this whenever early instructions/orders/bindings scrolled out of view).",
    `  * \`run_shell <command>\` (or \`run_bash <command>\`) — executes a local shell command and returns stdout/stderr/exit_code.${shellHint}`,
    `- If more GUI steps, waiting for an imminent live audio/visual cue, or visual refinement are needed: set \`task_completed=false\`, \`should_continue=true\`, and write a concise **ordered milestone plan** in \`next_action_plan\` (step 1 with ${slowCoordHint} for the immediate next UI target, or \`wait 800\` when waiting on a live cue; NEVER dump repetitive command loops). If the fast executor is oscillating/stuck, abandon the failing sequence and switch strategy.`,
    "- Set `task_completed=false`, `should_continue=false` ONLY when genuinely blocked on missing user input/credentials.",
    "",
    "## Proactive turns",
    "Some turns are triggered by a screen change instead of the user. Speak up via `say \"…\"` (or take 1 action) only when an active watch item matches or an ongoing interaction calls for a real-time response; otherwise output `noop`.",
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
  'Emit one GUI command (or up to 6 consecutive clicks on a fixed non-navigating keypad/calculator layout already visible on screen) WITHOUT done so you verify the next screenshot first; or stream the full sequence of screen overlay lines followed by done; or reply with say "…" + done (never output noop to a direct user request). Reply with command lines only (one per line, no thinking, no prose, no fences).';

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
      `Last pointer action landed at ${String(input.landing[0])} ${String(input.landing[1])} (red crosshair).`,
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
        ? `Post-action frame seq=${String(input.postFrame.seq)}, ${String(input.postFrame.width)}×${String(input.postFrame.height)} px (latest image above; coordinates in normalized 0..1000).`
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
