export const SKYDIVE_PROTOCOL_VERSION = 1 as const;
export const MAX_SOCKET_PATH_BYTES = 103;
export const AUTH_TIMEOUT_MS = 5_000;
export const BINARY_HEADER_BYTES = 13;
export const MAX_JPEG_BYTES = 8 * 1024 * 1024;
export const MAX_WAIT_MS = 10_000;
export const MAX_CLICK_PACING_MS = 10_000;
export const CONFIRM_COUNTDOWN_SECONDS = 30;
export const SKYDIVE_EVENT_SOURCE_USER_DATA = 0x534b5944;

export const BINARY_KIND_JPEG = 1 as const;
export const BINARY_KIND_MIC_PCM16 = 2 as const;
export const BINARY_KIND_TTS_PCM16 = 3 as const;
export const BINARY_KIND_ROI_JPEG = 4 as const;

export type SkydiveBinaryKind =
  | typeof BINARY_KIND_JPEG
  | typeof BINARY_KIND_MIC_PCM16
  | typeof BINARY_KIND_TTS_PCM16
  | typeof BINARY_KIND_ROI_JPEG;

export type SkydiveMode = "dry-run" | "background" | "drive" | "guide";
export type SkydiveVoiceMode =
  | "off"
  | "local-live"
  | "xai-live"
  | "push-to-talk";
export type SkydiveVoiceSttMode = "native" | "server";
export type SkydiveMicState =
  | "off"
  | "starting"
  | "listening"
  | "muted"
  | "paused"
  | "unavailable";
export type SkydiveMicControlAction = "start" | "stop" | "mute" | "unmute";
export type SkydiveLauncherState =
  | "closed"
  | "returning"
  | "visible"
  | "working";
export type SkydiveBuddyState =
  | "idle"
  | "listening"
  | "thinking"
  | "working"
  | "waiting"
  | "paused"
  | "error"
  | "done";

export type SkydiveSafetyOutcome =
  | "allow"
  | "confirm"
  | "block"
  | "would_confirm";

export type SkydiveStopReason =
  | "user_stop"
  | "escape_killswitch"
  | "shutdown"
  | "update_if_idle";

export type SkydiveNackReason =
  | "user_takeover"
  | "escape_killswitch"
  | "stale_display_frame"
  | "background_target_unavailable"
  | "protected_app"
  | "secure_input"
  | "tcc_denied"
  | "user_stop"
  | "shutdown"
  | "update_if_idle"
  | "lease_preempted"
  | "stale_lease_epoch"
  | "unknown_future_reason";

export type SkydivePermissionValue = "granted" | "denied" | "not_determined";
export type SkydiveBinaryPermissionValue = "granted" | "denied";
export type SkydivePermissionName =
  | "screen_recording"
  | "accessibility"
  | "microphone";
export type SkydivePermissionAction = "prompt" | "open_settings" | "relaunch";

export type SkydiveInkShape =
  | "line"
  | "fill"
  | "polyline"
  | "arc"
  | "ink"
  | "platter"
  | "circle"
  | "highlight"
  | "arrow"
  | "rect"
  | "label"
  | "step"
  | "answer";

export type SkydiveCoordinateSpace = "auto" | "pixels" | "norm1000";
export type SkydivePointerSpeedMode = "balanced" | "deliberate" | "fast";
export type SkydiveTileBudgetTier = "standard" | "inspect";
export type StreamCommandOp = "begin" | "delta" | "ready" | "cancelled";
export type SkydiveSleepMode = "fixed" | "elapsed_credit";
export type SkydiveInterruptScope = "pointer" | "keyboard" | "click" | "all";
export type SkydiveCommandResultStatus = "succeeded" | "skipped" | "error";
export type SkydiveCommandResultCode =
  | "ok"
  | "stale_context"
  | "effect_unknown"
  | "stale_display_frame"
  | "overlapping_live_typing"
  | "review_cancelled"
  | "cancelled"
  | "tcc_denied"
  | "protected_app"
  | "secure_input"
  | "lease_preempted"
  | "stale_lease_epoch"
  | "execution_failed";
export type SkydiveAudioClearReason =
  | "user_barge_in"
  | "escape"
  | "stop"
  | "watchdog_timeout"
  | "voice_reconfigure";

export interface SkydiveQuietPeriods {
  readonly pointer_ms: number;
  readonly keyboard_ms: number;
  readonly click_ms: number;
}

export const PROTECTED_MAC_BUNDLE_IDS: readonly string[] = [
  "com.apple.systempreferences",
  "com.apple.keychainaccess",
  "com.apple.SecurityAgent",
  "com.apple.UserNotificationCenter",
  "com.apple.Passwords",
];

export function isProtectedBundleId(bundleId: string | undefined): boolean {
  if (!bundleId) return false;
  const trimmed = bundleId.trim().toLowerCase();
  if (trimmed.length === 0) return false;
  return PROTECTED_MAC_BUNDLE_IDS.some(
    (entry) => entry.toLowerCase() === trimmed,
  );
}

export interface SkydiveLogger {
  info(event: string, fields?: Record<string, unknown>): void;
  warn(event: string, fields?: Record<string, unknown>): void;
  error(event: string, fields?: Record<string, unknown>): void;
}

export function createNoopLogger(): SkydiveLogger {
  return {
    info: () => {},
    warn: () => {},
    error: () => {},
  };
}

export interface SkydiveControlOption {
  readonly value: string;
  readonly label: string;
  readonly caption?: string;
  readonly group?: string;
  readonly provider?: string;
  readonly needsApiKey?: boolean;
}

export interface SkydiveSettingControl {
  readonly id: string;
  readonly label: string;
  readonly kind:
    | "toggle"
    | "choice"
    | "slider"
    | "text"
    | "shortcut"
    | "action"
    | "info";
  readonly value: string;
  readonly enabled: boolean;
  readonly hint?: string;
  readonly choices?: readonly SkydiveControlOption[];
  readonly minimum?: number;
  readonly maximum?: number;
  readonly step?: number;
}

export interface SkydiveSettingsSection {
  readonly title: string;
  readonly controls: readonly SkydiveSettingControl[];
}

export interface SkydiveAnchor {
  readonly x: number;
  readonly y: number;
  readonly diameter?: number;
}

export interface SkydivePermissionsStatus {
  /** A one-shot native privacy recheck. Never authorizes desktop input or audio. */
  readonly text_only_safe?: boolean;
  readonly screen_recording: SkydivePermissionValue;
  readonly accessibility: SkydiveBinaryPermissionValue;
  readonly microphone: SkydivePermissionValue;
  readonly relaunch_required: boolean;
}

export interface SkydiveStatus {
  readonly available: boolean;
  readonly enabled: boolean;
  readonly state: SkydiveLauncherState;
  readonly mode: SkydiveMode;
  readonly settingsReady: boolean;
  readonly companionConnected: boolean;
  readonly error?: string;
}

export interface SkydiveEnvelope<
  TType extends string = string,
  TData extends object = Record<string, unknown>,
> {
  readonly type: TType;
  readonly id: string;
  readonly seq: number;
  readonly ts: number;
  readonly data: TData;
  readonly v?: string;
  readonly correlation_id?: string;
}

export interface SkydiveBinaryFrame {
  readonly kind: SkydiveBinaryKind;
  readonly ts: number;
  readonly seq: number;
  readonly payload: Uint8Array;
}

export interface SessionCreatedData {
  /** A running host audio track survives companion restarts. */
  readonly host_mic_reservation_id?: string;
  readonly launcher_shortcut?: string;
  readonly session_id: string;
  readonly mode: SkydiveMode;
  readonly capabilities: readonly string[];
  readonly negotiated_capabilities?: readonly string[];
  readonly visual_primitives?: VisualPrimitiveCapabilityProfile;
  readonly protected_bundle_ids: readonly string[];
  readonly protocol_version?: number;
  readonly protocol_minor?: number;
  readonly visible?: boolean;
  readonly voice_input_enabled?: boolean;
  readonly voice_stt_mode?: SkydiveVoiceSttMode;
  readonly anchor?: SkydiveAnchor;
  readonly frame_rate?: number;
  readonly shows_cursor?: boolean;
  readonly single_display?: boolean;
  readonly target_bundle_id?: string;
  readonly quiet_periods?: SkydiveQuietPeriods;
  readonly pointer_speed_mode?: SkydivePointerSpeedMode;
  readonly enable_private_spi?: boolean;
  readonly send_system_audio?: boolean;
  readonly exclusion_epoch?: number;
  readonly excluded_window_ids?: readonly number[];
}

export interface SessionLeaseData {
  readonly session_id: string;
  readonly owner: string;
  readonly lease_id: string;
  readonly epoch: number;
  readonly expires_at_ms: number;
  readonly lock_display?: boolean;
  readonly locked_display_id?: number;
}

export interface UiExcludedWindowsData {
  readonly exclusion_epoch?: number;
  readonly window_ids: readonly number[];
}

export interface ComputerLabelUpdatedData {
  readonly state: SkydiveBuddyState;
  /** Keep the observed native element handles available while this step is in flight. */
  readonly ax_table_id?: string;
  /** Prepare local text recognition for a possible drawing-surface match. */
  readonly prepare_labels?: readonly [number, number, number, number];
  /** Pin the observation's visual reference for coordinate-only clicks. */
  readonly frame_seq?: number;
  readonly label: string;
  readonly detail?: string;
}

export interface ComputerCommandElementRef {
  /** Keep the requested foreground click position while revalidating this element. */
  readonly preserve_point?: boolean;
  /** Revalidate a model-selected text cue just before a dependent click. */
  readonly cue_index?: number;
  readonly table_id: string;
  readonly index: number;
}

export interface ComputerCommandTargetPoint {
  readonly x: number;
  readonly y: number;
  readonly display?: number;
  readonly space?: "points" | "norm1000" | "pixels";
}

/** A display-only pause. The separate Guardian protocol owns approvals. */
export type ClickPacingArgs =
  | readonly ["cancel"]
  | readonly [ms: number, x: number, y: number, action: string];

export function isClickPacingAction(value: unknown): value is string {
  return (
    typeof value === "string" && /^\p{L}[\p{L}\p{M} '’-]{0,31}$/u.test(value)
  );
}

export function isClickPacingArgs(value: unknown): value is ClickPacingArgs {
  if (!Array.isArray(value)) return false;
  if (value.length === 1) return value[0] === "cancel";
  if (value.length !== 4) return false;
  const [ms, x, y, action] = value;
  return (
    Number.isFinite(ms) &&
    ms > 0 &&
    ms <= MAX_CLICK_PACING_MS &&
    Number.isFinite(x) &&
    x >= 0 &&
    x <= 32768 &&
    Number.isFinite(y) &&
    y >= 0 &&
    y <= 32768 &&
    isClickPacingAction(action)
  );
}

export type VisualPrimitiveOperation = "hold_until" | "trigger_once";
export type VisualPrimitiveCondition =
  | "enter"
  | "cross_x"
  | "cross_y"
  | "dist_lt"
  | "gap_x_lt"
  | "gap_y_lt";
export type VisualPrimitiveAnchorKind = "point" | "bbox";

export interface VisualPrimitiveCapabilityProfile {
  readonly version: 1;
  readonly operations: readonly VisualPrimitiveOperation[];
  readonly conditions: readonly VisualPrimitiveCondition[];
  readonly anchor: readonly VisualPrimitiveAnchorKind[];
  readonly max_targets: number;
}

export interface VisualPrimitiveTargetAnchor {
  readonly x: number;
  readonly y: number;
  readonly bbox?: readonly [number, number, number, number];
}

export interface ComputerCommandVisualPrimitive {
  readonly operation: VisualPrimitiveOperation;
  readonly condition: VisualPrimitiveCondition;
  readonly anchor: VisualPrimitiveTargetAnchor;
  /** Optional second tracked target (`ref_target`) for relative conditions (`dist_lt`, `gap_x_lt`, `gap_y_lt`). */
  readonly second_anchor?: VisualPrimitiveTargetAnchor;
  /** Target region [x, y, w, h] for `enter`, or threshold value for `cross_*` / relative distance conditions. */
  readonly region?: readonly [number, number, number, number];
  readonly threshold?: number;
  /** Optional direction for `cross_x` / `cross_y`: `increasing` (>=) or `decreasing` (<=). */
  readonly direction?: "increasing" | "decreasing";
  /** Reference frame `companionSeq` (`F0`) where `anchor` was selected. */
  readonly reference_frame_seq: number;
  /** Maximum active tracking duration in milliseconds. */
  readonly timeout_ms: number;
  /** Action key (or safe 2-key combo for `hold_until`) or click target (`trigger_once`). */
  readonly key?: string;
  readonly click_point?: readonly [number, number];
  /** Optional trigger hold duration in milliseconds (`18..1000`, `trigger_once` only). */
  readonly hold_ms?: number;
  /** Optional background key (or safe 2-key combo) kept held while watching (`trigger_once` only). */
  readonly while_held?: string;
}

export type VisualPrimitiveOutcomeStatus =
  | "triggered"
  | "released"
  | "timeout"
  | "lost"
  | "uncertain"
  | "cancelled"
  | "missed_historical"
  | "unsupported";

export interface VisualPrimitiveOutcome {
  readonly status: VisualPrimitiveOutcomeStatus;
  readonly tracker_state?: "tracking" | "uncertain" | "lost";
  readonly frames_processed?: number;
  readonly backtrack_ms?: number;
  readonly lead_compensation_ms?: number;
  readonly final_point?: readonly [number, number];
  readonly second_final_point?: readonly [number, number];
  readonly tracker_backend?: string;
}

export interface ComputerCommandItem {
  readonly line: string;
  readonly verb: string;
  readonly args: readonly (string | number)[];
  readonly element?: ComputerCommandElementRef;
  /** Require this editor to still be focused before inserting or submitting a browser query. */
  readonly input_focus?: ComputerCommandElementRef;
  readonly target?: ComputerCommandTargetPoint;
  readonly end_target?: ComputerCommandTargetPoint;
  /** Continuous curved/polyline drag path (`MouseDown(p0) -> MouseDragged(p_i)* -> MouseUp(p_N)`). */
  readonly waypoints?: readonly ComputerCommandTargetPoint[];
  readonly click_count?: number;
  /** Request local labels on the next post-click image of this surface. */
  readonly read_labels_after?: boolean;
  /** Native visual closed-loop primitive payload (`visual_primitive_v1`). */
  readonly visual_primitive?: ComputerCommandVisualPrimitive;
}

export interface StreamingCommandUpdate {
  readonly op: StreamCommandOp;
  readonly command_id: string;
  readonly command_type?: "type" | "ink" | "label" | "command";
  readonly batch_seq?: number;
  readonly input_capture_monotonic_ms?: number;
  readonly input_capture_ntp_ms?: number;
  readonly append?: string;
  readonly points?: readonly (readonly [number, number])[];
  readonly command?: ComputerCommandItem;
  readonly sleep_mode?: SkydiveSleepMode;
}

export interface ComputerCommandsData {
  /** A focus-relative first keyboard action must still address the speech-onset control. */
  readonly input_speech_seq?: number;
  readonly check_id?: string;
  readonly input_capture_pid?: number;
  readonly cmd_id: string;
  readonly mode: SkydiveMode;
  readonly frame_seq: number;
  readonly frame_gen: number;
  readonly lease_epoch?: number;
  readonly target_bundle_id?: string;
  readonly cmds: readonly ComputerCommandItem[];
  readonly batch_seq?: number;
  readonly input_capture_monotonic_ms?: number;
  readonly input_capture_ntp_ms?: number;
  readonly sleep_mode?: SkydiveSleepMode;
  readonly stream_updates?: readonly StreamingCommandUpdate[];
}

export interface ComputerHoldData {
  readonly speech_seq?: number;
  readonly hold_epoch: number;
  readonly held: boolean;
}

export interface ComputerInspectRequestData {
  /** Switch the observed view only. This must never synthesize pointer input. */
  readonly peek_display_id?: number;
  /** When true, capture a single static frame of `peek_display_id` without tearing down the primary stream. */
  readonly peek_static?: boolean;
  readonly source_frame_gen?: number;
  readonly request_id: string;
  readonly tier: SkydiveTileBudgetTier;
  readonly read_labels?: boolean;
  /** Repeat the accessibility scan only while this frame is still current. */
  readonly ax_frame_seq?: number;
  readonly rect?: readonly [number, number, number, number];
  readonly roi_native_1x?: boolean;
  readonly capture_monotonic_ms?: number;
}

export interface AudioClearData {
  readonly reason: SkydiveAudioClearReason;
  readonly cleared_before_seq?: number;
}

export type GuardianOutcome =
  | "allowed"
  | "blocked"
  | "cancelled"
  | "unavailable";

export interface ComputerSafetyEventData {
  readonly check_id?: string;
  readonly cmd_id: string;
  readonly outcome?: SkydiveSafetyOutcome | GuardianOutcome;
  readonly explanation?: string;
  readonly risk?: number;
  readonly reason?: string;
}

export interface GuardianBinding {
  readonly frame_seq: number;
  readonly check_id: string;
  readonly command: ComputerCommandItem;
  readonly mode: SkydiveMode;
  readonly frame_gen: number;
  readonly input_capture_pid?: number;
  readonly target_bundle_id?: string;
}

export interface ConfirmRequestData extends GuardianBinding {
  readonly confirm_id: string;
  readonly cmd_id: string;
  readonly summary: string;
  readonly countdown_s: number;
  readonly session_id?: string;
  readonly turn_id?: string;
  readonly action_id?: string;
  readonly expires_at_ms?: number;
}

export interface SayData {
  readonly text: string;
  readonly speak: boolean;
}

export interface UserCaptionData {
  readonly text: string;
  readonly is_final: boolean;
  readonly source: "voice" | "text";
}

export interface InkDrawData {
  readonly shape: SkydiveInkShape;
  readonly points?: readonly (readonly [number, number])[];
  readonly angles?: readonly [number, number];
  readonly tool?: string;
  readonly gesture?: string;
  readonly rect: readonly [number, number, number, number];
  readonly end?: readonly [number, number];
  readonly color?: string;
  readonly text?: string;
  readonly ttl_ms: number;
  readonly clip?: readonly [number, number, number, number];
}

export interface InkClearData {
  readonly target?: string;
}

export interface UiVisibilityData {
  readonly visible: boolean;
  readonly open_composer?: boolean;
  readonly focus_composer?: boolean;
  readonly anchor?: SkydiveAnchor;
}

export interface SettingsResponseData {
  readonly mode?: SkydiveMode;
  readonly frame_rate?: number;
  readonly shows_cursor?: boolean;
  readonly single_display?: boolean;
  readonly request_id: string;
  readonly sections?: readonly SkydiveSettingsSection[];
  readonly error?: string;
  readonly voice_input_enabled?: boolean;
  readonly voice_stt_mode?: SkydiveVoiceSttMode;
  readonly quiet_periods?: SkydiveQuietPeriods;
  readonly pointer_speed_mode?: SkydivePointerSpeedMode;
  readonly enable_private_spi?: boolean;
  readonly send_system_audio?: boolean;
  readonly excluded_window_ids?: readonly number[];
}

export interface PermissionsCommandData {
  readonly permission?: SkydivePermissionName;
  readonly action?: SkydivePermissionAction;
}

export interface SessionStopData {
  readonly reason: SkydiveStopReason;
}

export interface TurnCancelData {
  readonly turn_id?: string;
  readonly reason: string;
  readonly interrupt_monotonic_ms?: number;
  readonly interrupt_ntp_ms?: number;
}

export type MicControlData =
  | {
      readonly action: SkydiveMicControlAction;
      readonly commit?: boolean;
      readonly reservation_id?: never;
    }
  | {
      readonly action: "reserve_for_host" | "release_from_host";
      readonly reservation_id: string;
      readonly commit?: never;
    };

export interface MicStateData {
  readonly reservation_id?: string;
  readonly reserved_for_host?: boolean;
  readonly state: SkydiveMicState;
  readonly reason?: string;
}

export type SkydiveAudioOutputRoute = "speaker" | "headphones";

export interface AudioPlaybackStateData {
  readonly speaking: boolean;
  readonly played_ms: number;
  readonly playback_gen: number;
  readonly route?: SkydiveAudioOutputRoute;
  readonly tail_ms?: number;
  readonly aec_full_duplex?: boolean;
}

export interface AudioPlaybackRouteStateData {
  readonly playing: boolean;
  readonly route?: SkydiveAudioOutputRoute;
  readonly tail_ms?: number;
  readonly playback_gen?: number;
  readonly aec_full_duplex?: boolean;
}

export interface AuthData {
  readonly token: string;
  readonly protocol_version: number;
  readonly protocol_minor?: number;
  readonly app_version: string;
  readonly pid: number;
  readonly capabilities?: readonly string[];
  readonly visual_primitives?: VisualPrimitiveCapabilityProfile;
}

export interface InputTextData {
  readonly text: string;
  readonly source?: "typed" | "voice";
  readonly mode?: SkydiveMode;
  readonly target_bundle_id?: string;
  readonly target_pid?: number;
  readonly submitted_monotonic_ms?: number;
}

export interface InputAudioData {
  readonly sample_rate: number;
  readonly commit: boolean;
  /** Held launcher gesture. Mid-sentence silence must not submit it. */
  readonly until_release?: boolean;
}

export interface VoiceSpeechOnsetData {
  readonly seq: number;
  /** An emergency pointer rollback is not an approved drop. Never replay it. */
  readonly release_status?: "effect_unknown" | "release_failed";
  readonly monotonic_ms?: number;
}

/** Recognition snapshot for the current speech_onset. Never a task or tool grant. */
export interface VoicePartialTranscriptData {
  readonly seq: number;
  readonly partial_text: string;
  readonly monotonic_ms?: number;
}

export interface VoiceSpeculativePauseData {
  readonly onset_seq?: number;
  readonly seq: number;
  readonly pause_ms: number;
  readonly monotonic_ms?: number;
  readonly partial_text?: string;
}

export interface VoiceSpeechResumedData {
  readonly seq: number;
  readonly monotonic_ms?: number;
}

export interface OtherDisplayWindowInfo {
  readonly display_id: number;
  readonly app: string;
  readonly title?: string;
}

export interface DisplayInfo {
  readonly display_id: number;
  readonly rect?: readonly [number, number, number, number];
  readonly x?: number;
  readonly y?: number;
  readonly width?: number;
  readonly height?: number;
  readonly scale: number;
  readonly is_active?: boolean;
  readonly is_primary?: boolean;
}

export interface CursorPoint {
  readonly x: number;
  readonly y: number;
}

export interface VisualLabel {
  readonly text: string;
  readonly bounds: readonly [number, number, number, number];
  readonly ax_actionable?: boolean;
  /** Current-frame AX hit, never an index into the control table. */
  readonly ax_target?: VisualLabelTarget;
}

export type VisualLabelTarget = Pick<
  AxElementEntry,
  "role" | "name" | "bounds" | "actions" | "ax_identifier"
> &
  Required<
    Pick<
      AxElementEntry,
      "enabled" | "is_default" | "is_cancel" | "in_dialog" | "shortcut"
    >
  > & { readonly pid: number };

export interface MediaFrameMetaData {
  readonly exclusion_epoch?: number;
  readonly interruption_revision?: number;
  /** Native capture clock is past every outstanding human quiet period. */
  readonly resume_ready?: boolean;
  readonly can_read_labels?: boolean;
  readonly can_verify_choice?: boolean;
  /** A live frame superseded a pinned, initially unlabelled surface. */
  readonly replaced_surface_seq?: number;
  /** Only set together on standard frames compared with a pre-action luma grid. */
  readonly verification_cmd_id?: string;
  readonly screen_unchanged_after_action?: boolean;
  readonly visual_labels?: readonly VisualLabel[];
  readonly roi_rect?: readonly [number, number, number, number];
  readonly roi_native_1x?: boolean;
  readonly peek_static?: boolean;
  readonly primary_display_id?: number;
  readonly source_width?: number;
  readonly source_height?: number;
  /** Frame-pixel coordinates where the companion drew an in-memory post-action crosshair. */
  readonly last_pointer_marker?: readonly [number, number];
  /** Optional base64-encoded top-down 64x36 8-bit grayscale grid (2,304 raw bytes) for zero-decode diffing. */
  readonly luma_grid_64x36_b64?: string;
  readonly capture_pid?: number;
  readonly capture_bundle_id?: string;
  readonly request_id?: string;
  readonly seq: number;
  readonly frame_gen: number;
  readonly display_id: number;
  readonly width: number;
  readonly height: number;
  readonly scale: number;
  readonly active_display_rect: readonly [number, number, number, number];
  readonly displays: readonly DisplayInfo[];
  readonly other_display_windows?: readonly OtherDisplayWindowInfo[];
  readonly frontmost_bundle_id?: string;
  readonly frontmost_app?: string;
  readonly cursor: CursorPoint;
  readonly secure_input?: boolean;
  readonly capture_monotonic_ms?: number;
  readonly capture_ntp_ms?: number;
  readonly native_capture_fps?: number;
  readonly local_control_fps?: number;
  readonly tile_budget_tier?: SkydiveTileBudgetTier;
  readonly tile_count?: number;
  readonly vision_shm?: VisionShmDescriptor;
}

export interface VisionShmDescriptor {
  readonly name: string;
  readonly len: number;
  readonly width: number;
  readonly height: number;
  readonly fmt: "jpeg";
}

const MAX_VISION_SHM_FRAME_BYTES = 4 * 1024 * 1024;
const POSIX_SHM_NAME_RE = /^\/[a-zA-Z0-9_.-]{1,29}$/;
const WIN_SHM_NAME_RE = /^Local\\[a-zA-Z0-9_.-]{1,58}$/;

export function isValidVisionShmName(name: unknown): name is string {
  return (
    typeof name === "string" &&
    (POSIX_SHM_NAME_RE.test(name) || WIN_SHM_NAME_RE.test(name))
  );
}

export function isValidVisionShmDescriptor(
  value: unknown,
): value is VisionShmDescriptor {
  if (!value || typeof value !== "object") return false;
  const v = value as Record<string, unknown>;
  return (
    isValidVisionShmName(v.name) &&
    typeof v.len === "number" &&
    Number.isInteger(v.len) &&
    v.len > 0 &&
    v.len <= MAX_VISION_SHM_FRAME_BYTES &&
    typeof v.width === "number" &&
    Number.isInteger(v.width) &&
    v.width > 0 &&
    v.width <= 16384 &&
    typeof v.height === "number" &&
    Number.isInteger(v.height) &&
    v.height > 0 &&
    v.height <= 16384 &&
    v.fmt === "jpeg"
  );
}

export function isSecureTextRole(role: string | undefined): boolean {
  return /^(?:ax|ns)securetextfield$/i.test(role?.trim() ?? "");
}

export interface AxElementEntry {
  readonly n: number;
  readonly role: string;
  readonly name: string;
  readonly value?: string;
  readonly enabled?: boolean;
  readonly bounds: readonly [number, number, number, number];
  readonly actions: readonly string[];
  readonly ax_identifier?: string;
  /** Owning native top-level window ID (`CGWindowID` on macOS, root `HWND` on Windows). */
  readonly window_id?: number;
  /** Native-only proof for the current snapshot, never derived from model text. */
  readonly is_focused_editable?: boolean;
  /** Nearest emitted ancestor in this table, never a cross-frame reference. */
  readonly parent_n?: number;
  /** Snapshot-local toolbar radio group, before empty AX wrappers are removed. */
  readonly selection_group?: number;
  /** Native AXScrollBar position, normalized to [0,1] for this pane only. */
  readonly scroll_x?: number;
  readonly scroll_y?: number;
  readonly is_selectable_row?: boolean;
  readonly is_default?: boolean;
  readonly is_cancel?: boolean;
  readonly in_dialog?: boolean;
  readonly shortcut?: string;
}

export interface AxInvalidatedData {
  readonly frame_seq: number;
  readonly target_pid: number;
  readonly target_bundle_id: string;
  readonly ax_generation: number;
}

export interface AxVerifiedData {
  readonly frame_seq: number;
  readonly target_pid: number;
  readonly target_bundle_id: string;
  readonly table_id: string;
  readonly scan: NonNullable<AxElementsData["scan"]>;
}

export interface AxElementsData {
  /** Correlates a single negotiated explicit lookup; never an action capability. */
  readonly request_id?: string;
  /** Native monotonic scan interval. frame_seq remains the original capture anchor. */
  readonly scan?: {
    readonly id: number;
    readonly revision: number;
    readonly generation: number;
    readonly started_ms: number;
    readonly finished_ms: number;
  };
  /** Same-window document arrival for one previously bound AXLink. No URL. */
  readonly arrived_from?: { readonly table_id: string; readonly index: number };
  readonly table_id: string;
  readonly chain_id?: string;
  readonly is_keyframe?: boolean;
  readonly frame_seq: number;
  readonly target_bundle_id: string;
  readonly target_pid: number;
  readonly truncated: boolean;
  readonly selected_text?: string;
  readonly elements: readonly AxElementEntry[];
}

/** A fresh, identical native scan. This does not mint a new AX table. */
export interface AxUnchangedData {
  readonly table_id: string;
  readonly table_frame_seq: number;
  readonly frame_seq: number;
  readonly target_pid: number;
  readonly target_bundle_id: string;
}

export interface CommandPostState {
  readonly app_activated?: string;
  readonly focus_changed?: boolean;
  readonly value_changed?: boolean;
  readonly value_readback?: string;
  readonly window_opened?: boolean;
  readonly menu_invoked?: boolean;
  readonly settled_frame_seq?: number;
  readonly settle_ms?: number;
  readonly settle_reason?: "ax_and_frames" | "frames_stable" | "timeout";
}

export interface ComputerCommandResultsData {
  readonly cmd_id: string;
  readonly ok: boolean;
  readonly error?: string;
  readonly applied_at?: number;
  readonly observed?: Readonly<Record<string, string>>;
  readonly crop_jpeg_base64?: string;
  readonly status?: SkydiveCommandResultStatus;
  readonly code?: SkydiveCommandResultCode;
  readonly held_modifiers?: readonly string[];
  readonly aborted_at?: number;
  readonly post_state?: CommandPostState;
  readonly lease_epoch?: number;
  readonly received_monotonic_ms?: number;
  readonly started_monotonic_ms?: number;
  readonly completed_monotonic_ms?: number;
  readonly observed_monotonic_ms?: number;
  readonly local_vision_process_ms?: number;
  readonly visual_outcome?: VisualPrimitiveOutcome;
}

export interface ComputerInputNackData {
  readonly interruption_revision?: number;
  readonly reason: SkydiveNackReason;
  readonly raw_reason?: string;
  readonly held_released: readonly string[];
  readonly scope?: SkydiveInterruptScope;
  readonly cmd_id?: string;
  readonly correlation_id?: string;
  readonly lease_epoch?: number;
  readonly interrupt_monotonic_ms?: number;
  readonly interrupt_ntp_ms?: number;
}

export interface ConfirmResponseData {
  readonly code?: "stale_context";
  readonly check_id?: string;
  readonly cmd_id?: string;
  readonly source?: "tab" | "cancel";
  readonly confirm_id: string;
  readonly approved: boolean;
  readonly session_id?: string;
  readonly turn_id?: string;
  readonly action_id?: string;
}

export interface LauncherStateData {
  readonly visible: boolean;
  readonly working: boolean;
  readonly returning?: boolean;
  readonly state: SkydiveBuddyState;
  readonly settings_ready: boolean;
}

export interface UiActionData {
  readonly action: "open_settings" | "toggle_mode" | "stop";
  readonly payload?: Record<string, unknown>;
}

export type SkydiveCapturePowerTarget = "active" | "hibernate";

export type SkydiveCaptureLifecycleState = "active" | "draining" | "hibernated";

export interface CapturePowerData {
  readonly state: SkydiveCapturePowerTarget;
  readonly reason?: string;
  readonly drain_timeout_ms?: number;
  readonly request_id?: string;
  readonly allow_when_visible?: boolean;
}

export interface CaptureStateData {
  readonly state: SkydiveCaptureLifecycleState;
  /** Power lifecycle generation, independent of the frame fence. */
  readonly generation: number;
  /** Minimum valid frame generation after wake_refresh (newer companions). */
  readonly frame_gen?: number;
  readonly drained_commands: number;
  readonly drained_inspects: number;
  readonly reason?: string;
  readonly request_id?: string;
}

export interface SettingsRequestData {
  readonly request_id: string;
  readonly id?: string;
  readonly value?: string;
}

export type HostToCompanionMessage =
  | SkydiveEnvelope<"session.created", SessionCreatedData>
  | SkydiveEnvelope<"launcher.history", { prompts: readonly string[] }>
  | SkydiveEnvelope<"computer.label.updated", ComputerLabelUpdatedData>
  | SkydiveEnvelope<"computer.commands", ComputerCommandsData>
  | SkydiveEnvelope<"computer.hold", ComputerHoldData>
  | SkydiveEnvelope<"computer.inspect.request", ComputerInspectRequestData>
  | SkydiveEnvelope<"computer.safety.started", ComputerSafetyEventData>
  | SkydiveEnvelope<"computer.safety.finished", ComputerSafetyEventData>
  | SkydiveEnvelope<"confirm.request", ConfirmRequestData>
  | SkydiveEnvelope<"say", SayData>
  | SkydiveEnvelope<"user.caption", UserCaptionData>
  | SkydiveEnvelope<"audio.clear", AudioClearData>
  | SkydiveEnvelope<"ink.draw", InkDrawData>
  | SkydiveEnvelope<"ink.clear", InkClearData>
  | SkydiveEnvelope<"ui.visibility", UiVisibilityData>
  | SkydiveEnvelope<"settings.response", SettingsResponseData>
  | SkydiveEnvelope<"permissions.get", PermissionsCommandData>
  | SkydiveEnvelope<"permissions.prompt", PermissionsCommandData>
  | SkydiveEnvelope<"permissions.relaunch", PermissionsCommandData>
  | SkydiveEnvelope<"turn.cancel", TurnCancelData>
  | SkydiveEnvelope<"mic.control", MicControlData>
  | SkydiveEnvelope<"session.lease", SessionLeaseData>
  | SkydiveEnvelope<"ui.excluded_windows", UiExcludedWindowsData>
  | SkydiveEnvelope<"capture.power", CapturePowerData>
  | SkydiveEnvelope<"session.stop", SessionStopData>;

export type CompanionToHostMessage =
  | SkydiveEnvelope<"auth", AuthData>
  | SkydiveEnvelope<"input.text", InputTextData>
  | SkydiveEnvelope<"input.audio.start", InputAudioData>
  | SkydiveEnvelope<"input.audio.end", InputAudioData>
  | SkydiveEnvelope<"voice.speech_onset", VoiceSpeechOnsetData>
  | SkydiveEnvelope<"voice.partial_transcript", VoicePartialTranscriptData>
  | SkydiveEnvelope<"voice.speculative_pause", VoiceSpeculativePauseData>
  | SkydiveEnvelope<"voice.speech_resumed", VoiceSpeechResumedData>
  | SkydiveEnvelope<"audio.clear", AudioClearData>
  | SkydiveEnvelope<"audio.playback.state", AudioPlaybackStateData>
  | SkydiveEnvelope<"audio.playback_state", AudioPlaybackRouteStateData>
  | SkydiveEnvelope<"mic.state", MicStateData>
  | SkydiveEnvelope<"media.frame.meta", MediaFrameMetaData>
  | SkydiveEnvelope<"ax.elements", AxElementsData>
  | SkydiveEnvelope<"ax.verified", AxVerifiedData>
  | SkydiveEnvelope<"ax.invalidated", AxInvalidatedData>
  | SkydiveEnvelope<"ax.unchanged", AxUnchangedData>
  | SkydiveEnvelope<"computer.command.results", ComputerCommandResultsData>
  | SkydiveEnvelope<"computer.input.nack", ComputerInputNackData>
  | SkydiveEnvelope<"confirm.response", ConfirmResponseData>
  | SkydiveEnvelope<"launcher.state", LauncherStateData>
  | SkydiveEnvelope<"ui.action", UiActionData>
  | SkydiveEnvelope<"permissions.status", SkydivePermissionsStatus>
  | SkydiveEnvelope<"permissions.request", SkydivePermissionsStatus>
  | SkydiveEnvelope<"settings.get", SettingsRequestData>
  | SkydiveEnvelope<"settings.set", SettingsRequestData>
  | SkydiveEnvelope<"capture.state", CaptureStateData>
  | SkydiveEnvelope<"privacy.suppressed", PrivacySuppressedData>;

export interface PrivacySuppressedData {
  readonly active: boolean;
  readonly reason?: string;
}
