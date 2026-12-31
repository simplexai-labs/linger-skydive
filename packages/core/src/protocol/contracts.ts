import {
  BINARY_KIND_ROI_JPEG,
  PROTECTED_MAC_BUNDLE_IDS,
  SKYDIVE_PROTOCOL_VERSION,
  type VisualPrimitiveAnchorKind,
  type VisualPrimitiveCapabilityProfile,
  type VisualPrimitiveCondition,
  type VisualPrimitiveOperation,
} from "./types.js";

export const SKYDIVE_PROTOCOL_MINOR_VERSION = 1 as const;
export const SKYDIVE_PROTOCOL_VERSION_STRING =
  `${SKYDIVE_PROTOCOL_VERSION}.${SKYDIVE_PROTOCOL_MINOR_VERSION}` as const;

/**
 * Single authoritative companion packaging paths [D4-05].
 * No alternate `Contents/Helpers` location is permitted.
 */
export const SKYDIVE_HOST_BUNDLE_ID =
  "com.simplexai.linger.desktop.preview" as const;
export const SKYDIVE_COMPANION_APP_NAME = "LingerSkydive.app" as const;
export const SKYDIVE_COMPANION_BUNDLE_ID = "com.heylinger.skydive" as const;
export const SKYDIVE_COMPANION_EXECUTABLE = "linger-skydive" as const;
export const SKYDIVE_WINDOW_SHARE_APP_NAME = "LingerWindowShare.app" as const;
export const SKYDIVE_WINDOW_SHARE_BUNDLE_ID =
  "com.heylinger.window-share" as const;
export const SKYDIVE_PACKAGED_RESOURCES_SUBDIR = "skydive" as const;
export const SKYDIVE_RESOURCES_APP_REL_PATH =
  `${SKYDIVE_PACKAGED_RESOURCES_SUBDIR}/${SKYDIVE_COMPANION_APP_NAME}` as const;
export const SKYDIVE_RESOURCES_EXECUTABLE_REL_PATH =
  `${SKYDIVE_RESOURCES_APP_REL_PATH}/Contents/MacOS/${SKYDIVE_COMPANION_EXECUTABLE}` as const;
export const SKYDIVE_PACKAGED_APP_REL_PATH =
  `Contents/Resources/${SKYDIVE_RESOURCES_APP_REL_PATH}` as const;
export const SKYDIVE_PACKAGED_EXECUTABLE_REL_PATH =
  `Contents/Resources/${SKYDIVE_RESOURCES_EXECUTABLE_REL_PATH}` as const;

/**
 * Structured wire protocol error codes [D3-01].
 */
export const SKYDIVE_PROTOCOL_ERROR_CODES = [
  "INVALID_JSON",
  "INVALID_ENVELOPE",
  "INVALID_PAYLOAD",
  "UNKNOWN_MESSAGE_TYPE",
  "UNSUPPORTED_PROTOCOL_VERSION",
  "INVALID_BINARY_KIND",
  "INVALID_BINARY_TIMESTAMP",
  "INVALID_BINARY_SEQ",
  "TRUNCATED_BINARY_FRAME",
  "JPEG_TOO_LARGE",
] as const;

export type SkydiveProtocolErrorCode =
  (typeof SKYDIVE_PROTOCOL_ERROR_CODES)[number];

/**
 * Full versioned capability registry for Protocol v1.x [D3-01].
 * Note: Only capabilities already active in the current build are advertised in
 * `DEFAULT_HOST_CAPABILITIES` / `DEFAULT_COMPANION_CAPABILITIES`; deferred
 * capabilities are promoted into the defaults in the exact commit that wires them.
 */
export const SKYDIVE_CAPABILITIES = [
  "protocol.v1.1",
  "binary.roi_jpeg",
  "roi.native_1x",
  "settler.atomic_frame_seq",
  "nack.correlated",
  "auth.fd_token",
  "lease.actuator_epoch",
  "delegation.structured_v1",
  "events.host_bus_v1",
  "watchdog.kqueue_parent",
  "audio.playback_gen",
  "voice.dual_track",
  "voice.host_mic_reservation",
  "capture.exclusion_epoch",
  "capture.idle_hibernate",
  "capture.idle_visible_v1",
  "mic_control",
  "playback_state",
  "turn_cancel",
  "post_state",
  "ax_delta_stable_ids",
  "ax.unchanged_v1",
  "ax_revision_v1",
  "ax_on_demand_v1",
  "roi_frame",
  "menu",
  "set_value",
  "select",
  "scroll_to",
  "hold_epoch",
  "timed_key_hold",
  "speech_hold_v2",
  "speech_gate_ts_v1",
  "voice.partial_stop_v1",
  "audio.aec3_verified_v1",
  "safety_guardian_v1",
  "guardian_patch_v1",
  "click_pacing_v1",
  "launcher_history_v1",
  "visual_primitive_v1",
] as const;

export const DEFAULT_VISUAL_PRIMITIVE_PROFILE: VisualPrimitiveCapabilityProfile =
  Object.freeze({
    version: 1,
    operations: Object.freeze(["hold_until", "trigger_once"] as const),
    conditions: Object.freeze([
      "enter",
      "cross_x",
      "cross_y",
      "dist_lt",
      "gap_x_lt",
      "gap_y_lt",
    ] as const),
    anchor: Object.freeze(["point", "bbox"] as const),
    max_targets: 2,
  });

export type SkydiveCapability = (typeof SKYDIVE_CAPABILITIES)[number];

export const DEFAULT_HOST_CAPABILITIES: readonly SkydiveCapability[] = [
  "protocol.v1.1",
  "binary.roi_jpeg",
  "roi.native_1x",
  "settler.atomic_frame_seq",
  "nack.correlated",
  "auth.fd_token",
  "lease.actuator_epoch",
  "delegation.structured_v1",
  "events.host_bus_v1",
  "watchdog.kqueue_parent",
  "audio.playback_gen",
  "voice.dual_track",
  "voice.host_mic_reservation",
  "capture.exclusion_epoch",
  "capture.idle_hibernate",
  "capture.idle_visible_v1",
  "mic_control",
  "playback_state",
  "turn_cancel",
  "post_state",
  "ax_delta_stable_ids",
  "ax.unchanged_v1",
  "ax_revision_v1",
  "roi_frame",
  "menu",
  "set_value",
  "select",
  "scroll_to",
  "hold_epoch",
  "timed_key_hold",
  "speech_hold_v2",
  "speech_gate_ts_v1",
  "voice.partial_stop_v1",
  "audio.aec3_verified_v1",
  "safety_guardian_v1",
  "guardian_patch_v1",
  "click_pacing_v1",
  "launcher_history_v1",
];

export const DEFAULT_COMPANION_CAPABILITIES: readonly SkydiveCapability[] = [
  "protocol.v1.1",
  "binary.roi_jpeg",
  "roi.native_1x",
  "settler.atomic_frame_seq",
  "nack.correlated",
  "auth.fd_token",
  "lease.actuator_epoch",
  "watchdog.kqueue_parent",
  "audio.playback_gen",
  "voice.dual_track",
  "voice.host_mic_reservation",
  "capture.exclusion_epoch",
  "capture.idle_hibernate",
  "capture.idle_visible_v1",
  "mic_control",
  "playback_state",
  "turn_cancel",
  "post_state",
  "ax_delta_stable_ids",
  "ax.unchanged_v1",
  "ax_revision_v1",
  "roi_frame",
  "menu",
  "set_value",
  "select",
  "scroll_to",
  "hold_epoch",
  "timed_key_hold",
  "speech_hold_v2",
  "speech_gate_ts_v1",
  "voice.partial_stop_v1",
  "audio.aec3_verified_v1",
  "safety_guardian_v1",
  "guardian_patch_v1",
  "click_pacing_v1",
  "launcher_history_v1",
];

export interface NegotiatedSkydiveCapabilities {
  readonly negotiated: readonly string[];
  readonly protocolV11: boolean;
  readonly supportsRoiJpeg: boolean;
  readonly supportsNative1xRoi: boolean;
  readonly supportsAtomicSettler: boolean;
  readonly supportsCorrelatedNack: boolean;
  readonly supportsFdToken: boolean;
  readonly supportsActuatorLeaseEpoch: boolean;
  readonly supportsPlaybackGeneration: boolean;
  readonly supportsCaptureIdleHibernate: boolean;
  readonly supportsCaptureIdleVisible: boolean;
  readonly supportsVisualPrimitiveV1: boolean;
  readonly visualPrimitives?: VisualPrimitiveCapabilityProfile;
}

function intersectVisualPrimitiveProfiles(
  host: VisualPrimitiveCapabilityProfile,
  companion: VisualPrimitiveCapabilityProfile,
): VisualPrimitiveCapabilityProfile | undefined {
  if (host.version !== 1 || companion.version !== 1) return undefined;
  const companionOps = new Set<VisualPrimitiveOperation>(companion.operations);
  const operations = [...new Set(host.operations)].filter((op) =>
    companionOps.has(op),
  );
  const maxTargets = Math.min(host.max_targets, companion.max_targets);
  const companionConds = new Set<VisualPrimitiveCondition>(
    companion.conditions,
  );
  const conditions = [...new Set(host.conditions)].filter(
    (cond) =>
      companionConds.has(cond) &&
      (maxTargets >= 2 ||
        (cond !== "dist_lt" && cond !== "gap_x_lt" && cond !== "gap_y_lt")),
  );
  const companionAnchors = new Set<VisualPrimitiveAnchorKind>(companion.anchor);
  const anchor = [...new Set(host.anchor)].filter((kind) =>
    companionAnchors.has(kind),
  );
  if (
    operations.length === 0 ||
    conditions.length === 0 ||
    anchor.length === 0 ||
    !Number.isInteger(maxTargets) ||
    maxTargets < 1
  ) {
    return undefined;
  }
  return {
    version: 1,
    operations,
    conditions,
    anchor,
    max_targets: maxTargets,
  };
}

export function negotiateSkydiveCapabilities(
  hostCapabilities: readonly string[],
  companionCapabilities: readonly string[] | undefined,
  hostVisualPrimitives?: VisualPrimitiveCapabilityProfile,
  companionVisualPrimitives?: VisualPrimitiveCapabilityProfile,
): NegotiatedSkydiveCapabilities {
  const companionSet = new Set(companionCapabilities ?? []);
  let negotiated = [...new Set(hostCapabilities)]
    .filter((cap) => companionSet.has(cap))
    .sort((a, b) => a.localeCompare(b));
  const negSet = new Set(negotiated);

  let visualPrimitives: VisualPrimitiveCapabilityProfile | undefined;
  if (negSet.has("visual_primitive_v1")) {
    const resolvedHost = hostVisualPrimitives ?? DEFAULT_VISUAL_PRIMITIVE_PROFILE;
    const resolvedCompanion =
      companionVisualPrimitives ?? DEFAULT_VISUAL_PRIMITIVE_PROFILE;
    visualPrimitives = intersectVisualPrimitiveProfiles(
      resolvedHost,
      resolvedCompanion,
    );
    if (!visualPrimitives) {
      negSet.delete("visual_primitive_v1");
      negotiated = negotiated.filter((cap) => cap !== "visual_primitive_v1");
    }
  }

  return {
    negotiated,
    protocolV11: negSet.has("protocol.v1.1"),
    supportsRoiJpeg: negSet.has("binary.roi_jpeg") || negSet.has("roi_frame"),
    supportsNative1xRoi: negSet.has("roi.native_1x"),
    supportsAtomicSettler: negSet.has("settler.atomic_frame_seq"),
    supportsCorrelatedNack: negSet.has("nack.correlated"),
    supportsFdToken: negSet.has("auth.fd_token"),
    supportsActuatorLeaseEpoch: negSet.has("lease.actuator_epoch"),
    supportsPlaybackGeneration: negSet.has("audio.playback_gen"),
    supportsCaptureIdleHibernate: negSet.has("capture.idle_hibernate"),
    supportsCaptureIdleVisible: negSet.has("capture.idle_visible_v1"),
    supportsVisualPrimitiveV1:
      negSet.has("visual_primitive_v1") && visualPrimitives !== undefined,
    ...(visualPrimitives ? { visualPrimitives } : {}),
  };
}

/**
 * Frozen macOS TCC responsible-process ownership matrix [D1-06].
 */
export type SkydiveTccService =
  | "screen_recording"
  | "accessibility"
  | "microphone"
  | "apple_events";

export interface SkydiveTccOwnershipEntry {
  readonly service: SkydiveTccService;
  readonly responsibleParentBundleId: typeof SKYDIVE_HOST_BUNDLE_ID;
  readonly companionBundleId: typeof SKYDIVE_COMPANION_BUNDLE_ID;
  readonly spawnChain: "direct_child_process_spawn";
  readonly requiresMatchingTeamId: true;
  readonly outerInfoPlistUsageKeys: readonly string[];
  readonly companionInfoPlistUsageKeys: readonly string[];
  readonly requiredEntitlements: readonly string[];
}

export const SKYDIVE_TCC_OWNERSHIP_MATRIX: Readonly<
  Record<SkydiveTccService, SkydiveTccOwnershipEntry>
> = {
  screen_recording: {
    service: "screen_recording",
    responsibleParentBundleId: SKYDIVE_HOST_BUNDLE_ID,
    companionBundleId: SKYDIVE_COMPANION_BUNDLE_ID,
    spawnChain: "direct_child_process_spawn",
    requiresMatchingTeamId: true,
    outerInfoPlistUsageKeys: ["NSScreenCaptureUsageDescription"],
    companionInfoPlistUsageKeys: ["NSScreenCaptureUsageDescription"],
    requiredEntitlements: [],
  },
  accessibility: {
    service: "accessibility",
    responsibleParentBundleId: SKYDIVE_HOST_BUNDLE_ID,
    companionBundleId: SKYDIVE_COMPANION_BUNDLE_ID,
    spawnChain: "direct_child_process_spawn",
    requiresMatchingTeamId: true,
    outerInfoPlistUsageKeys: [],
    companionInfoPlistUsageKeys: [],
    requiredEntitlements: [],
  },
  microphone: {
    service: "microphone",
    responsibleParentBundleId: SKYDIVE_HOST_BUNDLE_ID,
    companionBundleId: SKYDIVE_COMPANION_BUNDLE_ID,
    spawnChain: "direct_child_process_spawn",
    requiresMatchingTeamId: true,
    outerInfoPlistUsageKeys: [
      "NSMicrophoneUsageDescription",
      "NSSpeechRecognitionUsageDescription",
    ],
    companionInfoPlistUsageKeys: [
      "NSMicrophoneUsageDescription",
      "NSSpeechRecognitionUsageDescription",
    ],
    requiredEntitlements: ["com.apple.security.device.audio-input"],
  },
  apple_events: {
    service: "apple_events",
    responsibleParentBundleId: SKYDIVE_HOST_BUNDLE_ID,
    companionBundleId: SKYDIVE_COMPANION_BUNDLE_ID,
    spawnChain: "direct_child_process_spawn",
    requiresMatchingTeamId: true,
    outerInfoPlistUsageKeys: ["NSAppleEventsUsageDescription"],
    companionInfoPlistUsageKeys: ["NSAppleEventsUsageDescription"],
    requiredEntitlements: ["com.apple.security.automation.apple-events"],
  },
};

export type InfoPlistInput =
  | Iterable<string>
  | Readonly<Record<string, unknown>>;

function extractNonEmptyPlistKeys(input: InfoPlistInput): ReadonlySet<string> {
  if (
    typeof input === "object" &&
    input !== null &&
    !(Symbol.iterator in input)
  ) {
    const keys = new Set<string>();
    for (const [k, v] of Object.entries(input)) {
      if (typeof v === "string" && v.trim().length > 0) {
        keys.add(k);
      }
    }
    return keys;
  }
  const keys = new Set<string>();
  for (const key of input) {
    if (typeof key === "string" && key.trim().length > 0) {
      keys.add(key);
    }
  }
  return keys;
}

export interface TccInfoPlistCoverageResult {
  readonly ok: boolean;
  readonly missingOuterKeys: readonly string[];
  readonly missingCompanionKeys: readonly string[];
}

export function validateTccInfoPlistCoverage(
  outerInfoPlist: InfoPlistInput,
  companionInfoPlist: InfoPlistInput,
): TccInfoPlistCoverageResult {
  const outerSet = extractNonEmptyPlistKeys(outerInfoPlist);
  const companionSet = extractNonEmptyPlistKeys(companionInfoPlist);
  const missingOuter = new Set<string>();
  const missingCompanion = new Set<string>();

  for (const entry of Object.values(SKYDIVE_TCC_OWNERSHIP_MATRIX)) {
    for (const key of entry.outerInfoPlistUsageKeys) {
      if (!outerSet.has(key)) missingOuter.add(key);
    }
    for (const key of entry.companionInfoPlistUsageKeys) {
      if (!companionSet.has(key)) missingCompanion.add(key);
    }
  }

  const missingOuterKeys = [...missingOuter].sort();
  const missingCompanionKeys = [...missingCompanion].sort();
  return {
    ok: missingOuterKeys.length === 0 && missingCompanionKeys.length === 0,
    missingOuterKeys,
    missingCompanionKeys,
  };
}

export interface TccOwnershipVerificationInput {
  readonly outerBundleId: string;
  readonly companionBundleId: string;
  readonly outerTeamId: string;
  readonly companionTeamId: string;
  readonly spawnChain: string;
  readonly outerInfoPlist: Readonly<Record<string, unknown>>;
  readonly companionInfoPlist: Readonly<Record<string, unknown>>;
  readonly companionEntitlements: Readonly<Record<string, unknown>>;
}

export interface TccOwnershipVerificationResult {
  readonly ok: boolean;
  readonly violations: readonly string[];
}

function extractEnabledEntitlements(
  input: Iterable<string> | Readonly<Record<string, unknown>>,
): ReadonlySet<string> {
  if (
    typeof input === "object" &&
    input !== null &&
    !(Symbol.iterator in input)
  ) {
    const out = new Set<string>();
    for (const [k, v] of Object.entries(input)) {
      if (v === true) out.add(k);
    }
    return out;
  }
  return new Set(input);
}

export function validateTccOwnershipContract(
  input: TccOwnershipVerificationInput,
): TccOwnershipVerificationResult {
  const violations: string[] = [];
  if (input.outerBundleId !== SKYDIVE_HOST_BUNDLE_ID) {
    violations.push(`outer_bundle_id_mismatch:${input.outerBundleId}`);
  }
  if (input.companionBundleId !== SKYDIVE_COMPANION_BUNDLE_ID) {
    violations.push(`companion_bundle_id_mismatch:${input.companionBundleId}`);
  }
  const outerTeam = input.outerTeamId.trim();
  const companionTeam = input.companionTeamId.trim();
  if (outerTeam.length === 0 || companionTeam.length === 0) {
    violations.push("missing_team_id");
  } else if (outerTeam !== companionTeam) {
    violations.push(`team_id_mismatch:${outerTeam}!=${companionTeam}`);
  }
  if (input.spawnChain !== "direct_child_process_spawn") {
    violations.push(`invalid_spawn_chain:${input.spawnChain}`);
  }

  const plistCoverage = validateTccInfoPlistCoverage(
    input.outerInfoPlist,
    input.companionInfoPlist,
  );
  for (const key of plistCoverage.missingOuterKeys) {
    violations.push(`missing_outer_plist_key:${key}`);
  }
  for (const key of plistCoverage.missingCompanionKeys) {
    violations.push(`missing_companion_plist_key:${key}`);
  }

  const entitlements = extractEnabledEntitlements(input.companionEntitlements);
  for (const entry of Object.values(SKYDIVE_TCC_OWNERSHIP_MATRIX)) {
    for (const reqEnt of entry.requiredEntitlements) {
      if (!entitlements.has(reqEnt)) {
        violations.push(`missing_companion_entitlement:${reqEnt}`);
      }
    }
  }

  return {
    ok: violations.length === 0,
    violations,
  };
}

/**
 * Cross-actuator physical HID arbitration contract (`DesktopActuatorLease`) [D2-02].
 */
export type ActuatorOwner = "skydive" | "embedded-cua" | "computer-daemon";

export type ActuatorLeaseReleaseReason =
  | "completed"
  | "preempted"
  | "ttl_expired"
  | "heartbeat_missed"
  | "parent_died"
  | "ipc_disconnected"
  | "user_takeover"
  | "escape_killswitch"
  | "shutdown";

export interface DesktopActuatorLease {
  readonly owner: ActuatorOwner;
  readonly leaseId: string;
  readonly epoch: number;
  readonly acquiredAtMs: number;
  readonly ttlMs: number;
  readonly lastHeartbeatAtMs: number;
  readonly expiresAtMs: number;
  readonly acquiredAtWallMs: number;
  readonly expiresAtWallMs: number;
}

export interface ReleasedActuatorLeaseEvent {
  readonly lease: DesktopActuatorLease;
  readonly reason: ActuatorLeaseReleaseReason;
  readonly releasedAtMs: number;
}

export type ActuatorLeaseAcquireResult =
  | {
      readonly ok: true;
      readonly lease: DesktopActuatorLease;
      readonly preempted?: DesktopActuatorLease;
    }
  | {
      readonly ok: false;
      readonly code: "LEASE_HELD_BY_OTHER" | "REENTRANT_ACQUIRE_FORBIDDEN";
      readonly holder?: DesktopActuatorLease;
    };

export type ActuatorEpochValidationResult =
  | {
      readonly ok: true;
      readonly lease: DesktopActuatorLease;
    }
  | {
      readonly ok: false;
      readonly code:
        | "NO_ACTIVE_LEASE"
        | "OWNER_MISMATCH"
        | "STALE_LEASE_EPOCH"
        | "LEASE_EXPIRED";
      readonly currentEpoch: number;
      readonly activeOwner?: ActuatorOwner;
    };

export const DEFAULT_ACTUATOR_LEASE_TTL_MS = 15_000;
export const MIN_ACTUATOR_LEASE_TTL_MS = 500;
export const MAX_ACTUATOR_LEASE_TTL_MS = 120_000;

function clampLeaseTtlMs(ttlMs: number | undefined): number {
  const raw =
    typeof ttlMs === "number" && Number.isFinite(ttlMs)
      ? Math.trunc(ttlMs)
      : DEFAULT_ACTUATOR_LEASE_TTL_MS;
  return Math.min(
    MAX_ACTUATOR_LEASE_TTL_MS,
    Math.max(MIN_ACTUATOR_LEASE_TTL_MS, raw),
  );
}

export interface DesktopActuatorLeaseManagerOptions {
  readonly defaultTtlMs?: number;
  /** Monotonic millisecond clock (defaults to `performance.now()`). */
  readonly now?: () => number;
  /** Wall-clock millisecond clock for serialized timestamps (defaults to `Date.now()`). */
  readonly wallClockNow?: () => number;
  readonly enableExpiryTimer?: boolean;
  readonly onLeaseReleased?: (event: ReleasedActuatorLeaseEvent) => void;
}

export class DesktopActuatorLeaseManager {
  readonly #defaultTtlMs: number;
  readonly #now: () => number;
  readonly #wallClockNow: () => number;
  readonly #enableExpiryTimer: boolean;
  readonly #listeners = new Set<(event: ReleasedActuatorLeaseEvent) => void>();

  #epochCounter = 0;
  #active: DesktopActuatorLease | undefined;
  #expiryTimer: ReturnType<typeof setTimeout> | undefined;
  #emittingRelease = false;
  // Losing an epoch stops new commands. It never proves that the previous
  // owner's physical inputs are up. Keep that barrier across forced expiry.
  #inputOwner?: DesktopActuatorLease;
  #inputReservations = 0;

  constructor(options: DesktopActuatorLeaseManagerOptions = {}) {
    this.#defaultTtlMs = clampLeaseTtlMs(options.defaultTtlMs);
    this.#now = options.now ?? (() => performance.now());
    this.#wallClockNow = options.wallClockNow ?? (() => Date.now());
    this.#enableExpiryTimer =
      options.enableExpiryTimer ?? options.now === undefined;
    if (options.onLeaseReleased) {
      this.#listeners.add(options.onLeaseReleased);
    }
  }

  get currentEpoch(): number {
    return this.#epochCounter;
  }

  dispose(): void {
    this.#clearExpiryTimer();
  }

  onRelease(listener: (event: ReleasedActuatorLeaseEvent) => void): () => void {
    this.#listeners.add(listener);
    return () => {
      this.#listeners.delete(listener);
    };
  }

  currentSnapshot(nowMs = this.#now()): DesktopActuatorLease | undefined {
    this.#expireIfNeeded(nowMs);
    return this.#active;
  }

  /** Reserve the device before dispatch and release only on a settled receipt. */
  reserveInput(lease: DesktopActuatorLease): (() => void) | undefined {
    const current = this.validateEpoch(lease.owner, lease.epoch);
    if (!current.ok || current.lease.leaseId !== lease.leaseId) return;
    this.#inputOwner = current.lease;
    this.#inputReservations++;
    let settled = false;
    return () => {
      if (settled) return;
      settled = true;
      if (--this.#inputReservations === 0) this.#inputOwner = undefined;
    };
  }

  acquire(options: {
    readonly owner: ActuatorOwner;
    readonly ttlMs?: number;
    readonly preempt?: boolean;
    readonly leaseId?: string;
    readonly nowMs?: number;
  }): ActuatorLeaseAcquireResult {
    if (this.#emittingRelease) {
      return {
        ok: false,
        code: "REENTRANT_ACQUIRE_FORBIDDEN",
        holder: this.#active,
      };
    }

    const nowMs = options.nowMs ?? this.#now();
    this.#expireIfNeeded(nowMs);

    const ttlMs = clampLeaseTtlMs(options.ttlMs ?? this.#defaultTtlMs);
    const existing = this.#active;
    if (
      this.#inputOwner &&
      (existing?.epoch !== this.#inputOwner.epoch ||
        options.owner !== this.#inputOwner.owner ||
        options.leaseId !== this.#inputOwner.leaseId)
    ) {
      return {
        ok: false,
        code: "LEASE_HELD_BY_OTHER",
        holder: this.#inputOwner,
      };
    }
    let preempted: DesktopActuatorLease | undefined;

    if (existing) {
      if (
        existing.owner === options.owner &&
        (options.leaseId === undefined || options.leaseId === existing.leaseId)
      ) {
        const wallNowMs = this.#wallClockNow();
        const refreshed: DesktopActuatorLease = {
          ...existing,
          ttlMs,
          lastHeartbeatAtMs: nowMs,
          expiresAtMs: nowMs + ttlMs,
          expiresAtWallMs: wallNowMs + ttlMs,
        };
        this.#active = refreshed;
        this.#scheduleExpiryTimer(refreshed, nowMs);
        return { ok: true, lease: refreshed };
      }
      if (existing.owner !== options.owner && !options.preempt) {
        return {
          ok: false,
          code: "LEASE_HELD_BY_OTHER",
          holder: existing,
        };
      }
      preempted = existing;
      this.#clearExpiryTimer();
      this.#active = undefined;
    }

    this.#epochCounter += 1;
    const epoch = this.#epochCounter;
    const wallNowMs = this.#wallClockNow();
    const lease: DesktopActuatorLease = {
      owner: options.owner,
      leaseId: options.leaseId ?? `lease-${options.owner}-${epoch}`,
      epoch,
      acquiredAtMs: nowMs,
      ttlMs,
      lastHeartbeatAtMs: nowMs,
      expiresAtMs: nowMs + ttlMs,
      acquiredAtWallMs: wallNowMs,
      expiresAtWallMs: wallNowMs + ttlMs,
    };

    // Commit new lease state BEFORE invoking preemption release callbacks so
    // listeners always observe the authoritative committed state [P1-3].
    this.#active = lease;
    this.#scheduleExpiryTimer(lease, nowMs);

    if (preempted) {
      const reason: ActuatorLeaseReleaseReason =
        preempted.owner === options.owner ? "completed" : "preempted";
      this.#notifyReleased(preempted, reason, nowMs);
    }

    return {
      ok: true,
      lease,
      ...(preempted && preempted.owner !== options.owner ? { preempted } : {}),
    };
  }

  heartbeat(
    leaseId: string,
    epoch: number,
    nowMs = this.#now(),
  ): ActuatorEpochValidationResult {
    if (this.#expireIfNeeded(nowMs)) {
      return {
        ok: false,
        code: "LEASE_EXPIRED",
        currentEpoch: this.#epochCounter,
      };
    }
    const active = this.#active;
    if (!active) {
      return {
        ok: false,
        code: "NO_ACTIVE_LEASE",
        currentEpoch: this.#epochCounter,
      };
    }
    if (active.epoch !== epoch || active.leaseId !== leaseId) {
      return {
        ok: false,
        code: "STALE_LEASE_EPOCH",
        currentEpoch: this.#epochCounter,
        activeOwner: active.owner,
      };
    }
    const wallNowMs = this.#wallClockNow();
    const updated: DesktopActuatorLease = {
      ...active,
      lastHeartbeatAtMs: nowMs,
      expiresAtMs: nowMs + active.ttlMs,
      expiresAtWallMs: wallNowMs + active.ttlMs,
    };
    this.#active = updated;
    this.#scheduleExpiryTimer(updated, nowMs);
    return { ok: true, lease: updated };
  }

  validateEpoch(
    owner: ActuatorOwner,
    epoch: number,
    nowMs = this.#now(),
  ): ActuatorEpochValidationResult {
    if (this.#expireIfNeeded(nowMs)) {
      return {
        ok: false,
        code: "LEASE_EXPIRED",
        currentEpoch: this.#epochCounter,
      };
    }
    const active = this.#active;
    if (!active) {
      return {
        ok: false,
        code: "NO_ACTIVE_LEASE",
        currentEpoch: this.#epochCounter,
      };
    }
    if (active.owner !== owner) {
      return {
        ok: false,
        code: "OWNER_MISMATCH",
        currentEpoch: this.#epochCounter,
        activeOwner: active.owner,
      };
    }
    if (active.epoch !== epoch) {
      return {
        ok: false,
        code: "STALE_LEASE_EPOCH",
        currentEpoch: this.#epochCounter,
        activeOwner: active.owner,
      };
    }
    return { ok: true, lease: active };
  }

  release(
    leaseId: string,
    epoch: number,
    reason: ActuatorLeaseReleaseReason = "completed",
    nowMs = this.#now(),
  ): boolean {
    if (this.#emittingRelease) return false;
    this.#expireIfNeeded(nowMs);
    const active = this.#active;
    if (!active || active.leaseId !== leaseId || active.epoch !== epoch) {
      return false;
    }
    this.#releaseActive(reason, nowMs);
    return true;
  }

  forceReleaseOwner(
    owner: ActuatorOwner,
    reason: ActuatorLeaseReleaseReason,
    nowMs = this.#now(),
  ): boolean {
    if (this.#emittingRelease) return false;
    this.#expireIfNeeded(nowMs);
    const active = this.#active;
    if (!active || active.owner !== owner) {
      return false;
    }
    this.#releaseActive(reason, nowMs);
    return true;
  }

  #scheduleExpiryTimer(lease: DesktopActuatorLease, nowMs: number): void {
    this.#clearExpiryTimer();
    if (!this.#enableExpiryTimer) return;
    const delayMs = Math.max(1, Math.ceil(lease.expiresAtMs - nowMs));
    const expectedEpoch = lease.epoch;
    this.#expiryTimer = setTimeout(() => {
      const active = this.#active;
      if (active?.epoch !== expectedEpoch) return;
      const now = this.#now();
      // Timer ticks may precede the fractional monotonic deadline.
      // Re-arm for the remainder, even when the owner has gone idle.
      if (!this.#expireIfNeeded(now)) this.#scheduleExpiryTimer(active, now);
    }, delayMs);
    this.#expiryTimer.unref?.();
  }

  #clearExpiryTimer(): void {
    if (this.#expiryTimer !== undefined) {
      clearTimeout(this.#expiryTimer);
      this.#expiryTimer = undefined;
    }
  }

  #expireIfNeeded(nowMs: number): boolean {
    const active = this.#active;
    if (!active) return false;
    if (nowMs >= active.expiresAtMs) {
      this.#releaseActive("ttl_expired", nowMs);
      return true;
    }
    return false;
  }

  #releaseActive(reason: ActuatorLeaseReleaseReason, nowMs: number): void {
    const released = this.#active;
    if (!released) return;
    this.#clearExpiryTimer();
    this.#active = undefined;
    this.#notifyReleased(released, reason, nowMs);
  }

  #notifyReleased(
    released: DesktopActuatorLease,
    reason: ActuatorLeaseReleaseReason,
    nowMs: number,
  ): void {
    const event: ReleasedActuatorLeaseEvent = {
      lease: released,
      reason,
      releasedAtMs: nowMs,
    };
    const snapshot = [...this.#listeners];
    this.#emittingRelease = true;
    try {
      for (const listener of snapshot) {
        try {
          listener(event);
        } catch {
          // Release hooks are best-effort and must never wedge lease state.
        }
      }
    } finally {
      this.#emittingRelease = false;
    }
  }
}

/**
 * Cross-language golden fixtures for TypeScript <-> Swift round-trip tests [D3-01].
 */
export const SKYDIVE_PROTOCOL_GOLDEN_FIXTURES = {
  v10LegacySessionCreatedJson: JSON.stringify({
    type: "session.created",
    id: "srv-fixture-1",
    seq: 1,
    ts: 1766200000000,
    data: {
      session_id: "sess-v10",
      mode: "drive",
      capabilities: ["vision", "post_state"],
      protected_bundle_ids: PROTECTED_MAC_BUNDLE_IDS,
      protocol_version: 1,
    },
  }),
  v11ExtendedCommandResultsWithUnknownFieldsJson: JSON.stringify({
    type: "computer.command.results",
    id: "cmp-fixture-2",
    seq: 7,
    ts: 1766200000250,
    v: "1.1",
    correlation_id: "cmd-42",
    future_envelope_hint: "ignored-by-v1-and-v1.1",
    data: {
      cmd_id: "cmd-42",
      ok: true,
      status: "succeeded",
      code: "ok",
      lease_epoch: 3,
      post_state: {
        focus_changed: true,
        settled_frame_seq: 19,
        settle_ms: 48.5,
        settle_reason: "ax_and_frames",
        future_post_state_metric: 99,
      },
      future_payload_field: { nested: true },
    },
  }),
  v11CorrelatedNackWithFutureReasonJson: JSON.stringify({
    type: "computer.input.nack",
    id: "cmp-fixture-3",
    seq: 8,
    ts: 1766200000300,
    v: "1.1",
    correlation_id: "cmd-43",
    data: {
      reason: "future_v12_guard_reason",
      held_released: ["command", "shift"],
      scope: "all",
      cmd_id: "cmd-43",
      lease_epoch: 3,
      interrupt_monotonic_ms: 12345.5,
    },
  }),
  roiJpegBinaryFrameSpec: {
    kind: BINARY_KIND_ROI_JPEG,
    ts: 1766200000.5,
    seq: 0x00010203,
    payloadBytes: [0xff, 0xd8, 0xff, 0xd9] as const,
  },
} as const;
