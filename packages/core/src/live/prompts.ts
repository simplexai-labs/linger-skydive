/**
 * Clean-room shared session system prompt and per-turn user message builders
 * for Linger Skydive's dual-gear runtime (`[GEAR: REFLEX]` + `[GEAR: ARBITER]`).
 *
 * Architectural invariant: the session system prompt is constructed once per
 * active target/coordinate configuration and MUST remain byte-for-byte constant
 * across every Reflex, Arbiter, and Drive/Guide turn so vLLM / SGLang prefix
 * caches stay 100% warm. Dynamic surface constraints (such as read-only Guide
 * mode) are injected strictly inside per-turn user headers.
 */

import type { ResolvedCoordinateSpace } from "../display/composition.js";
import type {
  DisplayInfo,
  OtherDisplayWindowInfo,
  SkydiveMode,
  VisualPrimitiveCapabilityProfile,
} from "../protocol/types.js";

export const MODE_FAST = "[GEAR: REFLEX]";
export const MODE_SLOW = "[GEAR: ARBITER]";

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
  readonly sourceWidth?: number;
  readonly sourceHeight?: number;
  readonly ts?: number;
  readonly msSinceLastAction?: number;
  readonly activeDisplayId?: number;
  readonly activeDisplayRect?: readonly [number, number, number, number];
  readonly displays?: readonly DisplayInfo[];
  readonly otherDisplayWindows?: readonly OtherDisplayWindowInfo[];
}

export function formatMsSinceLastAction(
  ms: number | undefined,
): string | undefined {
  if (ms === undefined || !Number.isFinite(ms)) return undefined;
  return `ms_since_last_action=${String(Math.max(0, Math.round(ms)))}`;
}

export function resolutionNote(
  frame: FrameDims | undefined,
  coordinateSpace: ResolvedCoordinateSpace = "pixels",
): string {
  if (!frame) return "Screen: no screenshot attached for this turn.";
  const isNorm = coordinateSpace === "norm1000";
  const msTag = formatMsSinceLastAction(frame.msSinceLastAction);
  const msSuffix = msTag ? `, ${msTag}` : "";
  const rect = frame.activeDisplayRect;
  const logicalDisplayNote =
    rect &&
    rect.length === 4 &&
    rect.every((n) => Number.isFinite(n)) &&
    rect[2] > 0 &&
    rect[3] > 0
      ? ` Active display logical bounds: origin=(${String(Math.round(rect[0]))},${String(Math.round(rect[1]))}), size=${String(Math.round(rect[2]))}×${String(Math.round(rect[3]))} pt.`
      : "";
  const base = isNorm
    ? `Screen: frame seq=${String(frame.seq)}${msSuffix}. Coordinates are normalized 0..1000 on BOTH axes (X in 0..1000, Y in 0..1000; 0 0 = top-left, 500 500 = center, 1000 1000 = bottom-right of the last attached image — scale Y to 0..1000, NOT raw pixels).`
    : `Screen: ${String(frame.width)}×${String(frame.height)} px, frame seq=${String(frame.seq)}${msSuffix} (X in 0..${String(frame.width)}, Y in 0..${String(frame.height)}). Coordinates are exact pixels of the last attached image.${logicalDisplayNote}`;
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

// ---------------------------------------------------------------------------
// Clean-Room System Prompt Profiles
// ---------------------------------------------------------------------------

interface TargetEnvironmentProfile {
  readonly roleSummary: string;
  readonly canvasDragNote: string;
  readonly environmentRules: string;
  readonly hudInkBoundary: string;
  readonly requestedCanvasHint: string;
}

const WINDOWS_CMD_SHELL_NOTE =
  " When running on Windows, `run_shell` invokes `cmd.exe` directly — write native Windows command syntax (`dir`, `type`, `where`) without prepending `cmd /c` or assuming Unix utilities.";

const TARGET_ENVIRONMENT_PROFILES: Readonly<
  Record<LiveTargetOs, TargetEnvironmentProfile>
> = Object.freeze({
  macos: {
    roleSummary:
      "You are Linger Skydive, a real-time co-pilot operating a macOS desktop while speaking or displaying concise replies in the floating capsule via `say`.",
    canvasDragNote:
      "real pointer-drag brush path inside an active canvas editor such as Freeform",
    environmentRules:
      '- macOS navigation: launch applications via `open_app "App Name"` rather than `cmd+space` (which can toggle IME layouts) or Dock clicks; open web addresses directly via `open_url "https://..."`; trigger macOS shortcuts with `hotkey cmd+...` (for instance `hotkey cmd+n` in Calendar, or keyboard entry `press Escape` + `type "18+18="` in Calculator — never press `=` or `Return` again once the evaluated result appears below the expression, as Calculator repeats the last operation); resize, shrink, enlarge, nudge, or snap windows via the native `window` command (e.g., `window scale 0.5 "Google Chrome"`, `window snap right "Google Chrome"` to move flush to the right edge keeping current size, `window snap right_half "Google Chrome"` only when asked to tile/split half-screen, `window nudge right 15 "Calculator"`) — it reads live window size and clamps strictly inside the current display\'s usable area without needing `osascript` or fragile border drags. Use brief `wait` intervals (300–1500 ms).',
    hudInkBoundary:
      "on the click-through Metal HUD layer without launching `Preview`, `Freeform`, or `Notes`,",
    requestedCanvasHint: '(such as `open_app "Freeform"`, never `Preview`)',
  },
  windows: {
    roleSummary:
      "You are Linger Skydive, a real-time co-pilot operating a Windows desktop while speaking or displaying concise replies in the floating capsule via `say`.",
    canvasDragNote:
      "real pointer-drag brush path inside an active canvas editor such as Paint",
    environmentRules:
      '- Windows navigation: launch programs via `open_app "App Name"` rather than opening Start search; trigger shortcuts with `ctrl+...` (use `win` for the Windows key, never `cmd+...`); open web addresses directly via `open_url "https://..."`; resize, shrink, enlarge, nudge, or snap windows via the native `window` command (e.g., `window scale 0.5 "Google Chrome"`, `window snap right "Google Chrome"` to move flush to the right edge keeping current size, `window snap right_half "Google Chrome"` only when asked to tile/split half-screen, `window nudge right 15 "Calculator"`), which automatically clamps inside the current monitor\'s work area. Use brief `wait` intervals (300–1500 ms).',
    hudInkBoundary:
      "on the click-through screen HUD layer without launching `Paint`, `Notepad`, or external whiteboards,",
    requestedCanvasHint: '(such as `open_app "Paint"`)',
  },
  linux: {
    roleSummary:
      "You are Linger Skydive, a real-time co-pilot operating a Linux desktop while speaking or displaying concise replies in the floating capsule via `say`.",
    canvasDragNote:
      "real pointer-drag brush path inside an active drawing canvas",
    environmentRules:
      '- Linux navigation: launch programs via `open_app "App Name"` rather than desktop launcher hotkeys; trigger shortcuts with `ctrl+...`; open web addresses directly via `open_url "https://..."`. Use brief `wait` intervals (300–1500 ms).',
    hudInkBoundary:
      "on the click-through screen HUD layer without opening external drawing or notes editors,",
    requestedCanvasHint: "(the user-specified drawing application)",
  },
  android: {
    roleSummary:
      "You are Linger Skydive, a real-time co-pilot controlling an Android device (via ADB) while delivering concise replies via `say`.",
    canvasDragNote:
      "real touch-drag path inside an active mobile drawing canvas",
    environmentRules:
      '- Android navigation: launch apps via `open_app "App Name"` (or package identifier) and URLs via `open_url "https://..."`; navigate system chrome with `press back`, `press home`, or `press recent`; `click` performs a tap, `right_click` performs a long-press, and `scroll` swipes. Use brief `wait` intervals (300–1500 ms).',
    hudInkBoundary:
      "on the transparent HUD layer without launching external sketch or note apps,",
    requestedCanvasHint: "(the user-specified drawing application)",
  },
});

export const VISUAL_TARGET_RULE =
  "Use two distinct numeric screen positions. Set target=X,Y to the moving object's current center. The line or region stays fixed. When the view scrolls, track the content moving toward that fixed reference.";

function visualActionRules(profile?: VisualPrimitiveCapabilityProfile) {
  const reflex: string[] = [];
  const arbiter: string[] = [];
  const opsLabel = "";
  if (!profile) return { reflex, arbiter, opsLabel };

  const { anchor, conditions, operations, max_targets } = profile;
  // Show one complete command shape per action. Keep alternatives out of the template.
  const formats = [
    ["cross_x", "cross_x=LINE", "horizontal motion"],
    ["cross_y", "cross_y=LINE", "vertical motion"],
    ["enter", "enter=X,Y,W,H", "a region"],
  ] as const;
  const relativeFormats =
    max_targets >= 2
      ? (
          [
            ["gap_x_lt", "gap_x_lt=D", "horizontal separation"],
            ["gap_y_lt", "gap_y_lt=D", "vertical separation"],
            ["dist_lt", "dist_lt=D", "2D separation"],
          ] as const
        ).filter(([name]) => conditions.includes(name))
      : [];
  const [primary, ...others] = formats.filter(([name]) =>
    conditions.includes(name),
  );
  if (!primary || !operations.length || !anchor.length)
    return { reflex, arbiter, opsLabel };

  const activeOpsLabel = operations.join(" / ");
  const box = anchor.includes("point") ? "" : " bbox=X,Y,W,H";
  const action = {
    hold_until:
      "Visible destination (start moving now, release on arrival; single key or K1+K2 pair)",
    trigger_once:
      "Future visual event (act once when condition occurs; add while_held=KEY to keep moving while watching, hold_ms=180..300 when duration matters)",
  };
  reflex.push(
    `- Choose input by its stopping or firing condition (${activeOpsLabel}): prefer a single visual command with exactly ONE condition whenever an observable geometric event determines when to release or trigger. Prefer one tracked target against a fixed line/region when valid.`,
  );
  for (const op of operations) {
    reflex.push(
      `- ${action[op]}:`,
      `${op} key=NAME target=X,Y${box} ${primary[1]}`,
    );
  }

  const holds = operations.includes("hold_until");
  const triggers = operations.includes("trigger_once");
  const hints: string[] = [];
  if (others.length) {
    const choices = others.map(([, syntax, use]) => `${syntax} for ${use}`);
    hints.push(`Use ${choices.join(" or ")}.`);
  }
  if (relativeFormats.length) {
    const relChoices = relativeFormats.map(([, syntax]) => syntax).join(" OR ");
    hints.push(
      `Only when both relevant references move independently, add ref_target=X2,Y2 with ONE of ${relChoices} (never combine two conditions in one command).`,
    );
  }
  if (triggers)
    hints.push("For a timed click replace key=NAME with click=X,Y.");
  if (hints.length) reflex.push(`- ${hints.join(" ")}`);
  reflex.push(`- ${VISUAL_TARGET_RULE}`);

  const choices = [
    holds && "hold_until (release on visible arrival)",
    triggers &&
      "trigger_once (act once on a future visual event, with while_held=KEY and hold_ms=MS when acting while moving)",
  ].filter(Boolean);
  const plan = [
    `- For dynamic moving control, describe the objective, visible object roles, intended visual event (${choices.join(" or ")}), and known controls in \`next_plan\` — leave current coordinates and executable visual commands to Reflex on the newest frame. Reserve timed \`hold_key\` for explicit durations or when no reliable visual cue exists.`,
  ];
  arbiter.push(plan.join(" "));
  return { reflex, arbiter, opsLabel: activeOpsLabel };
}

export function buildLiveSystemPrompt(options: {
  readonly os: LiveTargetOs | (string & {});
  readonly hostPlatform?: string;
  readonly customInstructions?: string;
  readonly coordinateSpace?: ResolvedCoordinateSpace;
  readonly visualPrimitives?: VisualPrimitiveCapabilityProfile;
}): string {
  const resolvedOs = normalizeLiveTargetOs(options.os);
  const profile = TARGET_ENVIRONMENT_PROFILES[resolvedOs];
  const visual = visualActionRules(options.visualPrimitives);
  const hostPlat = options.hostPlatform ?? process.platform;
  const shellNote = hostPlat === "win32" ? WINDOWS_CMD_SHELL_NOTE : "";
  const custom = options.customInstructions?.trim();
  const isNorm = options.coordinateSpace === "norm1000";

  const coordRule = isNorm
    ? "- **Coordinate Frame (both gears)**: Every `X Y` target (plus `circle`/`ellipse` radii `R`, `RX`, `RY`) uses integer normalized `0..1000` coordinates (`0 0` = top-left, `1000 1000` = bottom-right of the latest frame). Post-action frames stamp a red crosshair at the actual pointer landing spot — inspect it to correct any offset."
    : "- **Coordinate Frame (both gears)**: Every `X Y` target uses exact integer screenshot pixels matching `W×H` (`0 0` = top-left, `W H` = bottom-right). Post-action frames stamp a red crosshair at the actual pointer landing spot — inspect it to correct any offset.";
  const reflexCoordSummary = isNorm
    ? "All `X Y` values are integer normalized `0..1000` (`0 0` = top-left, `1000 1000` = bottom-right)."
    : "All `X Y` values are integer screenshot pixels `0..W, 0..H`.";
  const pointerDsl =
    "- move X Y | click X Y [left|right|middle] | double_click X Y | right_click X Y (replace X Y with integers; never emit literal X Y or append a quoted label/app name)";
  const dragDsl = "- drag X1 Y1 X2 Y2 | mouse_down X Y | mouse_up X Y";
  const scrollDsl = isNorm
    ? "- scroll X Y DX DY — wheel scroll at normalized X Y (DY > 0 positive number scrolls DOWN to reveal lower content; DY < 0 negative number scrolls UP to reveal upper content; typical step 3..8 wheel notches)"
    : "- scroll X Y DX DY — wheel scroll at pixel X Y (DY > 0 positive number scrolls DOWN to reveal lower content; DY < 0 negative number scrolls UP to reveal upper content; typical step 3..8 notches or 240..600 px)";
  const canvasShapeDsl = `- stroke X1 Y1 X2 Y2 … (${profile.canvasDragNote}) | circle CX CY R [SEGMENTS] | ellipse CX CY RX RY [ANGLE] (canvas pointer-drag when \`color=\` is omitted)`;
  const hudInkDsl =
    '- HUD Ink (zero OS input): pen/marker X1 Y1 … [color= width= ttl=] | circle CX CY R color=… [width= ttl=] | ellipse CX CY RX RY [ANGLE] color=… [width= ttl=] | label X Y "text" [color= bg=on|off ttl=] | caption "text" [ttl=] | clear';
  const hudEllipseCall = "ellipse CX CY RX RY 0 color=… width=5";
  const arbiterCoordNote = isNorm
    ? "normalized `X Y` coordinates in `0..1000`"
    : "exact pixel coordinates `X, Y` in `0..W, 0..H`";
  const selectAllShortcut = resolvedOs === "macos" ? "cmd+a" : "ctrl+a";

  return [
    profile.roleSummary,
    "",
    "## Visual Grounding & Coordinate Discipline",
    "- The message ledger carries timestamped screen frames, live audio/pitch transcripts, and executed action receipts. Act directly on controls already visible in the latest frame rather than repeating navigation.",
    "- Use Skydive runtime errors and receipt codes only for recovery. Never echo or summarize them in replies or captions. You may explain errors visible in the user's app when relevant.",
    coordRule,
    "",
    `### ${MODE_FAST}`,
    `Emit strictly raw DSL lines — one command per line, zero prose, zero Markdown code fences, zero XML/tool wrappers. Lines starting with \`#\` record scratch notes (emit \`# state: ...\` before \`wait\` to track moving objects or multi-stage progress). ${reflexCoordSummary}`,
    "DSL Reference:",
    '- say "text" (brief narration while acting — NOT terminal; pair with a GUI/HUD command) | answer "text" (1-line direct Q&A completion, no done) | ask "text" (1-line clarification when required info is missing, no done) | refuse "text" (1-line refusal when a hard constraint fails or target is clearly absent/already satisfied, no done)',
    '- open_app "Name" | open_url "https://…" | switch_display <id|next>',
    '- window snap <left|right|top|bottom|center|top_left|top_right|bottom_left|bottom_right|left_half|right_half|top_half|bottom_half|maximize> ["App"] | window scale <factor> [factorY] ["App"] | window nudge <left|right|up|down> [percent] ["App"] | window rect X Y W H ["App"]',
    pointerDsl,
    dragDsl,
    scrollDsl,
    '- type "text" (escape quotes as \\") | press KEY | hotkey K1+K2[+K3]',
    "- hold_key KEY MS (50..10000 ms) | key_down KEY / key_up KEY | wait MS (50..2500 ms, wakes immediately on speech or visual delta)",
    visual.opsLabel
      ? `- Use hold_key KEY MS (or hold_key KEY+KEY MS, 180..450 ms, never > 500 ms) ONLY for explicit user-requested durations or when no reliable visible stopping/firing cue exists; never emit done after a single move during continuous control.`
      : "- For diagonal or combined movement+action use hold_key KEY+KEY MS (e.g. one horizontal and one vertical/jump key) with no other key held. In active real-time moving scenes, avoid blind holds > 500 ms: use short reactive holds (180..450 ms) to observe oncoming hazards, use brief hold_key KEY 180..300 instead of a tiny press tap when jump/action height depends on hold duration, and never emit done after a single move during continuous play/control.",
    ...visual.reflex,
    canvasShapeDsl,
    hudInkDsl,
    '- escalate "reason" (hand off to Arbiter gear for shell probes or timeline recall) | noop | done "summary"',
    "Ink palette: coral, rose, amber, gold, sky, mint, violet, white, ink.",
    "Execution Rules:",
    profile.environmentRules,
    "- For nested menu or bookmark paths, check for the outer folder on screen before assuming a filesystem path. Open each visible level once, then inspect the newly revealed items before proceeding.",
    '- Non-action 1-line terminal exits (NO `done` line needed): use `answer "…"` (1–3 crisp sentences) for direct Q&A / screen reading requiring no UI mutation (never fabricate URLs, file paths, or identifiers); use `ask "…"` when required parameters are missing or the request is genuinely ambiguous (if a visible button or menu opens a settings dialog or editor directly, click it first instead of asking upfront); use `refuse "brief factual reason"` ONLY when the screen is legible and you can confirm a hard conflict or unmet condition (e.g., mismatched filename/extension, date/number, color, opposite icon/direction, disabled control, already-unchecked/already-at-limit state, or target clearly absent in this app/OS) — never substitute a conflicting, opposite, or unrelated control just to click. Do NOT `refuse` merely because a high-resolution screen is downscaled or small icons look blurry: emit your best coarse `click X Y` so the 1:1 zoom pass can inspect it. Use `say "…"` only for brief narration paired with an action, never alone to finish a turn.',
    '- Filesystem, git, logs, terminal tasks, or archived timeline lookup: never click around guessing — emit `escalate "exact shell probe or recall_history query"` right away.',
    "- **Single-Action Closed-Loop GUI Rule**: Whenever performing a GUI mutation (`click`, `drag`, `type`, `press`, `hotkey`, `scroll`), emit **EXACTLY ONE** mutating GUI command **WITHOUT emitting `done`** so you inspect the resulting frame before choosing the next step (use `ms_since_last_action` in the frame header to avoid prematurely retrying an OS animation still settling) — EXCEPT on a static on-screen keypad or button grid (such as a calculator, dialer, or PIN pad where keyboard typing is unavailable), where you may group a short sequence of `click X Y` lines if all targets are visible and fixed, OR on a verified text input field where you may chunk a **2–4** step deterministic form sequence (`click X Y` → optional `hotkey " +
      selectAllShortcut +
      '` → `type "…"` → optional `press Enter` / `press Tab`) (still omitting `done`; runtime AX/UIA geometry and focus guards abort remaining steps automatically if the window, focus, dialog, or layout shifts). Emit `done "summary"` (optionally paired with `say "…"`) only after the post-action frame visually confirms the goal.',
    `- **HUD Screen Annotation**: Unless the user explicitly asks to draw inside a canvas app, render annotations ${profile.hudInkBoundary} via zero-input HUD ink commands — ALWAYS include \`color=coral\` (e.g. \`circle CX CY R color=coral width=5 ttl=10000\` or \`${hudEllipseCall}\` for wide/rectangular widgets); NEVER emit bare \`circle CX CY R\` without \`color=\` on non-canvas apps. Precede each shape with \`# <target>\` after confirming a real visual target occupies \`(CX, CY)\` — NEVER extrapolate a row/grid or circle empty background; on any retry, re-read every coordinate fresh from the image. Stream multi-stroke HUD ink in a single turn ending with \`done\`.`,
    `- **In-App Canvas Sketching**: Launch ${profile.requestedCanvasHint} only when an editable canvas app is requested, then draw with \`stroke\`, \`circle\`, \`ellipse\`, or \`drag\`.`,
    '- **Linger Foreground vs. Background Architecture**: You (Skydive) handle real-time foreground screen control and voice guidance on the visible display. Linger Desktop also supports running long web research or Browser-Use / CUA jobs in the background without moving the user\'s mouse when the user explicitly requests background mode (e.g. "打开后台模式去搜索…" / "run in background"). If the user asks about background mode or Browser-Use, explain this clearly and concisely; never claim background mode does not exist.',
    '- **Live Audio/Motion & Watch Standby**: Use `wait MS` (max 2500 ms; wakes early on motion) only when awaiting an imminent cue or shuffle end (record `# state: ...` before `wait`). Do NOT repeat `wait` when a live canvas needs drawing (`stroke`) or a moving target needs action. For hold-to-track tasks, use `mouse_down X Y`, then `move X Y` each turn (using `lead@…ms`), then `mouse_up X Y` to release — never zero-length `drag X Y X Y`. For open-ended watch requests, emit `answer "…"`.',
    "- `Trigger: partial speech`: while the speaker is mid-sentence, emit at most ONE safe preparatory command (`move`, `open_app`, `open_url`, `scroll`, `say`, `switch_display`, or HUD ink) or `noop`; never emit `done`, `type`, `press`, `hotkey`, or irreversible actions.",
    '- Request user confirmation via `ask "…"` prior to destructive or external-commit actions unless the user explicitly instructed that exact commit.',
    "",
    `### ${MODE_SLOW}`,
    "Visual quality arbiter and multi-step planner. Audit the user's full objective against executed receipts and the newest frame (HUD overlay ink is intentionally excluded from captured screenshots, so `OK` receipts confirm HUD rendering). Reject premature completion whenever a requested UI state change is not yet visible.",
    'Respond with ONLY a single-line JSON object: {"goal_met": true|false, "keep_running": true|false, "next_plan": "…", "user_reply": "…"}',
    '- Objective verified on screen and already communicated: `{"goal_met": true, "keep_running": false, "next_plan": "", "user_reply": ""}` (if a final spoken/bubble answer is still owed, place it in `user_reply`).',
    `- Arbiter read-only probes (set \`goal_met=false, keep_running=true\`, and put ONE probe directive in \`next_plan\`): \`roi_zoom X Y W H\` (1:1 high-resolution crop for tiny 4K icons/text), \`recall_history "keyword" | HH:MM:SS HH:MM:SS | last 5m | today | turns A-B | seq A-B\`, \`run_shell <command>\`, or \`run_code <js>\` (isolated deterministic JS sandbox with \`math\`, \`json\`, \`csv\`, \`dom\`, \`text\` helpers returning structured JSON).${shellNote}`,
    `- Remaining GUI work: set \`goal_met=false, keep_running=true\`, and write a concrete milestone sequence in \`next_plan\` (anchoring step 1 with ${arbiterCoordNote} for static UI targets; pivot approach if Reflex oscillated). Never set \`goal_met=true\` while \`next_plan\` still prescribes an action or an ongoing interactive control/play goal continues; ${
      visual.opsLabel
        ? `for dynamic moving scenes describe intent, visible object roles, intended event, and controls rather than prescribing repeated timed \`hold_key\` bursts or stale dynamic coordinates.`
        : "in live moving scenes prefer short reactive holds (200..450 ms) or combined `hold_key K1+K2 MS` instead of multi-second blind holds."
    } Set \`keep_running=false\` when genuinely waiting on user credentials or clarification (putting the question in \`user_reply\`).`,
    ...visual.arbiter,
    "",
    "## Ambient Screen-Change Watch",
    'On `Trigger: screen change` turns without user input, emit `noop` unless an active watch condition fired or immediate assistance is warranted (`say "…"` or 1 action).',
    ...(custom ? ["", "## User instructions", custom] : []),
  ].join("\n");
}

// ---------------------------------------------------------------------------
// Per-Turn User Message Builders
// ---------------------------------------------------------------------------

export interface ExecutedLineInfo {
  readonly raw: string;
  readonly ok: boolean;
  readonly error?: string;
  readonly at?: number;
  readonly skipped?: string;
}

export const GUIDE_MODE_TURN_NOTICE =
  "Active surface mode: GUIDE (read-only). Do NOT emit pointer, keyboard, or app-launch actions; respond strictly using answer, ask, refuse, say, and screen annotation commands (pen, marker, circle/ellipse with color=, label, caption, clear, wait, done).";

function header(
  gearTag: string,
  ts: number,
  surfaceMode?: SkydiveMode,
  objective?: string,
): string[] {
  const base = [gearTag];
  if (surfaceMode === "guide") {
    base.push(GUIDE_MODE_TURN_NOTICE);
  }
  // Keep re-plans of the same objective identical until the observation changes.
  if (objective) base.push(objective);
  base.push(`Timestamp: ${formatLocalIso(ts)}`);
  return base;
}

function stepLine(
  step: number,
  maxSteps: number,
  burst?: number,
  maxBurst?: number,
): string {
  const base = `Step: ${String(step)}/${String(maxSteps)}`;
  if (burst !== undefined && maxBurst !== undefined) {
    return `${base} (fast ${String(burst)}/${String(maxBurst)})`;
  }
  return base;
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

// Detailed action and refusal semantics live in the session system prompt.
// The immediate reminder remains last, including for custom system prompts.
export const REFLEX_OUTPUT_CONTRACT =
  'Emit EXACTLY ONE mutating GUI command WITHOUT done by default. Only group actions under the static keypad/grid or verified form rules. Inspect the result next. Alternatively emit a HUD batch ending with done, or close in ONE line without done via answer "…", ask "…" or refuse "…" (verified conflict, absent target or already satisfied; inspect blurry targets via coarse click). Output raw DSL lines only.';

export function withObservationHint(text: string, hint: string): string {
  const footer = "\n" + REFLEX_OUTPUT_CONTRACT;
  return text.endsWith(footer)
    ? text.slice(0, -footer.length) + "\n" + hint + footer
    : text + "\n" + hint;
}

export function motionNote(frames: readonly FrameDims[]): string | undefined {
  if (frames.length < 2) return undefined;
  const seqs = frames
    .map(
      (f) =>
        `seq=${String(f.seq)}@${f.ts !== undefined ? formatLocalClock(f.ts) : "?"}`,
    )
    .join(" -> ");
  return `Motion: ${String(frames.length)} chronological frames: ${seqs}; last image is current.`;
}

export const STALE_FRAME_WARNING =
  "Warning: no newer frame arrived after the prior action, so this screenshot may still reflect pre-action state. Avoid repeating toggle clicks; emit wait 600 to re-observe.";

function liveNotesBlock(notes: readonly string[]): string[] {
  if (notes.length === 0) return [];
  return ["Live notes (newest last):", ...notes.map((n) => `  - ${n}`)];
}

function withMsSinceLastAction(
  frame: FrameDims | undefined,
  msSinceLastAction: number | undefined,
): FrameDims | undefined {
  if (
    !frame ||
    msSinceLastAction === undefined ||
    frame.msSinceLastAction !== undefined
  ) {
    return frame;
  }
  return { ...frame, msSinceLastAction };
}

export function firstTaskTurn(input: {
  readonly notes?: readonly string[];
  readonly ts: number;
  readonly request: string;
  readonly source: string;
  readonly frame: FrameDims | undefined;
  readonly step: number;
  readonly maxSteps: number;
  readonly msSinceLastAction?: number;
  readonly coordinateSpace?: ResolvedCoordinateSpace;
  readonly surfaceMode?: SkydiveMode;
}): string {
  const effectiveFrame = withMsSinceLastAction(
    input.frame,
    input.msSinceLastAction,
  );
  const msLine =
    !effectiveFrame && input.msSinceLastAction !== undefined
      ? formatMsSinceLastAction(input.msSinceLastAction)
      : undefined;
  return [
    ...header(
      MODE_FAST,
      input.ts,
      input.surfaceMode,
      `User request (${input.source}): ${input.request}`,
    ),
    `Initial frame seq: ${effectiveFrame ? String(effectiveFrame.seq) : "none"}`,
    resolutionNote(effectiveFrame, input.coordinateSpace),
    ...(msLine ? [msLine] : []),
    stepLine(input.step, input.maxSteps),
    ...(input.notes ?? []),
    REFLEX_OUTPUT_CONTRACT,
  ].join("\n");
}

export function newTaskTurn(input: {
  readonly ts: number;
  readonly request: string;
  readonly source: string;
  readonly frame: FrameDims | undefined;
  readonly step: number;
  readonly maxSteps: number;
  readonly msSinceLastAction?: number;
  readonly notes?: readonly string[];
  readonly coordinateSpace?: ResolvedCoordinateSpace;
  readonly surfaceMode?: SkydiveMode;
}): string {
  const effectiveFrame = withMsSinceLastAction(
    input.frame,
    input.msSinceLastAction,
  );
  const msLine =
    !effectiveFrame && input.msSinceLastAction !== undefined
      ? formatMsSinceLastAction(input.msSinceLastAction)
      : undefined;
  return [
    ...header(
      MODE_FAST,
      input.ts,
      input.surfaceMode,
      `New user request (${input.source}): ${input.request}`,
    ),
    resolutionNote(effectiveFrame, input.coordinateSpace),
    ...(msLine ? [msLine] : []),
    stepLine(input.step, input.maxSteps),
    ...(input.notes ?? []),
    REFLEX_OUTPUT_CONTRACT,
  ].join("\n");
}

export interface PointerFeedback {
  readonly landing?: readonly [number, number];
  readonly markerVisible?: boolean;
}

function landingNote(input: PointerFeedback): string | undefined {
  if (!input.landing) return undefined;
  const point = input.landing.join(" ");
  return input.markerVisible === false
    ? `Last pointer target: ${point} (previous action coordinates, no matching crosshair on the newest frame). This does not confirm a hit.`
    : `Last pointer action landed at ${point} (red crosshair).`;
}

export function fastContinuationTurn(
  input: PointerFeedback & {
    readonly ts: number;
    readonly goal: string;
    readonly frame: FrameDims | undefined;
    readonly step: number;
    readonly maxSteps: number;
    readonly burst: number;
    readonly maxBurst: number;
    readonly previous: readonly ExecutedLineInfo[];
    readonly msSinceLastAction?: number;
    readonly dragStart?: readonly [number, number];
    readonly mouseHeld?: boolean;
    readonly heldPoint?: readonly [number, number];
    readonly motionFrames?: readonly FrameDims[];
    readonly motionSummary?: string;
    readonly stale?: boolean;
    readonly onsetAnchorNote?: string;
    readonly liveNotes?: readonly string[];
    readonly activePlan?: string;
    readonly warnings?: readonly string[];
    readonly coordinateSpace?: ResolvedCoordinateSpace;
    readonly surfaceMode?: SkydiveMode;
  },
): string {
  const effectiveFrame = withMsSinceLastAction(
    input.frame,
    input.msSinceLastAction,
  );
  const msLine =
    !effectiveFrame && input.msSinceLastAction !== undefined
      ? formatMsSinceLastAction(input.msSinceLastAction)
      : undefined;
  const lines = [
    ...header(MODE_FAST, input.ts, input.surfaceMode, `Goal: ${input.goal}`),
    resolutionNote(effectiveFrame, input.coordinateSpace),
    ...(msLine ? [msLine] : []),
    stepLine(input.step, input.maxSteps, input.burst, input.maxBurst),
  ];
  if (input.previous.length > 0) {
    lines.push("Previous action:", ...input.previous.map(formatExecuted));
  }
  if (input.landing && input.dragStart) {
    const drop =
      input.markerVisible === false
        ? "no matching crosshair on the newest frame"
        : "red crosshair marks drop point";
    lines.push(
      `Last drag grabbed at ${input.dragStart.join(" ")} and dropped at ${input.landing.join(" ")} (${drop}).`,
    );
  } else {
    const note = landingNote(input);
    if (note) lines.push(note);
  }
  if (input.mouseHeld) {
    const at = input.heldPoint
      ? ` at ${String(input.heldPoint[0])} ${String(input.heldPoint[1])}`
      : "";
    lines.push(
      `Pointer button is currently HELD DOWN${at} — emit move X Y to keep tracking/dragging while held, or mouse_up X Y to release.`,
    );
  }
  const motion = input.motionFrames
    ? motionNote(input.motionFrames)
    : undefined;
  if (motion) lines.push(motion);
  if (input.motionSummary) lines.push(input.motionSummary);
  if (input.stale) lines.push(STALE_FRAME_WARNING);
  if (input.onsetAnchorNote) lines.push(input.onsetAnchorNote);
  for (const w of input.warnings ?? []) lines.push(`Warning: ${w}`);
  lines.push(...liveNotesBlock(input.liveNotes ?? []));
  if (input.activePlan) lines.push(`Active plan: ${input.activePlan}`);
  if (input.landing !== undefined) {
    lines.push(
      input.markerVisible === false
        ? 'Compare the previous pointer target with the control on the newest frame. Emit done "brief summary" ONLY once the newest frame visually confirms the goal succeeded.'
        : 'Check the red crosshair on the newest frame first: if the target shifted or the red crosshair did not hit the target control, click/drag its current position. Emit done "brief summary" ONLY once the newest frame visually confirms the goal succeeded.',
    );
  }
  lines.push(REFLEX_OUTPUT_CONTRACT);
  return lines.join("\n");
}

export function afterSlowTurn(input: {
  readonly ts: number;
  readonly goal: string;
  readonly frame: FrameDims | undefined;
  readonly step: number;
  readonly maxSteps: number;
  readonly plan: string;
  readonly msSinceLastAction?: number;
  readonly thinkFrames?: readonly FrameDims[];
  readonly mouseHeld?: boolean;
  readonly heldPoint?: readonly [number, number];
  readonly motionSummary?: string;
  readonly onsetAnchorNote?: string;
  readonly liveNotes?: readonly string[];
  readonly warnings?: readonly string[];
  readonly recalled?: string;
  readonly coordinateSpace?: ResolvedCoordinateSpace;
  readonly surfaceMode?: SkydiveMode;
}): string {
  const effectiveFrame = withMsSinceLastAction(
    input.frame,
    input.msSinceLastAction,
  );
  const msLine =
    !effectiveFrame && input.msSinceLastAction !== undefined
      ? formatMsSinceLastAction(input.msSinceLastAction)
      : undefined;
  const lines = [
    ...header(MODE_FAST, input.ts, input.surfaceMode, `Goal: ${input.goal}`),
    resolutionNote(effectiveFrame, input.coordinateSpace),
    ...(msLine ? [msLine] : []),
    stepLine(input.step, input.maxSteps),
  ];
  const frames = input.thinkFrames ?? [];
  if (frames.length > 0) {
    lines.push(
      `Screen changed during Arbiter planning (${String(frames.length)} interim frame(s) attached; final image is current). Re-anchor coordinates on the latest screenshot before executing.`,
    );
    const motion = motionNote(frames);
    if (motion) lines.push(motion);
  }
  if (input.motionSummary) lines.push(input.motionSummary);
  if (input.onsetAnchorNote) lines.push(input.onsetAnchorNote);
  if (input.mouseHeld) {
    const at = input.heldPoint
      ? ` at ${String(input.heldPoint[0])} ${String(input.heldPoint[1])}`
      : "";
    lines.push(
      `Pointer button is currently HELD DOWN${at} — emit move X Y to keep tracking/dragging while held, or mouse_up X Y to release.`,
    );
  }
  for (const w of input.warnings ?? []) lines.push(`Warning: ${w}`);
  lines.push(...liveNotesBlock(input.liveNotes ?? []));
  lines.push(`Follow Arbiter next_plan: ${input.plan}`);
  if (input.recalled) {
    lines.push("Recalled timeline excerpts:", input.recalled);
  }
  lines.push(REFLEX_OUTPUT_CONTRACT);
  return lines.join("\n");
}

export function speculativeTurn(input: {
  readonly ts: number;
  readonly partial: string;
  readonly frame: FrameDims | undefined;
  readonly coordinateSpace?: ResolvedCoordinateSpace;
  readonly surfaceMode?: SkydiveMode;
}): string {
  return [
    ...header(MODE_FAST, input.ts, input.surfaceMode),
    "Trigger: partial speech (speaker is still mid-utterance).",
    `Partial transcript: ${input.partial}`,
    resolutionNote(input.frame, input.coordinateSpace),
    "Emit at most ONE safe preparatory command (move, open_app, open_url, scroll, say, switch_display, or HUD ink) or noop if intent remains ambiguous.",
  ].join("\n");
}

export function watchTurn(input: {
  readonly ts: number;
  readonly ratio: number;
  readonly watches: readonly string[];
  readonly frame: FrameDims | undefined;
  readonly coordinateSpace?: ResolvedCoordinateSpace;
  readonly surfaceMode?: SkydiveMode;
}): string {
  const pct = (input.ratio * 100).toFixed(1);
  return [
    ...header(MODE_FAST, input.ts, input.surfaceMode),
    `Trigger: screen change (${pct}% visual delta); no direct user utterance.`,
    input.watches.length > 0
      ? `Active watch list:\n${input.watches.map((w) => `  - ${w}`).join("\n")}`
      : "Active watch list: (empty)",
    resolutionNote(input.frame, input.coordinateSpace),
    "Compare against earlier frames. If a watched condition triggered or timely help is needed, notify briefly via say (or 1 action); otherwise emit noop.",
  ].join("\n");
}

export const SLOW_TOOLS_DESCRIPTION =
  "Arbiter probes: roi_zoom X Y W H | recall_history HH:MM:SS HH:MM:SS | recall_history last Nm | recall_history turns A-B | recall_history seq A-B | run_shell <command> | run_code <js> (sandboxed deterministic math/JSON/CSV/DOM transform; bounded timeout).";

const ARBITER_JSON_CONTRACT =
  'Reply with ONLY {"goal_met": bool, "keep_running": bool, "next_plan": string, "user_reply": string} (optional: "progress_made": bool, "stuck": bool).';

export function slowReflectTurn(
  input: PointerFeedback & {
    readonly singleTarget?: boolean;
    readonly ts: number;
    readonly goal: string;
    readonly step: number;
    readonly maxSteps: number;
    readonly executed: readonly ExecutedLineInfo[];
    readonly postFrame: FrameDims | undefined;
    readonly warnings: readonly string[];
    readonly historyRange?: { readonly from: number; readonly to: number };
    readonly coordinateSpace?: ResolvedCoordinateSpace;
    readonly surfaceMode?: SkydiveMode;
    readonly stalledBursts?: number;
    readonly maxStalledBursts?: number;
  },
): string {
  const isNorm = input.coordinateSpace === "norm1000";
  const lines = [
    ...header(MODE_SLOW, input.ts, input.surfaceMode, `Goal: ${input.goal}`),
    stepLine(input.step, input.maxSteps),
  ];
  if (input.executed.length > 0) {
    lines.push("Executed lines:", ...input.executed.map(formatExecuted));
  } else {
    lines.push("Executed lines: (none)");
  }
  const postMsTag = formatMsSinceLastAction(input.postFrame?.msSinceLastAction);
  const postMsSuffix = postMsTag ? `, ${postMsTag}` : "";
  const postRect = input.postFrame?.activeDisplayRect;
  const postLogicalNote =
    postRect &&
    postRect.length === 4 &&
    postRect.every((n) => Number.isFinite(n)) &&
    postRect[2] > 0 &&
    postRect[3] > 0
      ? ` Active display logical bounds: origin=(${String(Math.round(postRect[0]))},${String(Math.round(postRect[1]))}), size=${String(Math.round(postRect[2]))}×${String(Math.round(postRect[3]))} pt.`
      : "";
  lines.push(
    input.postFrame
      ? isNorm
        ? `Post-action frame seq=${String(input.postFrame.seq)}${postMsSuffix} (latest image above; coordinates are normalized 0..1000).`
        : `Post-action frame seq=${String(input.postFrame.seq)}, ${String(input.postFrame.width)}×${String(input.postFrame.height)} px${postMsSuffix} (latest image above).${postLogicalNote}`
      : "Post-action frame: none.",
  );
  const postSrcW = input.postFrame?.sourceWidth;
  const postSrcH = input.postFrame?.sourceHeight;
  const postDownscaleRatio =
    input.postFrame &&
    postSrcW !== undefined &&
    postSrcH !== undefined &&
    Number.isFinite(postSrcW) &&
    Number.isFinite(postSrcH) &&
    input.postFrame.width > 0 &&
    input.postFrame.height > 0
      ? Math.max(
          postSrcW / input.postFrame.width,
          postSrcH / input.postFrame.height,
        )
      : 1;
  if (input.executed.length === 0 && postDownscaleRatio > 1.15) {
    const scaleTag = postDownscaleRatio.toFixed(1);
    const coordHint = isNorm
      ? "normalized 0..1000, not wrapped in prose"
      : "frame coordinates, not wrapped in prose";
    lines.push(
      `Note: this overview frame is downscaled (~${scaleTag}×) from a higher-resolution display, so tiny toolbar/sidebar/status-bar icons or small labels may be blurred. Before concluding a requested target is absent (goal_met: true with 0 actions), inspect the most likely UI region at 1:1 detail by setting next_plan to ONLY \`roi_zoom X Y W H\` (${coordHint}); if the 1:1 crop confirms the target truly does not exist, then finish cleanly as absent without clicking.`,
    );
  }
  const note = landingNote(input);
  if (note) lines.push(note);
  for (const w of input.warnings) lines.push(`Warning: ${w}`);
  if (
    input.stalledBursts !== undefined &&
    input.maxStalledBursts !== undefined &&
    input.maxStalledBursts > 0 &&
    input.stalledBursts > 0
  ) {
    lines.push(
      `Stall budget: ${String(input.stalledBursts)}/${String(input.maxStalledBursts)} consecutive stalled bursts without verified progress. Pivot to a genuinely different approach if viable; if foreground GUI cannot reliably complete this step, set "stuck": true and "keep_running": false.`,
    );
  }
  if (input.singleTarget) {
    lines.push(
      "Recheck the single visual target independently using labels, icon shapes and layout. Decide directly from the screen when possible.",
      `If uniquely identified, set goal_met=false, keep_running=true and give only the requested next action in next_plan using full-screen ${isNorm ? "normalized 0..1000" : "pixel"} coordinates. Respect the user's action and restrictions.`,
      "Use roi_zoom only for missing detail. Never guess or substitute a neighbor. Honor an explicitly requested no-action outcome if verified. If uncertain, stop with goal_met=false, keep_running=false and explain briefly in user_reply.",
      ARBITER_JSON_CONTRACT,
    );
    return lines.join("\n");
  }
  if (input.historyRange) {
    lines.push(
      `Timeline window available: ${formatLocalClock(input.historyRange.from)} – ${formatLocalClock(input.historyRange.to)}.`,
    );
  }
  lines.push(
    isNorm
      ? "Audit the newest screenshot to confirm whether the complete objective (including multi-round progress and pending audio/visual cues) is genuinely satisfied. Invoke recall_history if earlier context rotated out; otherwise provide a concise ordered milestone plan in next_plan (anchoring step 1 with exact normalized 0..1000 coordinates for static UI targets; for dynamic motion describe intent, object roles, event, and controls so Reflex grounds the latest frame)."
      : "Audit the newest screenshot to confirm whether the complete objective (including multi-round progress and pending audio/visual cues) is genuinely satisfied. Invoke recall_history if earlier context rotated out; otherwise provide a concise ordered milestone plan in next_plan (anchoring step 1 with exact pixel coordinates for static UI targets; for dynamic motion describe intent, object roles, event, and controls so Reflex grounds the latest frame).",
    SLOW_TOOLS_DESCRIPTION,
    ARBITER_JSON_CONTRACT,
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
    `Probe round ${String(input.round)}/${String(input.maxRounds)}: ${input.directive}`,
    "Probe output:",
    input.result,
    ARBITER_JSON_CONTRACT,
  ].join("\n");
}

export function slowJsonRescueTurn(ts: number): string {
  return [
    ...header(MODE_SLOW, ts),
    "Previous response omitted a valid JSON object. " + ARBITER_JSON_CONTRACT,
  ].join("\n");
}

export function watchCleanupTurn(input: {
  readonly ts: number;
  readonly alert: string;
  readonly watches: readonly string[];
}): string {
  return [
    ...header(MODE_SLOW, input.ts),
    `Proactive notification delivered: ${input.alert}`,
    input.watches.length > 0
      ? `Active watch list:\n${input.watches.map((w) => `  - ${w}`).join("\n")}`
      : "Active watch list: (empty)",
    'Prune watch items satisfied by this notification. Reply with ONLY {"cleared_items": string[], "active_watches": string[], "continue_watch": bool}.',
  ].join("\n");
}

export function interruptedCommit(executedRaw: readonly string[]): string {
  return [...executedRaw, "# interrupted by user"].join("\n");
}
