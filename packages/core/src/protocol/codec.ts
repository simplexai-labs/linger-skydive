import { type SkydiveProtocolErrorCode } from "./contracts.js";
import {
  BINARY_HEADER_BYTES,
  BINARY_KIND_JPEG,
  BINARY_KIND_MIC_PCM16,
  BINARY_KIND_ROI_JPEG,
  BINARY_KIND_TTS_PCM16,
  MAX_JPEG_BYTES,
  SKYDIVE_PROTOCOL_VERSION,
  isClickPacingArgs,
  isSecureTextRole,
  type AxElementEntry,
  type AxElementsData,
  type CompanionToHostMessage,
  type ComputerInputNackData,
  type HostToCompanionMessage,
  type SkydiveBinaryFrame,
  type SkydiveBinaryKind,
  type SkydiveBuddyState,
  type SkydiveEnvelope,
  type SkydiveMode,
  type SkydiveNackReason,
  type SkydivePermissionValue,
  type GuardianOutcome,
  type SkydiveSafetyOutcome,
  type SkydiveStopReason,
  type VisualLabelTarget,
} from "./types.js";

export class ProtocolValidationError extends Error {
  readonly code: SkydiveProtocolErrorCode;

  constructor(code: SkydiveProtocolErrorCode, message: string) {
    super(message);
    this.name = "ProtocolValidationError";
    this.code = code;
  }
}

export function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function isFiniteNumber(value: unknown): value is number {
  return typeof value === "number" && Number.isFinite(value);
}

function isClickPacingCommand(value: unknown): boolean {
  return (
    isRecord(value) &&
    typeof value.verb === "string" &&
    value.verb.toLowerCase() === "confirm"
  );
}

function validClickPacing(
  data: Record<string, unknown>,
  commands: readonly unknown[],
): boolean {
  const updates = data.stream_updates;
  if (
    Array.isArray(updates) &&
    updates.some(
      (update) => isRecord(update) && isClickPacingCommand(update.command),
    )
  )
    return false;
  const pause = commands.find(isClickPacingCommand);
  if (!isRecord(pause)) return true;
  if (
    commands.length !== 1 ||
    data.check_id !== undefined ||
    (updates !== undefined &&
      (!Array.isArray(updates) || updates.length !== 0)) ||
    typeof pause.line !== "string" ||
    /[\r\n]/.test(pause.line) ||
    pause.element !== undefined ||
    pause.input_focus !== undefined ||
    pause.end_target !== undefined ||
    pause.waypoints !== undefined ||
    pause.click_count !== undefined ||
    !isClickPacingArgs(pause.args)
  )
    return false;
  if (pause.args.length === 1) return pause.target === undefined;
  // Global points may be negative on displays left of or above the main one.
  return (
    isRecord(pause.target) &&
    isFiniteNumber(pause.target.x) &&
    isFiniteNumber(pause.target.y)
  );
}

const VALID_VISUAL_PRIMITIVE_OPS = new Set(["hold_until", "trigger_once"]);
const VALID_VISUAL_PRIMITIVE_CONDITIONS = new Set([
  "enter",
  "cross_x",
  "cross_y",
  "dist_lt",
  "gap_x_lt",
  "gap_y_lt",
]);
const RELATIVE_VISUAL_PRIMITIVE_CONDITIONS = new Set([
  "dist_lt",
  "gap_x_lt",
  "gap_y_lt",
]);
const VALID_VISUAL_PRIMITIVE_ANCHORS = new Set(["point", "bbox"]);
const VALID_VISUAL_PRIMITIVE_OUTCOME_STATUSES = new Set([
  "triggered",
  "released",
  "timeout",
  "lost",
  "uncertain",
  "cancelled",
  "missed_historical",
  "unsupported",
]);

function isValidVisualPrimitiveProfile(value: unknown): boolean {
  return (
    isRecord(value) &&
    value.version === 1 &&
    Array.isArray(value.operations) &&
    value.operations.length > 0 &&
    value.operations.every(
      (op) => typeof op === "string" && VALID_VISUAL_PRIMITIVE_OPS.has(op),
    ) &&
    Array.isArray(value.conditions) &&
    value.conditions.length > 0 &&
    value.conditions.every(
      (cond) =>
        typeof cond === "string" &&
        VALID_VISUAL_PRIMITIVE_CONDITIONS.has(cond),
    ) &&
    Array.isArray(value.anchor) &&
    value.anchor.length > 0 &&
    value.anchor.every(
      (kind) =>
        typeof kind === "string" && VALID_VISUAL_PRIMITIVE_ANCHORS.has(kind),
    ) &&
    isNonNegativeSafeInt(value.max_targets) &&
    value.max_targets >= 1 &&
    value.max_targets <= 8
  );
}

function isValidVisualAnchor(value: unknown): boolean {
  return (
    isRecord(value) &&
    isFiniteNumber(value.x) &&
    isFiniteNumber(value.y) &&
    (value.bbox === undefined ||
      (isTuple4Numbers(value.bbox) && value.bbox[2] > 0 && value.bbox[3] > 0))
  );
}

function isValidVisualPrimitiveSpec(value: unknown): boolean {
  if (!isRecord(value)) return false;
  if (
    typeof value.operation !== "string" ||
    !VALID_VISUAL_PRIMITIVE_OPS.has(value.operation) ||
    typeof value.condition !== "string" ||
    !VALID_VISUAL_PRIMITIVE_CONDITIONS.has(value.condition)
  ) {
    return false;
  }
  if (!isValidVisualAnchor(value.anchor)) {
    return false;
  }
  const isRelative = RELATIVE_VISUAL_PRIMITIVE_CONDITIONS.has(value.condition);
  if (isRelative) {
    if (!isValidVisualAnchor(value.second_anchor)) return false;
    if (!isFiniteNumber(value.threshold) || value.threshold <= 0) return false;
  } else {
    if (value.second_anchor !== undefined) return false;
    if (value.condition === "enter") {
      if (
        !isTuple4Numbers(value.region) ||
        value.region[2] <= 0 ||
        value.region[3] <= 0
      ) {
        return false;
      }
    } else {
      if (!isFiniteNumber(value.threshold)) return false;
      if (
        value.direction !== undefined &&
        value.direction !== "increasing" &&
        value.direction !== "decreasing"
      ) {
        return false;
      }
    }
  }
  if (
    !isNonNegativeSafeInt(value.reference_frame_seq) ||
    !isFiniteNumber(value.timeout_ms) ||
    value.timeout_ms < 50 ||
    value.timeout_ms > 15_000
  ) {
    return false;
  }
  if (value.key !== undefined && !isNonEmptyString(value.key)) return false;
  if (value.click_point !== undefined && !isTuple2Numbers(value.click_point)) {
    return false;
  }
  if (value.hold_ms !== undefined) {
    if (
      value.operation !== "trigger_once" ||
      !isFiniteNumber(value.hold_ms) ||
      value.hold_ms < 18 ||
      value.hold_ms > 1_000
    ) {
      return false;
    }
  }
  if (value.while_held !== undefined) {
    if (
      value.operation !== "trigger_once" ||
      !isNonEmptyString(value.while_held)
    ) {
      return false;
    }
  }
  const hasKey = value.key !== undefined;
  const hasClick = value.click_point !== undefined;
  if (value.operation === "hold_until") {
    return hasKey && !hasClick;
  }
  // `trigger_once` must specify strictly one of `key` or `click_point` (and hold_ms only with key).
  if (hasClick && value.hold_ms !== undefined) return false;
  return hasKey !== hasClick;
}

function validCommandVisualPrimitives(commands: readonly unknown[]): boolean {
  for (const cmd of commands) {
    if (!isRecord(cmd) || cmd.visual_primitive === undefined) continue;
    if (!isValidVisualPrimitiveSpec(cmd.visual_primitive)) return false;
    if (
      typeof cmd.verb === "string" &&
      isRecord(cmd.visual_primitive) &&
      cmd.verb.toLowerCase() !== cmd.visual_primitive.operation
    ) {
      return false;
    }
  }
  return true;
}

function isValidVisualPrimitiveOutcome(value: unknown): boolean {
  return (
    isRecord(value) &&
    typeof value.status === "string" &&
    VALID_VISUAL_PRIMITIVE_OUTCOME_STATUSES.has(value.status) &&
    (value.tracker_state === undefined ||
      value.tracker_state === "tracking" ||
      value.tracker_state === "uncertain" ||
      value.tracker_state === "lost") &&
    (value.frames_processed === undefined ||
      isNonNegativeSafeInt(value.frames_processed)) &&
    (value.backtrack_ms === undefined ||
      (isFiniteNumber(value.backtrack_ms) && value.backtrack_ms >= 0)) &&
    (value.lead_compensation_ms === undefined ||
      (isFiniteNumber(value.lead_compensation_ms) &&
        value.lead_compensation_ms >= 0)) &&
    (value.final_point === undefined || isTuple2Numbers(value.final_point)) &&
    (value.second_final_point === undefined ||
      isTuple2Numbers(value.second_final_point)) &&
    (value.tracker_backend === undefined ||
      typeof value.tracker_backend === "string")
  );
}

function validCommandWaypoints(commands: readonly unknown[]): boolean {
  for (const cmd of commands) {
    if (!isRecord(cmd) || cmd.waypoints === undefined) continue;
    if (
      typeof cmd.verb !== "string" ||
      cmd.verb.toLowerCase() !== "drag" ||
      !Array.isArray(cmd.waypoints) ||
      cmd.waypoints.length < 2 ||
      cmd.waypoints.length > 512 ||
      !cmd.waypoints.every(
        (pt) => isRecord(pt) && isFiniteNumber(pt.x) && isFiniteNumber(pt.y),
      )
    ) {
      return false;
    }
  }
  return true;
}

function validRasterInk(d: Record<string, unknown>): boolean {
  const count = Array.isArray(d.points) ? d.points.length : 0;
  if (d.tool === "bg") {
    return (
      !count &&
      (d.gesture === "off" ||
        (d.gesture === "on" &&
          (d.color === undefined ||
            (typeof d.color === "string" && /^#[0-9a-f]{6}$/i.test(d.color)))))
    );
  }
  if (d.tool === "selection") {
    switch (d.gesture) {
      case "cut":
      case "copy":
      case "off":
        return count === 0;
      case "paste":
        return count <= 1;
      case "move":
        return count === 1 || count === 2;
      case "stroke":
      case undefined:
        return count >= 3;
      default:
        return false;
    }
  }
  if (d.tool === "text1") return count === 1 && typeof d.text === "string";
  return (
    count > 0 &&
    typeof d.tool === "string" &&
    /^(pen[2-7]?|marker|eraser)$/.test(d.tool) &&
    (d.gesture === undefined ||
      (typeof d.gesture === "string" &&
        /^(stroke|hold|lift|move|down)$/.test(d.gesture)))
  );
}

function isNonEmptyString(value: unknown): value is string {
  return typeof value === "string" && value.length > 0;
}

function isBoolean(value: unknown): value is boolean {
  return typeof value === "boolean";
}

function isNonNegativeSafeInt(value: unknown): value is number {
  return typeof value === "number" && Number.isSafeInteger(value) && value >= 0;
}

function isWindowIdList(value: unknown): value is readonly number[] {
  return (
    Array.isArray(value) &&
    value.every((id) => isNonNegativeSafeInt(id) && id <= 0xffffffff)
  );
}

function isTuple4Numbers(
  value: unknown,
): value is readonly [number, number, number, number] {
  return (
    Array.isArray(value) &&
    value.length === 4 &&
    value.every((entry) => isFiniteNumber(entry))
  );
}

export function isVisualLabelTarget(
  value: unknown,
): value is VisualLabelTarget {
  return (
    isRecord(value) &&
    isNonNegativeSafeInt(value.pid) &&
    value.pid > 0 &&
    isNonEmptyString(value.role) &&
    value.role.length <= 64 &&
    typeof value.name === "string" &&
    value.name.length <= 240 &&
    (value.ax_identifier === undefined ||
      (isNonEmptyString(value.ax_identifier) &&
        value.ax_identifier.length <= 240)) &&
    isTuple4Numbers(value.bounds) &&
    value.bounds[2] > 0 &&
    value.bounds[3] > 0 &&
    Array.isArray(value.actions) &&
    value.actions.length === 1 &&
    value.actions[0] === "AXPress" &&
    isBoolean(value.enabled) &&
    isBoolean(value.is_default) &&
    isBoolean(value.is_cancel) &&
    isBoolean(value.in_dialog) &&
    typeof value.shortcut === "string" &&
    value.shortcut.length <= 64
  );
}

function isTuple2Numbers(value: unknown): value is readonly [number, number] {
  return (
    Array.isArray(value) &&
    value.length === 2 &&
    value.every((entry) => isFiniteNumber(entry))
  );
}

const VALID_MODES = new Set<SkydiveMode>([
  "dry-run",
  "background",
  "drive",
  "guide",
]);

const VALID_BUDDY_STATES = new Set<SkydiveBuddyState>([
  "idle",
  "listening",
  "thinking",
  "working",
  "waiting",
  "paused",
  "error",
  "done",
]);

const VALID_SAFETY_OUTCOMES = new Set<SkydiveSafetyOutcome | GuardianOutcome>([
  "allowed",
  "blocked",
  "cancelled",
  "unavailable",
  "allow",
  "confirm",
  "block",
  "would_confirm",
]);

const VALID_STOP_REASONS = new Set<SkydiveStopReason>([
  "user_stop",
  "escape_killswitch",
  "shutdown",
  "update_if_idle",
]);

const KNOWN_WIRE_NACK_REASONS = new Set<SkydiveNackReason>([
  "user_takeover",
  "escape_killswitch",
  "stale_display_frame",
  "background_target_unavailable",
  "protected_app",
  "secure_input",
  "tcc_denied",
  "user_stop",
  "shutdown",
  "update_if_idle",
  "lease_preempted",
  "stale_lease_epoch",
]);

const VALID_AUDIO_CLEAR_REASONS = new Set([
  "user_barge_in",
  "escape",
  "stop",
  "watchdog_timeout",
  "voice_reconfigure",
]);

const VALID_MIC_STATES = new Set([
  "off",
  "starting",
  "listening",
  "muted",
  "paused",
  "unavailable",
]);

const VALID_MIC_CONTROL_ACTIONS = new Set(["start", "stop", "mute", "unmute"]);

const VALID_PERMISSION_VALUES = new Set<SkydivePermissionValue>([
  "granted",
  "denied",
  "not_determined",
]);

export function isBinaryKind(value: number): value is SkydiveBinaryKind {
  return (
    value === BINARY_KIND_JPEG ||
    value === BINARY_KIND_MIC_PCM16 ||
    value === BINARY_KIND_TTS_PCM16 ||
    value === BINARY_KIND_ROI_JPEG
  );
}

/**
 * Encodes a binary media frame with the 13-byte big-endian `>BdI` header:
 * kind (uint8), ts (float64BE), seq (uint32BE).
 */
export function encodeBinaryFrame(
  kind: SkydiveBinaryKind,
  ts: number,
  seq: number,
  payload: Uint8Array,
): Uint8Array {
  if (!isBinaryKind(kind)) {
    throw new ProtocolValidationError(
      "INVALID_BINARY_KIND",
      `Unsupported binary frame kind: ${String(kind)}`,
    );
  }
  if (!Number.isFinite(ts)) {
    throw new ProtocolValidationError(
      "INVALID_BINARY_TIMESTAMP",
      "Binary frame timestamp must be finite",
    );
  }
  if (!Number.isInteger(seq) || seq < 0 || seq > 0xffffffff) {
    throw new ProtocolValidationError(
      "INVALID_BINARY_SEQ",
      "Binary frame seq must be an unsigned 32-bit integer",
    );
  }
  if (
    (kind === BINARY_KIND_JPEG || kind === BINARY_KIND_ROI_JPEG) &&
    payload.byteLength > MAX_JPEG_BYTES
  ) {
    throw new ProtocolValidationError(
      "JPEG_TOO_LARGE",
      `JPEG frame exceeds ${MAX_JPEG_BYTES} byte limit`,
    );
  }

  const buffer = Buffer.allocUnsafe(BINARY_HEADER_BYTES + payload.byteLength);
  buffer.writeUInt8(kind, 0);
  buffer.writeDoubleBE(ts, 1);
  buffer.writeUInt32BE(seq, 9);
  buffer.set(payload, BINARY_HEADER_BYTES);
  return buffer;
}

export function decodeBinaryFrame(raw: Uint8Array): SkydiveBinaryFrame {
  if (raw.byteLength < BINARY_HEADER_BYTES) {
    throw new ProtocolValidationError(
      "TRUNCATED_BINARY_FRAME",
      `Expected at least ${BINARY_HEADER_BYTES} bytes, got ${raw.byteLength}`,
    );
  }
  const view = Buffer.from(raw.buffer, raw.byteOffset, raw.byteLength);
  const kind = view.readUInt8(0);
  if (!isBinaryKind(kind)) {
    throw new ProtocolValidationError(
      "INVALID_BINARY_KIND",
      `Unsupported binary frame kind: ${kind}`,
    );
  }
  const ts = view.readDoubleBE(1);
  if (!Number.isFinite(ts)) {
    throw new ProtocolValidationError(
      "INVALID_BINARY_TIMESTAMP",
      "Binary frame timestamp must be finite",
    );
  }
  const seq = view.readUInt32BE(9);
  const payload = raw.subarray(BINARY_HEADER_BYTES);
  if (
    (kind === BINARY_KIND_JPEG || kind === BINARY_KIND_ROI_JPEG) &&
    payload.byteLength > MAX_JPEG_BYTES
  ) {
    throw new ProtocolValidationError(
      "JPEG_TOO_LARGE",
      `JPEG frame exceeds ${MAX_JPEG_BYTES} byte limit`,
    );
  }
  return { kind, ts, seq, payload };
}

/**
 * Validates the outer JSON envelope while tolerating unknown future top-level
 * fields from newer minor protocol revisions [D3-01].
 */
export function validateEnvelope(value: unknown): SkydiveEnvelope {
  if (!isRecord(value)) {
    throw new ProtocolValidationError(
      "INVALID_ENVELOPE",
      "Envelope must be a JSON object",
    );
  }
  if (!isNonEmptyString(value.type)) {
    throw new ProtocolValidationError(
      "INVALID_ENVELOPE",
      "Envelope.type must be a non-empty string",
    );
  }
  if (typeof value.id !== "string") {
    throw new ProtocolValidationError(
      "INVALID_ENVELOPE",
      "Envelope.id must be a string",
    );
  }
  if (!isFiniteNumber(value.seq) || value.seq < 0) {
    throw new ProtocolValidationError(
      "INVALID_ENVELOPE",
      "Envelope.seq must be a non-negative finite number",
    );
  }
  if (!isFiniteNumber(value.ts)) {
    throw new ProtocolValidationError(
      "INVALID_ENVELOPE",
      "Envelope.ts must be a finite number",
    );
  }
  if (!isRecord(value.data)) {
    throw new ProtocolValidationError(
      "INVALID_ENVELOPE",
      "Envelope.data must be an object",
    );
  }
  if (value.v !== undefined && !isNonEmptyString(value.v)) {
    throw new ProtocolValidationError(
      "INVALID_ENVELOPE",
      "Envelope.v must be a non-empty string when present",
    );
  }
  if (
    value.correlation_id !== undefined &&
    typeof value.correlation_id !== "string"
  ) {
    throw new ProtocolValidationError(
      "INVALID_ENVELOPE",
      "Envelope.correlation_id must be a string when present",
    );
  }
  return {
    type: value.type,
    id: value.id,
    seq: value.seq,
    ts: value.ts,
    data: value.data,
    ...(value.v !== undefined ? { v: value.v } : {}),
    ...(value.correlation_id !== undefined
      ? { correlation_id: value.correlation_id }
      : {}),
  };
}

const strippedSecureIndicesMap = new WeakMap<
  AxElementsData,
  ReadonlySet<number>
>();

export function getStrippedSecureIndices(
  data: AxElementsData,
): ReadonlySet<number> {
  return strippedSecureIndicesMap.get(data) ?? new Set<number>();
}

export function sanitizeAxElements(
  data: AxElementsData,
  visible?: (element: AxElementEntry) => boolean,
): AxElementsData {
  const safeElements: AxElementEntry[] = [];
  const stripped = new Set<number>(strippedSecureIndicesMap.get(data));
  for (const element of data.elements) {
    if (isSecureTextRole(element.role)) {
      stripped.add(element.n);
      continue;
    }
    if (!visible || visible(element)) safeElements.push(element);
  }
  const result: AxElementsData = {
    ...data,
    // The snapshot has no field linking selected text to a safe AX node.
    ...(stripped.size ? { selected_text: undefined } : {}),
    elements: safeElements,
  };
  if (stripped.size > 0) {
    strippedSecureIndicesMap.set(result, stripped);
  }
  return result;
}

function assertFields(
  condition: boolean,
  type: string,
  detail: string,
): asserts condition {
  if (!condition) {
    throw new ProtocolValidationError(
      "INVALID_PAYLOAD",
      `Invalid ${type} payload: ${detail}`,
    );
  }
}

export function validateCompanionMessage(raw: unknown): CompanionToHostMessage {
  const env = validateEnvelope(raw);
  const d = env.data;

  switch (env.type) {
    case "auth":
      assertFields(
        isNonEmptyString(d.token) &&
          typeof d.protocol_version === "number" &&
          Number.isSafeInteger(d.protocol_version) &&
          d.protocol_version >= 1 &&
          (d.protocol_minor === undefined ||
            isNonNegativeSafeInt(d.protocol_minor)) &&
          typeof d.app_version === "string" &&
          isNonNegativeSafeInt(d.pid) &&
          d.pid > 0 &&
          (d.capabilities === undefined ||
            (Array.isArray(d.capabilities) &&
              d.capabilities.every((c) => typeof c === "string"))) &&
          (d.visual_primitives === undefined ||
            isValidVisualPrimitiveProfile(d.visual_primitives)),
        env.type,
        "requires token, integer protocol_version >= 1, app_version, positive integer pid",
      );
      if (d.protocol_version !== SKYDIVE_PROTOCOL_VERSION) {
        throw new ProtocolValidationError(
          "UNSUPPORTED_PROTOCOL_VERSION",
          `Unsupported companion protocol_version: ${String(d.protocol_version)}`,
        );
      }
      return env as unknown as CompanionToHostMessage;

    case "input.text":
      assertFields(
        typeof d.text === "string" &&
          (d.source === undefined ||
            d.source === "typed" ||
            d.source === "voice") &&
          (d.mode === undefined || VALID_MODES.has(d.mode as SkydiveMode)) &&
          (d.target_bundle_id === undefined ||
            typeof d.target_bundle_id === "string") &&
          (d.target_pid === undefined ||
            (isFiniteNumber(d.target_pid) &&
              Number.isInteger(d.target_pid) &&
              d.target_pid > 0)) &&
          (d.submitted_monotonic_ms === undefined ||
            (isFiniteNumber(d.submitted_monotonic_ms) &&
              d.submitted_monotonic_ms >= 0)),
        env.type,
        "requires text and valid optional mode, capture target and submission time",
      );
      return env as unknown as CompanionToHostMessage;

    case "input.audio.start":
    case "input.audio.end":
      assertFields(
        isFiniteNumber(d.sample_rate) &&
          d.sample_rate > 0 &&
          (d.until_release === undefined || isBoolean(d.until_release)) &&
          isBoolean(d.commit),
        env.type,
        "requires sample_rate > 0 and commit boolean",
      );
      return env as unknown as CompanionToHostMessage;

    case "voice.speech_onset":
      assertFields(
        (d.release_status === undefined ||
          d.release_status === "release_failed" ||
          d.release_status === "effect_unknown") &&
          isFiniteNumber(d.seq) &&
          d.seq >= 0 &&
          (d.monotonic_ms === undefined ||
            (isFiniteNumber(d.monotonic_ms) && d.monotonic_ms >= 0)),
        env.type,
        "requires non-negative seq and optional monotonic_ms",
      );
      return env as unknown as CompanionToHostMessage;

    case "voice.partial_transcript":
      assertFields(
        isFiniteNumber(d.seq) &&
          Number.isSafeInteger(d.seq) &&
          d.seq >= 0 &&
          typeof d.partial_text === "string" &&
          d.partial_text.length > 0 &&
          d.partial_text.length <= 128 &&
          (d.monotonic_ms === undefined ||
            (isFiniteNumber(d.monotonic_ms) && d.monotonic_ms >= 0)),
        env.type,
        "requires speech onset sequence and bounded partial text",
      );
      return env as unknown as CompanionToHostMessage;

    case "voice.speculative_pause":
      assertFields(
        (d.onset_seq === undefined ||
          (isFiniteNumber(d.onset_seq) &&
            Number.isSafeInteger(d.onset_seq) &&
            d.onset_seq >= 0)) &&
          isFiniteNumber(d.seq) &&
          d.seq >= 0 &&
          isFiniteNumber(d.pause_ms) &&
          d.pause_ms >= 0 &&
          (d.monotonic_ms === undefined ||
            (isFiniteNumber(d.monotonic_ms) && d.monotonic_ms >= 0)) &&
          (d.partial_text === undefined || typeof d.partial_text === "string"),
        env.type,
        "requires seq, pause_ms >= 0, optional monotonic_ms and partial_text",
      );
      return env as unknown as CompanionToHostMessage;

    case "voice.speech_resumed":
      assertFields(
        isFiniteNumber(d.seq) &&
          d.seq >= 0 &&
          (d.monotonic_ms === undefined ||
            (isFiniteNumber(d.monotonic_ms) && d.monotonic_ms >= 0)),
        env.type,
        "requires non-negative seq and optional monotonic_ms",
      );
      return env as unknown as CompanionToHostMessage;

    case "audio.clear":
      assertFields(
        typeof d.reason === "string" && VALID_AUDIO_CLEAR_REASONS.has(d.reason),
        env.type,
        "requires valid audio.clear reason",
      );
      return env as unknown as CompanionToHostMessage;

    case "audio.playback.state":
      assertFields(
        isBoolean(d.speaking) &&
          isFiniteNumber(d.played_ms) &&
          d.played_ms >= 0 &&
          typeof d.playback_gen === "number" &&
          Number.isSafeInteger(d.playback_gen) &&
          d.playback_gen >= 0 &&
          (d.route === undefined ||
            d.route === "speaker" ||
            d.route === "headphones") &&
          (d.tail_ms === undefined ||
            (isFiniteNumber(d.tail_ms) && d.tail_ms >= 0)) &&
          (d.aec_full_duplex === undefined || isBoolean(d.aec_full_duplex)),
        env.type,
        "requires speaking, played_ms >= 0, safe integer playback_gen >= 0",
      );
      return env as unknown as CompanionToHostMessage;

    case "audio.playback_state":
      assertFields(
        isBoolean(d.playing) &&
          (d.route === undefined ||
            d.route === "speaker" ||
            d.route === "headphones") &&
          (d.tail_ms === undefined ||
            (isFiniteNumber(d.tail_ms) && d.tail_ms >= 0)) &&
          (d.playback_gen === undefined ||
            (typeof d.playback_gen === "number" &&
              Number.isSafeInteger(d.playback_gen) &&
              d.playback_gen >= 0)) &&
          (d.aec_full_duplex === undefined || isBoolean(d.aec_full_duplex)),
        env.type,
        "requires playing boolean and optional route/tail_ms/safe playback_gen",
      );
      return env as unknown as CompanionToHostMessage;

    case "mic.state":
      assertFields(
        typeof d.state === "string" &&
          VALID_MIC_STATES.has(d.state) &&
          ((d.reservation_id === undefined &&
            d.reserved_for_host === undefined) ||
            (isNonEmptyString(d.reservation_id) &&
              d.reservation_id.length <= 128 &&
              isBoolean(d.reserved_for_host) &&
              (!d.reserved_for_host || d.state === "off"))) &&
          (d.reason === undefined || typeof d.reason === "string"),
        env.type,
        "requires valid mic.state",
      );
      return env as unknown as CompanionToHostMessage;

    case "media.frame.meta":
      assertFields(
        isFiniteNumber(d.seq) &&
          (d.exclusion_epoch === undefined ||
            isNonNegativeSafeInt(d.exclusion_epoch)) &&
          isFiniteNumber(d.frame_gen) &&
          isFiniteNumber(d.display_id) &&
          isFiniteNumber(d.width) &&
          isFiniteNumber(d.height) &&
          isFiniteNumber(d.scale) &&
          ((d.verification_cmd_id === undefined &&
            d.screen_unchanged_after_action === undefined) ||
            (d.tile_budget_tier === "standard" &&
              isNonEmptyString(d.verification_cmd_id) &&
              d.verification_cmd_id.length <= 256 &&
              isBoolean(d.screen_unchanged_after_action))) &&
          (d.replaced_surface_seq === undefined ||
            (isFiniteNumber(d.replaced_surface_seq) &&
              Number.isSafeInteger(d.replaced_surface_seq) &&
              d.replaced_surface_seq > 0 &&
              d.replaced_surface_seq < d.seq)) &&
          (d.can_verify_choice === undefined ||
            typeof d.can_verify_choice === "boolean") &&
          (d.can_read_labels === undefined ||
            typeof d.can_read_labels === "boolean") &&
          (d.visual_labels === undefined ||
            (Array.isArray(d.visual_labels) &&
              d.visual_labels.length <= 80 &&
              d.visual_labels.every(
                (item) =>
                  isRecord(item) &&
                  isNonEmptyString(item.text) &&
                  item.text.length <= 160 &&
                  isTuple4Numbers(item.bounds) &&
                  (item.ax_actionable === undefined ||
                    isBoolean(item.ax_actionable)) &&
                  (item.ax_target === undefined ||
                    (item.ax_actionable === true &&
                      isVisualLabelTarget(item.ax_target))),
              ))) &&
          (d.roi_rect === undefined || isTuple4Numbers(d.roi_rect)) &&
          (d.roi_native_1x === undefined || isBoolean(d.roi_native_1x)) &&
          (d.last_pointer_marker === undefined ||
            isTuple2Numbers(d.last_pointer_marker)) &&
          (d.luma_grid_64x36_b64 === undefined ||
            (typeof d.luma_grid_64x36_b64 === "string" &&
              d.luma_grid_64x36_b64.length <= 4096)) &&
          isTuple4Numbers(d.active_display_rect) &&
          Array.isArray(d.displays) &&
          (d.other_display_windows === undefined ||
            (Array.isArray(d.other_display_windows) &&
              d.other_display_windows.every(
                (w) =>
                  isRecord(w) &&
                  isFiniteNumber(w.display_id) &&
                  Number.isInteger(w.display_id) &&
                  w.display_id > 0 &&
                  isNonEmptyString(w.app) &&
                  (w.title === undefined || typeof w.title === "string"),
              ))) &&
          isRecord(d.cursor) &&
          isFiniteNumber(d.cursor.x) &&
          isFiniteNumber(d.cursor.y) &&
          (d.capture_pid === undefined ||
            (isFiniteNumber(d.capture_pid) &&
              Number.isInteger(d.capture_pid) &&
              d.capture_pid > 0)) &&
          (d.capture_bundle_id === undefined ||
            typeof d.capture_bundle_id === "string") &&
          (d.interruption_revision === undefined ||
            (Number.isSafeInteger(d.interruption_revision) &&
              Number(d.interruption_revision) > 0)) &&
          (d.resume_ready === undefined ||
            (isBoolean(d.resume_ready) &&
              d.interruption_revision !== undefined)) &&
          (d.capture_monotonic_ms === undefined ||
            isFiniteNumber(d.capture_monotonic_ms)) &&
          (d.native_capture_fps === undefined ||
            (isFiniteNumber(d.native_capture_fps) &&
              d.native_capture_fps >= 0 &&
              d.native_capture_fps <= 1000)) &&
          (d.local_control_fps === undefined ||
            (isFiniteNumber(d.local_control_fps) &&
              d.local_control_fps >= 0 &&
              d.local_control_fps <= 1000)) &&
          (d.request_id === undefined || typeof d.request_id === "string"),
        env.type,
        "requires seq, frame_gen, display_id, dimensions, rect, displays, cursor",
      );
      return env as unknown as CompanionToHostMessage;

    case "ax.invalidated":
      assertFields(
        isNonNegativeSafeInt(d.frame_seq) &&
          isNonNegativeSafeInt(d.ax_generation) &&
          isNonNegativeSafeInt(d.target_pid) &&
          d.target_pid > 1 &&
          isNonEmptyString(d.target_bundle_id),
        env.type,
        "requires a capture anchor, generation and owner",
      );
      return env as unknown as CompanionToHostMessage;

    case "ax.unchanged":
      assertFields(
        isNonEmptyString(d.table_id) &&
          isNonNegativeSafeInt(d.table_frame_seq) &&
          isNonNegativeSafeInt(d.frame_seq) &&
          d.table_frame_seq < d.frame_seq &&
          isNonNegativeSafeInt(d.target_pid) &&
          d.target_pid > 1 &&
          isNonEmptyString(d.target_bundle_id),
        env.type,
        "requires a prior AX table, current frame and owner",
      );
      return env as unknown as CompanionToHostMessage;

    case "ax.verified":
    case "ax.elements": {
      const scan = d.scan as Record<string, unknown> | undefined;
      assertFields(
        scan === undefined ||
          (!!scan &&
            isNonNegativeSafeInt(scan.id) &&
            isNonNegativeSafeInt(scan.revision) &&
            isNonNegativeSafeInt(scan.generation) &&
            isFiniteNumber(scan.started_ms) &&
            scan.started_ms >= 0 &&
            isFiniteNumber(scan.finished_ms) &&
            scan.finished_ms >= scan.started_ms),
        env.type,
        "invalid AX scan interval or revision",
      );
      if (env.type === "ax.verified") {
        assertFields(
          scan !== undefined &&
            isNonEmptyString(d.table_id) &&
            isNonNegativeSafeInt(d.frame_seq) &&
            isNonNegativeSafeInt(d.target_pid) &&
            d.target_pid > 1 &&
            isNonEmptyString(d.target_bundle_id),
          env.type,
          "requires an AX scan, table and owner",
        );
        return env as unknown as CompanionToHostMessage;
      }
      assertFields(
        typeof d.table_id === "string" &&
          (d.request_id === undefined ||
            (isNonEmptyString(d.request_id) && d.request_id.length <= 128)) &&
          (d.arrived_from === undefined ||
            (isRecord(d.arrived_from) &&
              typeof d.arrived_from.table_id === "string" &&
              isNonNegativeSafeInt(d.arrived_from.index))) &&
          (d.chain_id === undefined || typeof d.chain_id === "string") &&
          (d.is_keyframe === undefined || isBoolean(d.is_keyframe)) &&
          isFiniteNumber(d.frame_seq) &&
          typeof d.target_bundle_id === "string" &&
          isFiniteNumber(d.target_pid) &&
          isBoolean(d.truncated) &&
          (d.selected_text === undefined ||
            typeof d.selected_text === "string") &&
          Array.isArray(d.elements),
        env.type,
        "requires table_id, frame_seq, target_bundle_id, target_pid, truncated, elements",
      );
      const elements = d.elements as unknown[];
      for (const el of elements) {
        assertFields(
          isRecord(el) &&
            isFiniteNumber(el.n) &&
            typeof el.role === "string" &&
            typeof el.name === "string" &&
            (el.enabled === undefined || isBoolean(el.enabled)) &&
            isTuple4Numbers(el.bounds) &&
            Array.isArray(el.actions) &&
            (el.ax_identifier === undefined ||
              typeof el.ax_identifier === "string") &&
            (el.window_id === undefined ||
              isNonNegativeSafeInt(el.window_id)) &&
            [el.scroll_x, el.scroll_y].every(
              (v) => v === undefined || (isFiniteNumber(v) && v >= 0 && v <= 1),
            ) &&
            (el.is_focused_editable === undefined ||
              isBoolean(el.is_focused_editable)) &&
            (el.parent_n === undefined || isNonNegativeSafeInt(el.parent_n)) &&
            (el.selection_group === undefined ||
              isNonNegativeSafeInt(el.selection_group)) &&
            (el.is_selectable_row === undefined ||
              isBoolean(el.is_selectable_row)) &&
            (el.is_default === undefined || isBoolean(el.is_default)) &&
            (el.is_cancel === undefined || isBoolean(el.is_cancel)) &&
            (el.in_dialog === undefined || isBoolean(el.in_dialog)) &&
            (el.shortcut === undefined || typeof el.shortcut === "string"),
          env.type,
          "each element requires n, role, name, bounds[4], actions[]",
        );
      }
      const sanitized = sanitizeAxElements(d as unknown as AxElementsData);
      return {
        ...env,
        type: "ax.elements",
        data: sanitized,
      };
    }

    case "computer.command.results":
      assertFields(
        isNonEmptyString(d.cmd_id) &&
          isBoolean(d.ok) &&
          (d.lease_epoch === undefined ||
            isNonNegativeSafeInt(d.lease_epoch)) &&
          (d.aborted_at === undefined || isNonNegativeSafeInt(d.aborted_at)) &&
          (d.post_state === undefined || isRecord(d.post_state)) &&
          (d.observed_monotonic_ms === undefined ||
            (isFiniteNumber(d.observed_monotonic_ms) &&
              d.observed_monotonic_ms >= 0)) &&
          (d.local_vision_process_ms === undefined ||
            (isFiniteNumber(d.local_vision_process_ms) &&
              d.local_vision_process_ms >= 0)) &&
          (d.visual_outcome === undefined ||
            isValidVisualPrimitiveOutcome(d.visual_outcome)),
        env.type,
        "requires cmd_id and ok",
      );
      return env as unknown as CompanionToHostMessage;

    case "computer.input.nack": {
      assertFields(
        isNonEmptyString(d.reason) &&
          (d.interruption_revision === undefined ||
            (Number.isSafeInteger(d.interruption_revision) &&
              Number(d.interruption_revision) > 0)) &&
          (d.raw_reason === undefined || isNonEmptyString(d.raw_reason)) &&
          (d.reason !== "unknown_future_reason" ||
            isNonEmptyString(d.raw_reason)) &&
          Array.isArray(d.held_released) &&
          d.held_released.every((entry) => typeof entry === "string") &&
          (d.cmd_id === undefined || isNonEmptyString(d.cmd_id)) &&
          (d.correlation_id === undefined ||
            typeof d.correlation_id === "string") &&
          (d.lease_epoch === undefined || isNonNegativeSafeInt(d.lease_epoch)),
        env.type,
        "requires non-empty reason (and raw_reason if sentinel) and held_released[]",
      );
      if (
        KNOWN_WIRE_NACK_REASONS.has(d.reason as SkydiveNackReason) ||
        d.reason === "unknown_future_reason"
      ) {
        return env as unknown as CompanionToHostMessage;
      }
      const normalized: ComputerInputNackData = {
        ...(d as unknown as ComputerInputNackData),
        reason: "unknown_future_reason",
        raw_reason: d.reason,
      };
      return {
        ...env,
        type: "computer.input.nack",
        data: normalized,
      };
    }

    case "confirm.response": {
      const hasAnyBinding =
        d.session_id !== undefined ||
        d.turn_id !== undefined ||
        d.action_id !== undefined;
      assertFields(
        isNonEmptyString(d.confirm_id) &&
          isBoolean(d.approved) &&
          (d.code === undefined ||
            (d.code === "stale_context" &&
              !d.approved &&
              d.source === "cancel" &&
              isNonEmptyString(d.cmd_id) &&
              isNonEmptyString(d.check_id))) &&
          (!d.approved ||
            (d.source === "tab" &&
              isNonEmptyString(d.cmd_id) &&
              isNonEmptyString(d.check_id))) &&
          (!hasAnyBinding ||
            (isNonEmptyString(d.session_id) &&
              isNonEmptyString(d.turn_id) &&
              isNonEmptyString(d.action_id))),
        env.type,
        "requires confirm_id, approved, Tab and command/check IDs for approval, and a complete binding tuple when bound",
      );
      return env as unknown as CompanionToHostMessage;
    }

    case "launcher.state":
      assertFields(
        isBoolean(d.visible) &&
          isBoolean(d.working) &&
          (d.returning === undefined || isBoolean(d.returning)) &&
          VALID_BUDDY_STATES.has(d.state as SkydiveBuddyState) &&
          isBoolean(d.settings_ready),
        env.type,
        "requires visible, working, state, settings_ready",
      );
      return env as unknown as CompanionToHostMessage;

    case "ui.action":
      assertFields(
        d.action === "open_settings" ||
          d.action === "toggle_mode" ||
          d.action === "stop",
        env.type,
        "requires action in {open_settings, toggle_mode, stop}",
      );
      return env as unknown as CompanionToHostMessage;

    case "permissions.status":
    case "permissions.request":
      assertFields(
        VALID_PERMISSION_VALUES.has(
          d.screen_recording as SkydivePermissionValue,
        ) &&
          (d.accessibility === "granted" || d.accessibility === "denied") &&
          VALID_PERMISSION_VALUES.has(d.microphone as SkydivePermissionValue) &&
          (d.text_only_safe === undefined ||
            (env.type === "permissions.status" &&
              d.text_only_safe === true &&
              d.screen_recording === "denied" &&
              d.accessibility === "granted")) &&
          isBoolean(d.relaunch_required),
        env.type,
        "requires screen_recording, accessibility, microphone, relaunch_required",
      );
      return env as unknown as CompanionToHostMessage;

    case "settings.get":
    case "settings.set":
      assertFields(
        isNonEmptyString(d.request_id) &&
          (env.type === "settings.get" ||
            (isNonEmptyString(d.id) && typeof d.value === "string")),
        env.type,
        "requires request_id (and id/value for settings.set)",
      );
      return env as unknown as CompanionToHostMessage;

    case "capture.state":
      assertFields(
        (d.state === "active" ||
          d.state === "draining" ||
          d.state === "hibernated") &&
          isNonNegativeSafeInt(d.generation) &&
          (d.frame_gen === undefined || isNonNegativeSafeInt(d.frame_gen)) &&
          isNonNegativeSafeInt(d.drained_commands) &&
          isNonNegativeSafeInt(d.drained_inspects) &&
          (d.reason === undefined || typeof d.reason === "string") &&
          (d.request_id === undefined ||
            (isNonEmptyString(d.request_id) && d.request_id.length <= 128)),
        env.type,
        "requires state in {active, draining, hibernated}, safe integer generation, optional frame_gen, drained_commands, drained_inspects, and optional request_id (1..128 chars)",
      );
      return env as unknown as CompanionToHostMessage;

    case "privacy.suppressed":
      assertFields(
        isBoolean(d.active) &&
          (d.reason === undefined || typeof d.reason === "string"),
        env.type,
        "requires active boolean and optional reason",
      );
      return env as unknown as CompanionToHostMessage;

    default:
      throw new ProtocolValidationError(
        "UNKNOWN_MESSAGE_TYPE",
        `Unknown companion message type: ${env.type}`,
      );
  }
}

export function validateHostMessage(raw: unknown): HostToCompanionMessage {
  const env = validateEnvelope(raw);
  const d = env.data;

  switch (env.type) {
    case "session.created":
      assertFields(
        isNonEmptyString(d.session_id) &&
          (d.host_mic_reservation_id === undefined ||
            (isNonEmptyString(d.host_mic_reservation_id) &&
              d.host_mic_reservation_id.length <= 128)) &&
          VALID_MODES.has(d.mode as SkydiveMode) &&
          Array.isArray(d.capabilities) &&
          d.capabilities.every(isNonEmptyString) &&
          (d.negotiated_capabilities === undefined ||
            (Array.isArray(d.negotiated_capabilities) &&
              d.negotiated_capabilities.every((c) => typeof c === "string"))) &&
          (d.visual_primitives === undefined ||
            isValidVisualPrimitiveProfile(d.visual_primitives)) &&
          (d.protocol_version === undefined ||
            (typeof d.protocol_version === "number" &&
              Number.isSafeInteger(d.protocol_version) &&
              d.protocol_version >= 1)) &&
          (d.protocol_minor === undefined ||
            isNonNegativeSafeInt(d.protocol_minor)) &&
          Array.isArray(d.protected_bundle_ids) &&
          d.protected_bundle_ids.every(isNonEmptyString) &&
          (d.exclusion_epoch === undefined ||
            isNonNegativeSafeInt(d.exclusion_epoch)) &&
          (d.excluded_window_ids === undefined ||
            isWindowIdList(d.excluded_window_ids)) &&
          (d.visible === undefined || isBoolean(d.visible)) &&
          (d.single_display === undefined || isBoolean(d.single_display)) &&
          (d.send_system_audio === undefined ||
            isBoolean(d.send_system_audio)) &&
          (d.voice_input_enabled === undefined ||
            isBoolean(d.voice_input_enabled)) &&
          (d.voice_stt_mode === undefined ||
            d.voice_stt_mode === "native" ||
            d.voice_stt_mode === "server"),
        env.type,
        "requires session_id, mode, capabilities, protected_bundle_ids",
      );
      if (
        d.protocol_version !== undefined &&
        d.protocol_version !== SKYDIVE_PROTOCOL_VERSION
      ) {
        throw new ProtocolValidationError(
          "UNSUPPORTED_PROTOCOL_VERSION",
          `Unsupported host protocol_version: ${String(d.protocol_version)}`,
        );
      }
      return env as unknown as HostToCompanionMessage;

    case "launcher.history":
      assertFields(
        Array.isArray(d.prompts) &&
          d.prompts.length <= 100 &&
          d.prompts.every((item) => typeof item === "string"),
        env.type,
        "requires up to 100 typed prompts",
      );
      return env as unknown as HostToCompanionMessage;

    case "computer.label.updated":
      assertFields(
        VALID_BUDDY_STATES.has(d.state as SkydiveBuddyState) &&
          (d.ax_table_id === undefined || isNonEmptyString(d.ax_table_id)) &&
          (d.prepare_labels === undefined ||
            (d.state === "thinking" &&
              d.frame_seq !== undefined &&
              isTuple4Numbers(d.prepare_labels))) &&
          (d.frame_seq === undefined ||
            (isFiniteNumber(d.frame_seq) &&
              Number.isInteger(d.frame_seq) &&
              d.frame_seq >= 0 &&
              d.frame_seq <= 0xffffffff)) &&
          typeof d.label === "string",
        env.type,
        "requires valid state and label",
      );
      return env as unknown as HostToCompanionMessage;

    case "computer.commands":
      assertFields(
        isNonEmptyString(d.cmd_id) &&
          (d.check_id === undefined || isNonEmptyString(d.check_id)) &&
          VALID_MODES.has(d.mode as SkydiveMode) &&
          isFiniteNumber(d.frame_seq) &&
          isFiniteNumber(d.frame_gen) &&
          (d.input_speech_seq === undefined ||
            (d.mode === "drive" &&
              isNonNegativeSafeInt(d.input_speech_seq) &&
              d.input_speech_seq > 0 &&
              isNonNegativeSafeInt(d.input_capture_pid) &&
              d.input_capture_pid > 1)) &&
          (d.lease_epoch === undefined ||
            isNonNegativeSafeInt(d.lease_epoch)) &&
          Array.isArray(d.cmds) &&
          validClickPacing(d, d.cmds) &&
          validCommandWaypoints(d.cmds) &&
          validCommandVisualPrimitives(d.cmds),
        env.type,
        "requires cmd_id, mode, frame_seq, frame_gen, cmds[]",
      );
      return env as unknown as HostToCompanionMessage;

    case "computer.hold":
      assertFields(
        isFiniteNumber(d.hold_epoch) &&
          Number.isInteger(d.hold_epoch) &&
          d.hold_epoch >= 0 &&
          (d.speech_seq === undefined ||
            (isFiniteNumber(d.speech_seq) &&
              Number.isSafeInteger(d.speech_seq) &&
              d.speech_seq >= 0)) &&
          isBoolean(d.held),
        env.type,
        "requires non-negative integer hold_epoch and held boolean",
      );
      return env as unknown as HostToCompanionMessage;

    case "computer.inspect.request":
      assertFields(
        isNonEmptyString(d.request_id) &&
          (d.tier === "inspect" || d.tier === "standard") &&
          (d.peek_display_id === undefined ||
            (d.tier === "standard" &&
              !d.read_labels &&
              d.ax_frame_seq === undefined &&
              isFiniteNumber(d.source_frame_gen) &&
              Number.isSafeInteger(d.source_frame_gen) &&
              d.source_frame_gen > 0 &&
              isFiniteNumber(d.peek_display_id) &&
              Number.isInteger(d.peek_display_id) &&
              d.peek_display_id > 0 &&
              d.peek_display_id <= 0xffffffff)) &&
          (d.ax_frame_seq === undefined ||
            (d.tier === "standard" &&
              !d.read_labels &&
              isFiniteNumber(d.ax_frame_seq) &&
              Number.isInteger(d.ax_frame_seq) &&
              d.ax_frame_seq > 0 &&
              d.ax_frame_seq <= 0xffffffff)) &&
          (d.read_labels === undefined ||
            d.read_labels === false ||
            (d.read_labels === true && isTuple4Numbers(d.rect))) &&
          (d.rect === undefined || isTuple4Numbers(d.rect)) &&
          (d.roi_native_1x === undefined ||
            (isBoolean(d.roi_native_1x) &&
              (!d.roi_native_1x || isTuple4Numbers(d.rect)))),
        env.type,
        "requires request_id, a capture tier, and optional rect[4]",
      );
      return env as unknown as HostToCompanionMessage;

    case "audio.clear":
      assertFields(
        typeof d.reason === "string" && VALID_AUDIO_CLEAR_REASONS.has(d.reason),
        env.type,
        "requires valid audio.clear reason",
      );
      return env as unknown as HostToCompanionMessage;

    case "computer.safety.started":
    case "computer.safety.finished":
      assertFields(
        isNonEmptyString(d.cmd_id) &&
          ((env.type === "computer.safety.started" &&
            isNonEmptyString(d.check_id)) ||
            VALID_SAFETY_OUTCOMES.has(d.outcome as SkydiveSafetyOutcome)),
        env.type,
        "requires cmd_id and valid outcome",
      );
      return env as unknown as HostToCompanionMessage;

    case "confirm.request": {
      const hasAnyBinding =
        d.session_id !== undefined ||
        d.turn_id !== undefined ||
        d.action_id !== undefined ||
        d.expires_at_ms !== undefined;
      assertFields(
        isNonEmptyString(d.confirm_id) &&
          isNonEmptyString(d.cmd_id) &&
          isNonEmptyString(d.check_id) &&
          isRecord(d.command) &&
          isNonEmptyString(d.command.verb) &&
          !isClickPacingCommand(d.command) &&
          typeof d.command.line === "string" &&
          Array.isArray(d.command.args) &&
          isNonNegativeSafeInt(d.frame_seq) &&
          d.target_patch_hash === undefined &&
          isNonNegativeSafeInt(d.frame_gen) &&
          VALID_MODES.has(d.mode as SkydiveMode) &&
          (d.input_capture_pid === undefined ||
            (isNonNegativeSafeInt(d.input_capture_pid) &&
              d.input_capture_pid > 0)) &&
          (d.target_bundle_id === undefined ||
            isNonEmptyString(d.target_bundle_id)) &&
          typeof d.summary === "string" &&
          isFiniteNumber(d.countdown_s) &&
          d.countdown_s > 0 &&
          (!hasAnyBinding ||
            (isNonEmptyString(d.session_id) &&
              isNonEmptyString(d.turn_id) &&
              isNonEmptyString(d.action_id) &&
              isFiniteNumber(d.expires_at_ms) &&
              d.expires_at_ms > 0)),
        env.type,
        "requires confirm_id, cmd_id, summary, countdown_s > 0, and complete valid binding tuple when bound",
      );
      return env as unknown as HostToCompanionMessage;
    }

    case "say":
      assertFields(
        typeof d.text === "string" && isBoolean(d.speak),
        env.type,
        "requires text and speak",
      );
      return env as unknown as HostToCompanionMessage;

    case "user.caption":
      assertFields(
        typeof d.text === "string" &&
          isBoolean(d.is_final) &&
          (d.source === "voice" || d.source === "text"),
        env.type,
        "requires text, is_final, and source ('voice' | 'text')",
      );
      return env as unknown as HostToCompanionMessage;

    case "ink.draw":
      assertFields(
        (d.shape === "circle" ||
          d.shape === "highlight" ||
          d.shape === "arrow" ||
          d.shape === "rect" ||
          d.shape === "fill" ||
          d.shape === "platter" ||
          (d.shape === "line" && isTuple2Numbers(d.end)) ||
          (d.shape === "arc" &&
            isTuple2Numbers(d.angles) &&
            d.angles.every((angle) => Math.abs(angle) <= 360)) ||
          (d.shape === "polyline" &&
            Array.isArray(d.points) &&
            d.points.length >= 2) ||
          (d.shape === "ink" && validRasterInk(d)) ||
          d.shape === "label" ||
          d.shape === "step" ||
          d.shape === "answer") &&
          isTuple4Numbers(d.rect) &&
          (d.end === undefined || isTuple2Numbers(d.end)) &&
          (d.points === undefined ||
            (Array.isArray(d.points) &&
              d.points.length <= 256 &&
              d.points.every(isTuple2Numbers))) &&
          (d.clip === undefined || isTuple4Numbers(d.clip)) &&
          isFiniteNumber(d.ttl_ms),
        env.type,
        "requires valid shape, rect[4], ttl_ms",
      );
      return env as unknown as HostToCompanionMessage;

    case "ink.clear":
      return env as unknown as HostToCompanionMessage;

    case "ui.visibility":
      assertFields(
        isBoolean(d.visible) &&
          (d.open_composer === undefined || isBoolean(d.open_composer)) &&
          (d.focus_composer === undefined || isBoolean(d.focus_composer)),
        env.type,
        "requires boolean visibility and editor flags",
      );
      return env as unknown as HostToCompanionMessage;

    case "settings.response":
      assertFields(
        isNonEmptyString(d.request_id) &&
          (d.excluded_window_ids === undefined ||
            isWindowIdList(d.excluded_window_ids)) &&
          (d.single_display === undefined || isBoolean(d.single_display)) &&
          (d.send_system_audio === undefined ||
            isBoolean(d.send_system_audio)) &&
          (d.voice_input_enabled === undefined ||
            isBoolean(d.voice_input_enabled)) &&
          (d.voice_stt_mode === undefined ||
            d.voice_stt_mode === "native" ||
            d.voice_stt_mode === "server"),
        env.type,
        "requires request_id",
      );
      return env as unknown as HostToCompanionMessage;

    case "permissions.get":
    case "permissions.prompt":
    case "permissions.relaunch":
      return env as unknown as HostToCompanionMessage;

    case "turn.cancel":
      assertFields(
        isNonEmptyString(d.reason) &&
          (d.turn_id === undefined || typeof d.turn_id === "string"),
        env.type,
        "requires non-empty reason",
      );
      return env as unknown as HostToCompanionMessage;

    case "mic.control":
      assertFields(
        typeof d.action === "string" &&
          ((VALID_MIC_CONTROL_ACTIONS.has(d.action) &&
            d.reservation_id === undefined &&
            (d.commit === undefined || isBoolean(d.commit))) ||
            ((d.action === "reserve_for_host" ||
              d.action === "release_from_host") &&
              d.commit === undefined &&
              isNonEmptyString(d.reservation_id) &&
              d.reservation_id.length <= 128)),
        env.type,
        "requires a mic action or a scoped host reservation",
      );
      return env as unknown as HostToCompanionMessage;

    case "session.lease":
      assertFields(
        isNonEmptyString(d.session_id) &&
          isNonEmptyString(d.owner) &&
          isNonEmptyString(d.lease_id) &&
          isNonNegativeSafeInt(d.epoch) &&
          isFiniteNumber(d.expires_at_ms) &&
          d.expires_at_ms >= 0,
        env.type,
        "requires session_id, owner, lease_id, non-negative integer epoch, and expires_at_ms",
      );
      return env as unknown as HostToCompanionMessage;

    case "ui.excluded_windows":
      assertFields(
        (d.exclusion_epoch === undefined ||
          isNonNegativeSafeInt(d.exclusion_epoch)) &&
          isWindowIdList(d.window_ids),
        env.type,
        "requires window_ids uint32[]",
      );
      return env as unknown as HostToCompanionMessage;

    case "capture.power":
      assertFields(
        (d.state === "active" || d.state === "hibernate") &&
          (d.reason === undefined || typeof d.reason === "string") &&
          (d.request_id === undefined ||
            (isNonEmptyString(d.request_id) && d.request_id.length <= 128)) &&
          (d.drain_timeout_ms === undefined ||
            (isFiniteNumber(d.drain_timeout_ms) &&
              d.drain_timeout_ms >= 0 &&
              d.drain_timeout_ms <= 60_000)),
        env.type,
        "requires state in {active, hibernate}, optional request_id (1..128 chars), and optional drain_timeout_ms in 0..60000",
      );
      return env as unknown as HostToCompanionMessage;

    case "session.stop":
      assertFields(
        VALID_STOP_REASONS.has(d.reason as SkydiveStopReason),
        env.type,
        "requires valid stop reason",
      );
      return env as unknown as HostToCompanionMessage;

    default:
      throw new ProtocolValidationError(
        "UNKNOWN_MESSAGE_TYPE",
        `Unknown host message type: ${env.type}`,
      );
  }
}

export function parseEnvelopeJson(text: string): SkydiveEnvelope {
  let parsed: unknown;
  try {
    parsed = JSON.parse(text);
  } catch (error) {
    throw new ProtocolValidationError(
      "INVALID_JSON",
      `Failed to parse envelope JSON: ${error instanceof Error ? error.message : String(error)}`,
    );
  }
  return validateEnvelope(parsed);
}
