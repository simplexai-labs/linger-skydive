/**
 * Domain-agnostic single-pass typed decision controller inspired by
 * Self Decision Distillation (arXiv:2612.41022).
 *
 * Arbiter (Slow) synthesizes a task-appropriate discrete `LiveControlPalette`
 * (options `1..K`, with `0` always reserved for escalation). This controller
 * executes each real-time tick as a single-token typed choice (`0..K`) over a
 * byte-identical KV-cached static prefix + rolling 2-frame compact visual
 * window, dispatching through the standard SafetyGate-checked `LiveExecutor`.
 */

import {
  computeFrameLumaDiffRatio,
  downscaleJpegWithDimensionsAsync,
} from "./frames.js";
import {
  LIVE_SET_KEYS_DEFAULT_PULSE_MS,
  LIVE_SET_KEYS_DEFAULT_TTL_MS,
  LIVE_SET_KEYS_MAX_PULSE_MS,
  LIVE_SET_KEYS_MAX_TTL_MS,
  LIVE_SET_KEYS_MIN_PULSE_MS,
  LIVE_SET_KEYS_MIN_TTL_MS,
  normalizeSafeControlKey,
  parseLiveCommand,
} from "./grammar.js";
import type {
  ChatContentPart,
  ChatMessage,
  LiveActionResult,
  LiveClock,
  LiveCommand,
  LiveControlAction,
  LiveControlPalette,
  LiveExecutor,
  LiveFrame,
  LiveTypedChoiceResult,
  LiveFrameSource,
  LiveLogger,
  LiveModel,
  Usage,
} from "./types.js";

const DEFAULT_PALETTE_FRAME_MAX_EDGE = 640;
const MIN_PALETTE_FRAME_MAX_EDGE = 384;
const MAX_PALETTE_FRAME_MAX_EDGE = 768;
const DEFAULT_PALETTE_MAX_TICKS = 180;
const MIN_PALETTE_MAX_TICKS = 10;
const MAX_PALETTE_MAX_TICKS = 300;
const MIN_CONFIDENCE_MARGIN = 0.15;
const MODAL_JUMP_LUMA_DIFF = 0.3;
// Per-tick threshold detects genuinely static/frozen screens (0..1 grid cell
// out of 2240) without false-killing small sprites inside embedded iframes
// whose 220ms displacement is ~0.0013 of the full desktop; unfocused canvases
// with ticking HUD clocks are caught by the multi-tick anchor threshold below.
const STATIC_LUMA_THRESHOLD = 0.0005;
const ANCHOR_LUMA_THRESHOLD = 0.0032;

function clampInt(
  value: unknown,
  fallback: number,
  min: number,
  max: number,
): number {
  const num =
    typeof value === "number"
      ? value
      : typeof value === "string" && value.trim().length > 0
        ? Number(value)
        : NaN;
  if (!Number.isFinite(num)) return fallback;
  return Math.min(max, Math.max(min, Math.round(num)));
}

function normalizeActionKeys(raw: unknown): readonly string[] | undefined {
  if (raw === undefined || raw === null) return undefined;
  const parts: string[] = [];
  if (Array.isArray(raw)) {
    for (const item of raw) {
      if (typeof item !== "string") return undefined;
      for (const seg of item.split("+")) {
        const trimmed = seg.trim();
        if (trimmed) parts.push(trimmed);
      }
    }
  } else if (typeof raw === "string") {
    const trimmed = raw.trim();
    if (
      trimmed.length === 0 ||
      /^(?:none|release|clear|stop|off)$/i.test(trimmed)
    ) {
      return [];
    }
    for (const seg of trimmed.split("+")) {
      const p = seg.trim();
      if (p) parts.push(p);
    }
  } else {
    return undefined;
  }

  const normalized: string[] = [];
  for (const part of parts) {
    if (/^(?:none|release|clear|stop|off)$/i.test(part)) {
      if (parts.length === 1) return [];
      return undefined;
    }
    const safe = normalizeSafeControlKey(part);
    if (!safe) return undefined;
    if (!normalized.includes(safe)) normalized.push(safe);
  }
  if (normalized.length > 2) return undefined;
  return normalized;
}

/**
 * Validates and normalizes an Arbiter-emitted `control_palette` JSON payload.
 * Returns `undefined` if malformed or fewer than 2 valid safe actions exist.
 */
export function parseControlPalette(
  raw: unknown,
): LiveControlPalette | undefined {
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) return undefined;
  const rec = raw as Record<string, unknown>;
  const rawObjective =
    typeof rec.objective === "string"
      ? rec.objective.trim()
      : typeof rec.goal === "string"
        ? rec.goal.trim()
        : "";
  if (!rawObjective) return undefined;
  const objective = rawObjective.slice(0, 300);

  const rawActions = rec.actions;
  if (!Array.isArray(rawActions) || rawActions.length < 2) return undefined;

  const actions: LiveControlAction[] = [];
  const usedIds = new Set<number>();
  const usedActionSigs = new Set<string>();

  for (const entry of rawActions) {
    if (actions.length >= 9) break;
    if (!entry || typeof entry !== "object" || Array.isArray(entry)) continue;
    const item = entry as Record<string, unknown>;
    const rawLabel =
      typeof item.label === "string"
        ? item.label.trim()
        : typeof item.description === "string"
          ? item.description.trim()
          : "";
    if (!rawLabel) continue;
    const label = rawLabel.replace(/\s+/g, " ").slice(0, 96);

    const rawId = Number(item.id);
    // Reserve 0 strictly for escalate; reject explicit 0 entries (without
    // misclassifying null or empty-string ids as 0).
    if (
      item.id === 0 ||
      (typeof item.id === "string" && item.id.trim() === "0")
    ) {
      continue;
    }

    const rawPressKey = item.press_key ?? item.pressKey;
    const rawPulseKey = item.pulse_key ?? item.pulseKey;
    const rawPulseMs = item.pulse_ms ?? item.pulseMs;
    const rawKeys = item.keys;

    let pressKey: string | undefined;
    let keys: readonly string[] | undefined;
    let pulseKey: string | undefined;
    let pulseMs: number | undefined;

    if (typeof rawPressKey === "string" && rawPressKey.trim().length > 0) {
      const safePress = normalizeSafeControlKey(rawPressKey);
      if (!safePress) continue;
      pressKey = safePress;
    } else {
      const parsedKeys = normalizeActionKeys(
        rawKeys === undefined ? [] : rawKeys,
      );
      if (parsedKeys === undefined) continue;
      keys = parsedKeys;
      if (typeof rawPulseKey === "string" && rawPulseKey.trim().length > 0) {
        const safePulse = normalizeSafeControlKey(rawPulseKey);
        if (!safePulse) continue;
        pulseKey = safePulse;
        pulseMs = clampInt(
          rawPulseMs,
          LIVE_SET_KEYS_DEFAULT_PULSE_MS,
          LIVE_SET_KEYS_MIN_PULSE_MS,
          LIVE_SET_KEYS_MAX_PULSE_MS,
        );
      }
    }

    // Drop bogus "Escalate" actions (id `0` is already auto-reserved for escalation)
    // and deduplicate identical key/pulse bindings so greedy single-token argmax
    // never splits probability mass across redundant actions.
    if (
      /^(?:escalate|escalation|升级|上报|退出控制)$/i.test(label) &&
      (!keys || keys.length === 0) &&
      !pulseKey &&
      !pressKey
    ) {
      continue;
    }
    const effectivePulseKey =
      pulseKey && !(keys ?? []).includes(pulseKey) ? pulseKey : undefined;
    const actionSig = `${[...(keys ?? [])].sort().join("+")}|${effectivePulseKey ?? ""}|${pressKey ?? ""}`;
    if (usedActionSigs.has(actionSig)) {
      continue;
    }
    usedActionSigs.add(actionSig);

    let id =
      Number.isInteger(rawId) && rawId >= 1 && rawId <= 9 && !usedIds.has(rawId)
        ? rawId
        : actions.length + 1;
    while (usedIds.has(id) && id <= 9) id += 1;
    if (id > 9) break;
    usedIds.add(id);

    const rawWhen =
      typeof item.when === "string"
        ? item.when.trim().slice(0, 140)
        : undefined;
    const when = rawWhen && rawWhen.length > 0 ? rawWhen : undefined;

    actions.push({
      id,
      label,
      ...(when !== undefined ? { when } : {}),
      ...(keys !== undefined ? { keys } : {}),
      ...(pulseKey !== undefined ? { pulseKey, pulseMs } : {}),
      ...(pressKey !== undefined ? { pressKey } : {}),
    });
  }

  if (actions.length < 2) return undefined;

  // Compact sequential IDs 1..K so the GBNF grammar `root ::= [0-K]` matches densely.
  const compacted: LiveControlAction[] = actions
    .sort((a, b) => a.id - b.id)
    .map((action, idx) => ({ ...action, id: idx + 1 }));

  const rawFrames = Number(rec.frames);
  const frames: 1 | 2 = rawFrames === 1 ? 1 : 2;

  return {
    objective,
    ttlMs: clampInt(
      rec.ttl_ms ?? rec.ttlMs,
      LIVE_SET_KEYS_DEFAULT_TTL_MS,
      Math.max(400, LIVE_SET_KEYS_MIN_TTL_MS),
      LIVE_SET_KEYS_MAX_TTL_MS,
    ),
    frameMaxEdge: clampInt(
      rec.frame_max_edge ?? rec.frameMaxEdge,
      DEFAULT_PALETTE_FRAME_MAX_EDGE,
      MIN_PALETTE_FRAME_MAX_EDGE,
      MAX_PALETTE_FRAME_MAX_EDGE,
    ),
    frames,
    maxTicks: clampInt(
      rec.max_ticks ?? rec.maxTicks,
      DEFAULT_PALETTE_MAX_TICKS,
      MIN_PALETTE_MAX_TICKS,
      MAX_PALETTE_MAX_TICKS,
    ),
    actions: compacted,
  };
}

/**
 * Byte-constant system prompt placed BEFORE dynamic visual frames so the
 * inference server KV cache hits 100% of the static policy prefix every tick.
 */
function formatActionKeySummary(action: LiveControlAction): string {
  if (action.pressKey) return `[press ${action.pressKey}]`;
  const held =
    action.keys && action.keys.length > 0
      ? `hold ${action.keys.join("+")}`
      : "release";
  return action.pulseKey ? `[${held} + pulse ${action.pulseKey}]` : `[${held}]`;
}

export function buildTypedDecisionSystemPrompt(
  palette: LiveControlPalette,
): string {
  const maxId = palette.actions.length;
  const hasPulsedAction = palette.actions.some(
    (a) => a.pulseKey !== undefined || a.pressKey !== undefined,
  );
  const optionLines = [
    `0: Escalate to planner ONLY if a NEW blocking modal/dialog/upgrade/pause/game-over screen stops interaction, the objective is complete, or repeated ticks clearly fail to move anything. NEVER pick 0 for static webpage borders, site navigation/footer links outside the viewport, or decorative in-scene title banners — actively pick 1..${String(maxId)} to drive!`,
    ...palette.actions.map((a) => {
      const keyTag = formatActionKeySummary(a);
      const isPulse = a.pulseKey !== undefined || a.pressKey !== undefined;
      const isPlainMove = !isPulse && a.keys !== undefined && a.keys.length > 0;
      if (a.when) {
        const bias = hasPulsedAction
          ? isPulse
            ? " (act early whenever any enemy/obstacle/gap is within ~1/3 screen width ahead!)"
            : isPlainMove
              ? " (ONLY when no enemy/obstacle/gap is within ~1/3 screen width ahead)"
              : ""
          : "";
        return `${String(a.id)}: ${a.label} ${keyTag} — USE WHEN: ${a.when}${bias}`;
      }
      if (hasPulsedAction) {
        if (isPulse) {
          return `${String(a.id)}: ${a.label} ${keyTag} — USE IMMEDIATELY whenever any enemy, obstacle, hazard, gap, or target is within ~1/3 screen width ahead (act ~350ms early; better slightly early than colliding)`;
        }
        if (isPlainMove) {
          return `${String(a.id)}: ${a.label} ${keyTag} — USE ONLY when the path ahead is clear (no enemy/obstacle/gap within ~1/3 screen width ahead)`;
        }
      }
      return `${String(a.id)}: ${a.label} ${keyTag}`;
    }),
  ];
  const riskRule = hasPulsedAction
    ? "Risk rule (~350ms sense-to-action latency): colliding with a hazard/enemy/obstacle is fatal, while triggering a moving+evasive/jump pulse slightly early is safe. If ANY enemy, obstacle, wall, projectile, or gap lies ahead within ~1/3 of screen width in your movement direction, you MUST pick the evasive/jump option NOW — never wait until contact."
    : "Latency rule (~300ms sense-to-action latency): anticipate oncoming threats, projectiles, and obstacles early — steer away before contact.";
  return [
    "Single-pass typed real-time controller.",
    riskRule,
    `Objective: ${palette.objective}`,
    palette.frames === 2
      ? "Compare the 2 chronological frames (previous -> current) to judge avatar position, velocity, and the nearest oncoming enemy/obstacle/gap."
      : "Inspect the current frame to judge avatar position and the nearest oncoming enemy/obstacle/gap.",
    "Pick the single best option digit for THIS moment:",
    ...optionLines,
    `Reply with ONLY a single digit 0-${String(maxId)}.`,
  ].join("\n");
}

export function buildTypedDecisionMessages(input: {
  readonly systemPrompt: string;
  readonly frameDataUrls: readonly string[];
  readonly heldKeys: readonly string[];
  readonly maxOptionId: number;
  readonly minOptionId?: number;
}): ChatMessage[] {
  const held = input.heldKeys.length > 0 ? input.heldKeys.join("+") : "none";
  const minId = input.minOptionId ?? 0;
  const parts: ChatContentPart[] = input.frameDataUrls.map((url) => ({
    type: "image_url",
    image_url: { url },
  }));
  parts.push({
    type: "text",
    text:
      minId >= 1
        ? `Held: ${held} | First tick (scene active — pick 1-${String(input.maxOptionId)}, NOT 0):`
        : `Held: ${held} | Pick 0-${String(input.maxOptionId)}:`,
  });
  return [
    { role: "system", content: input.systemPrompt },
    { role: "user", content: parts },
  ];
}

/**
 * Converts a validated `LiveControlAction` into a canonical `LiveCommand` so
 * execution always routes through the standard SafetyGate + async key lease.
 */
export function controlActionToLiveCommand(
  action: LiveControlAction,
  ttlMs: number,
): LiveCommand | undefined {
  if (action.pressKey) {
    return parseLiveCommand(`press ${action.pressKey}`);
  }
  const keyExpr =
    action.keys && action.keys.length > 0 ? action.keys.join("+") : "none";
  const pulsePart =
    action.pulseKey !== undefined
      ? ` pulse=${action.pulseKey}:${String(action.pulseMs ?? LIVE_SET_KEYS_DEFAULT_PULSE_MS)}`
      : "";
  return parseLiveCommand(
    `set_keys ${keyExpr} ttl=${String(ttlMs)}${pulsePart}`,
  );
}

export type TypedDecisionExitReason =
  | "model_escalate"
  | "static_stall"
  | "modal_transition"
  | "low_margin"
  | "max_ticks"
  | "action_error"
  | "invalid_choice"
  | "interrupted"
  | "budget_exceeded"
  | "secure_input";

export interface TypedDecisionRunOutcome {
  readonly ticks: number;
  readonly exitReason: TypedDecisionExitReason;
  readonly lastFrame: LiveFrame | undefined;
  readonly lastActionLabel?: string;
  readonly lastError?: string;
  readonly choiceCounts: Readonly<Record<string, number>>;
  readonly avgLatencyMs?: number;
}

export interface TypedDecisionRunOptions {
  readonly taskId: string;
  readonly sessionId: string;
  readonly palette: LiveControlPalette;
  readonly initialFrame: LiveFrame | undefined;
  readonly model: LiveModel;
  readonly executor: LiveExecutor;
  readonly frames: LiveFrameSource;
  readonly signal: AbortSignal;
  readonly shouldInterrupt: () => boolean;
  readonly captureFps: number;
  readonly frameQuality: number;
  readonly waitFreshMs: number;
  readonly staticStallTicks: number;
  readonly setCaptureFrameRate?: (fps: number | undefined) => void;
  readonly onUsage?: (usage: Usage) => boolean;
  readonly onFrameObserved?: (frame: LiveFrame) => void;
  readonly onActionExecuted?: (
    tick: number,
    result: LiveActionResult,
    label: string,
  ) => void;
  readonly logger?: LiveLogger;
  readonly clock?: LiveClock;
}

/**
 * Runs a bounded high-frequency single-pass typed decision burst until an
 * escalation trigger fires, always releasing held keys and restoring capture FPS.
 */
export function createResizedFrameEncoder(
  maxEdge: number,
  quality: number,
): (frame: LiveFrame) => Promise<string> {
  // Small 2-slot cache so rolling 2-frame windows reuse `prevFrame` without thrashing.
  const cache = new Map<number, string>();
  return async (frame: LiveFrame): Promise<string> => {
    const hit = cache.get(frame.seq);
    if (hit !== undefined) return hit;
    const scaled = await downscaleJpegWithDimensionsAsync(
      frame.jpeg,
      maxEdge,
      quality,
      { width: frame.width, height: frame.height },
    );
    const dataUrl = `data:image/jpeg;base64,${Buffer.from(
      scaled.jpeg.buffer,
      scaled.jpeg.byteOffset,
      scaled.jpeg.byteLength,
    ).toString("base64")}`;
    cache.set(frame.seq, dataUrl);
    if (cache.size > 2) {
      const oldest = cache.keys().next().value;
      if (oldest !== undefined) cache.delete(oldest);
    }
    return dataUrl;
  };
}

export async function runTypedDecisionBurst(
  opts: TypedDecisionRunOptions,
): Promise<TypedDecisionRunOutcome> {
  const { palette, model, executor, frames, signal } = opts;
  const choose = model.chooseTypedOption?.bind(model);
  if (!choose) {
    return {
      ticks: 0,
      exitReason: "invalid_choice",
      lastFrame: opts.initialFrame,
      choiceCounts: {},
    };
  }

  const clock = opts.clock ?? Date.now;
  const systemPrompt = buildTypedDecisionSystemPrompt(palette);
  const maxOptionId = palette.actions.length;
  const actionById = new Map<number, LiveControlAction>(
    palette.actions.map((a) => [a.id, a]),
  );

  let currentFrame = opts.initialFrame ?? frames.latest();
  let prevFrame: LiveFrame | undefined;
  const encodeFrame = createResizedFrameEncoder(
    palette.frameMaxEdge,
    opts.frameQuality,
  );

  let ticks = 0;
  let consecutiveStaticTicks = 0;
  let anchorFrame: LiveFrame | undefined = currentFrame;
  let anchorStallTicks = 0;
  let sawLargeJumpRecently = false;
  let totalLatencyMs = 0;
  let lastActionLabel: string | undefined;
  let lastError: string | undefined;
  let exitReason: TypedDecisionExitReason = "max_ticks";
  const choiceCounts: Record<string, number> = {};

  opts.setCaptureFrameRate?.(opts.captureFps);
  try {
    while (ticks < palette.maxTicks) {
      if (signal.aborted || opts.shouldInterrupt()) {
        exitReason = "interrupted";
        break;
      }

      const latestCandidate = frames.latest();
      if (latestCandidate?.secureInput === true) {
        exitReason = "secure_input";
        break;
      }
      if (
        latestCandidate &&
        (!currentFrame || latestCandidate.seq > currentFrame.seq)
      ) {
        prevFrame = currentFrame;
        currentFrame = latestCandidate;
      }
      if (!currentFrame || currentFrame.secureInput === true) {
        exitReason = currentFrame?.secureInput
          ? "secure_input"
          : "static_stall";
        break;
      }

      const rolling: LiveFrame[] = [];
      if (
        palette.frames === 2 &&
        prevFrame &&
        prevFrame.secureInput !== true &&
        prevFrame.seq !== currentFrame.seq
      ) {
        rolling.push(prevFrame);
      }
      rolling.push(currentFrame);

      const frameDataUrls = await Promise.all(
        rolling.map((f) => encodeFrame(f)),
      );
      if (signal.aborted || opts.shouldInterrupt()) {
        exitReason = "interrupted";
        break;
      }

      const heldKeys = executor.activeLeasedKeys ?? [];
      // On tick 1 right after Arbiter explicitly entered this palette, actuate
      // a real option (1..K) so the model observes a 2-frame transition before
      // deciding whether to escalate (`0`).
      const minOptionId = ticks === 0 ? 1 : 0;
      const messages = buildTypedDecisionMessages({
        systemPrompt,
        frameDataUrls,
        heldKeys,
        maxOptionId,
        minOptionId,
      });

      let decision: LiveTypedChoiceResult;
      try {
        decision = await choose(messages, maxOptionId, signal, {
          sessionId: opts.sessionId,
          minOptionId,
        });
      } catch (err) {
        if (signal.aborted || opts.shouldInterrupt()) {
          exitReason = "interrupted";
          break;
        }
        lastError = err instanceof Error ? err.message : String(err);
        exitReason = "action_error";
        break;
      }
      if (signal.aborted || opts.shouldInterrupt()) {
        exitReason = "interrupted";
        break;
      }

      ticks += 1;
      totalLatencyMs += decision.elapsedMs;
      const choiceKey = String(decision.choiceId);
      choiceCounts[choiceKey] = (choiceCounts[choiceKey] ?? 0) + 1;

      if (decision.usage && opts.onUsage && !opts.onUsage(decision.usage)) {
        exitReason = "budget_exceeded";
        break;
      }

      if (decision.choiceId === 0) {
        opts.logger?.info("skydive.live.typed_control_tick", {
          taskId: opts.taskId,
          tick: ticks,
          choiceId: 0,
          label: "escalate",
          elapsedMs: decision.elapsedMs,
          promptTokens: decision.usage?.promptTokens ?? 0,
          cachedTokens: decision.usage?.cachedTokens ?? 0,
        });
        exitReason = "model_escalate";
        break;
      }

      if (
        decision.margin !== undefined &&
        Number.isFinite(decision.margin) &&
        decision.margin < MIN_CONFIDENCE_MARGIN
      ) {
        opts.logger?.info("skydive.live.typed_control_tick", {
          taskId: opts.taskId,
          tick: ticks,
          choiceId: decision.choiceId,
          label: "low_margin_escalate",
          margin: decision.margin,
          elapsedMs: decision.elapsedMs,
          promptTokens: decision.usage?.promptTokens ?? 0,
          cachedTokens: decision.usage?.cachedTokens ?? 0,
        });
        exitReason = "low_margin";
        break;
      }

      const action = actionById.get(decision.choiceId);
      const command = action
        ? controlActionToLiveCommand(action, palette.ttlMs)
        : undefined;
      if (!action || !command) {
        exitReason = "invalid_choice";
        break;
      }

      const execStartSeq = currentFrame.seq;
      const execResult = await executor.execute(command, currentFrame, signal);
      lastActionLabel = action.label;
      opts.onActionExecuted?.(ticks, execResult, action.label);

      if (!execResult.ok || execResult.preempted) {
        lastError =
          execResult.error ?? (execResult.preempted ? "preempted" : undefined);
        exitReason =
          signal.aborted || execResult.preempted
            ? "interrupted"
            : "action_error";
        break;
      }

      // Acquire next live frame with zero desktop settle delay.
      let nextFrame: LiveFrame | undefined = frames.latest();
      if (nextFrame?.secureInput === true) {
        exitReason = "secure_input";
        break;
      }
      if (!nextFrame || nextFrame.seq <= execStartSeq) {
        const fresh = await frames.waitFresh(
          clock(),
          opts.waitFreshMs,
          signal,
          (f) => f.secureInput === true || f.seq > execStartSeq,
        );
        if (signal.aborted || opts.shouldInterrupt()) {
          exitReason = "interrupted";
          break;
        }
        if (
          fresh.frame?.secureInput === true ||
          frames.latest()?.secureInput === true
        ) {
          exitReason = "secure_input";
          break;
        }
        if (fresh.fresh && fresh.frame) {
          nextFrame = fresh.frame;
        } else {
          const latestAfter = frames.latest();
          nextFrame =
            latestAfter && latestAfter.seq > execStartSeq
              ? latestAfter
              : currentFrame;
        }
      }

      const lumaDiff =
        nextFrame && nextFrame !== currentFrame
          ? computeFrameLumaDiffRatio(currentFrame, nextFrame)
          : 0;
      const moved =
        lumaDiff !== undefined
          ? lumaDiff >= STATIC_LUMA_THRESHOLD
          : nextFrame !== undefined && nextFrame.seq > currentFrame.seq;

      opts.logger?.info("skydive.live.typed_control_tick", {
        taskId: opts.taskId,
        tick: ticks,
        choiceId: decision.choiceId,
        label: action.label,
        command: command.raw,
        elapsedMs: decision.elapsedMs,
        promptTokens: decision.usage?.promptTokens ?? 0,
        cachedTokens: decision.usage?.cachedTokens ?? 0,
        ...(lumaDiff !== undefined
          ? { lumaDiff: Number(lumaDiff.toFixed(4)) }
          : {}),
      });

      if (nextFrame && nextFrame !== currentFrame) {
        opts.onFrameObserved?.(nextFrame);
        prevFrame = currentFrame;
        currentFrame = nextFrame;
      }

      const issuedKeyInput =
        (action.keys?.length ?? 0) > 0 ||
        action.pulseKey !== undefined ||
        action.pressKey !== undefined;
      if (!anchorFrame && currentFrame) {
        anchorFrame = currentFrame;
      }
      let anchorStalled = false;
      let anchorDiff: number | undefined;
      if (issuedKeyInput && anchorFrame && currentFrame) {
        anchorDiff =
          currentFrame === anchorFrame
            ? 0
            : computeFrameLumaDiffRatio(anchorFrame, currentFrame);
        if (anchorDiff === undefined || anchorDiff >= ANCHOR_LUMA_THRESHOLD) {
          anchorFrame = currentFrame;
          anchorStallTicks = 0;
        } else {
          anchorStallTicks += 1;
          const anchorLimit = opts.staticStallTicks * 2;
          if (opts.staticStallTicks > 0 && anchorStallTicks >= anchorLimit) {
            anchorStalled = true;
          }
        }
      } else if (!issuedKeyInput && currentFrame) {
        anchorFrame = currentFrame;
        anchorStallTicks = 0;
      }

      if (anchorStalled) {
        exitReason = "static_stall";
        break;
      }

      if (moved) {
        consecutiveStaticTicks = 0;
        if (lumaDiff !== undefined && lumaDiff >= MODAL_JUMP_LUMA_DIFF) {
          sawLargeJumpRecently = true;
        } else {
          sawLargeJumpRecently = false;
        }
      } else {
        consecutiveStaticTicks += 1;
        if (sawLargeJumpRecently && consecutiveStaticTicks >= 2) {
          exitReason = "modal_transition";
          break;
        }
        if (
          opts.staticStallTicks > 0 &&
          consecutiveStaticTicks >= opts.staticStallTicks
        ) {
          exitReason = "static_stall";
          break;
        }
      }
    }
  } finally {
    opts.setCaptureFrameRate?.(undefined);
    try {
      await executor.releaseAll();
    } catch {
      // Never mask exit reason on cleanup error.
    }
  }

  return {
    ticks,
    exitReason,
    lastFrame: currentFrame,
    ...(lastActionLabel !== undefined ? { lastActionLabel } : {}),
    ...(lastError !== undefined ? { lastError } : {}),
    choiceCounts,
    ...(ticks > 0 ? { avgLatencyMs: Math.round(totalLatencyMs / ticks) } : {}),
  };
}
