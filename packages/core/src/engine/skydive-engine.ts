import { SessionMemory, type SessionTask } from "../storage/session-memory.js";
import type { AccountStorageOptions } from "../storage/account-database.js";
import { runMemoryCommand } from "../storage/commands.js";
import { randomUUID } from "node:crypto";
import { EventEmitter } from "node:events";
import {
  DisplayFrameFence,
  FrameRing,
  MultiDisplayComposition,
  resolveEffectiveCoordinateSpace,
  type CompleteFrame,
} from "../display/composition.js";
import type { CompactionPolicy } from "./context-compactor.js";
import { AXTreeDiffer } from "../display/ax-differ.js";
import type {
  RoiGroundingCacheMetrics,
  RoiGroundingCacheMode,
  RoiGroundingCacheOptions,
} from "../display/grounding-refine.js";
import {
  FakeModelAdapter,
  createModelAdapter,
  isPokeSurvivorTask,
  createTaggedSessionHistoryEntry,
  supportsCodexCommandStream,
  type DualSessionArbiterMode,
  type MidTurnSteerPolicy,
  type ModelAdapter,
  type ModelAdapterConfig,
  type SkydiveSessionHistoryEntry,
} from "../models/adapters.js";
import { closeAllCodexAppServers } from "../models/codex-app-server.js";
import { FailoverModelAdapter } from "../models/failover-adapter.js";
import type { ProviderProfileKey } from "../models/provider-matrix.js";
import type {
  ParsedCommand,
  ParsedCommandCategory,
  SkydiveVerb,
} from "../parser/line-parser.js";
import type { CapturedFrame } from "../perception/temporal-frame-pipeline.js";
import type { DesktopPrivacyContext } from "../storage/episodic-timeline.js";
import {
  BINARY_KIND_JPEG,
  BINARY_KIND_MIC_PCM16,
  BINARY_KIND_ROI_JPEG,
  BINARY_KIND_TTS_PCM16,
  DEFAULT_ACTUATOR_LEASE_TTL_MS,
  DEFAULT_HOST_CAPABILITIES,
  DesktopActuatorLeaseManager,
  PROTECTED_MAC_BUNDLE_IDS,
  SKYDIVE_PROTOCOL_MINOR_VERSION,
  SKYDIVE_PROTOCOL_VERSION,
  createNoopLogger,
  isProtectedBundleId,
  negotiateSkydiveCapabilities,
  type ActuatorLeaseReleaseReason,
  type AuthData,
  type AxElementsData,
  type CaptureStateData,
  type CompanionToHostMessage,
  type ComputerCommandsData,
  type DesktopActuatorLease,
  type MediaFrameMetaData,
  type NegotiatedSkydiveCapabilities,
  type SkydiveAnchor,
  type SkydiveAudioOutputRoute,
  type SkydiveBinaryFrame,
  type SkydiveBuddyState,
  type SkydiveCaptureLifecycleState,
  type SkydiveControlOption,
  type SkydiveLauncherState,
  type SkydiveLogger,
  type SkydiveMicControlAction,
  type SkydiveMicState,
  type SkydiveMode,
  type SkydivePermissionAction,
  type SkydivePermissionName,
  type SkydivePermissionsStatus,
  type SkydiveQuietPeriods,
  type SkydiveSettingsSection,
  type SkydiveStatus,
  type SkydiveStopReason,
  type SkydiveVoiceSttMode,
} from "../protocol/index.js";
import {
  DelegationAuthorizer,
  mintVerifiedUserDelegationRequest,
  type ConnectorActionCatalog,
  type DelegationExecutionResult,
  type DelegationOperation,
  type DelegationRequest,
  type DelegationTargetResource,
  type DelegationTier,
  type DelegationToolScope,
  type IssuedConfirmationToken,
  type RegisteredDelegationGrant,
  type RendererDelegationIntent,
  type SkydiveDelegationHandler,
} from "../safety/delegation.js";
import {
  type FastDecider,
  type SkydiveActionProvenance,
} from "../safety/fast-decider.js";
import { GuardianClassifier } from "../safety/safety-gate.js";
import { AppNotesStore } from "../settings/app-notes.js";
import {
  applySkydiveSettingUpdate,
  buildSkydiveSettingsSections,
  createSkydiveSettingsState,
  type SkydiveSettingsState,
} from "../settings/schema.js";
import type { SkydiveCompanionTransport } from "../transport/companion-transport.js";
import { SkydiveControlServer } from "../transport/uds-server.js";
import {
  VoiceIntentRouter,
  VoiceSessionController,
  extractEffectiveSpokenInstruction,
  isAmbientBackchannelOrNonCommand,
  isSpokenContinue,
  isSpokenStop,
  normalizeTranscriptForRouteCache,
  normalizeTranscriptForSpeculativeReuse,
  retractsSpokenAction,
  routeDecisionToScriptedLines,
  type SkydiveVoiceRuntimeConfig,
  type SpeculativeCancelReason,
  type SttAdapter,
  type TtsAdapter,
  type VoiceRouteDecision,
  type VoiceRouterModel,
  type VoiceSessionOwnerSnapshot,
  type VoiceSpeculativePauseMetrics,
  type VoiceTrackId,
  type XaiLiveEndpointConfig,
} from "../voice/index.js";
import {
  SkydiveHostEventBus,
  type SkydiveHostEvent,
  type SkydiveSnapshotConsentState,
} from "./host-event-bus.js";
import {
  InstantCommandMatcher,
  requestedAppLaunch,
  hasLaunchContinuation,
  asksOnlyForAnnotation,
  isStandaloneConversation,
  observationRequest,
  continuesPreviousTask,
} from "./instant-commands.js";
import { requestsFieldEntry, activationRequest } from "./single-activation.js";
import { prepareTier0Plan } from "./tier0-resolver.js";
import { calculationRequest } from "./calculation.js";
import {
  PlannerLoop,
  type ExecutedCommandRecord,
  type PlannerDispatchSink,
  type TurnRunResult,
} from "./planner-loop.js";
import type {
  DualGearActionExecutor,
  DualGearLedgerMessage,
  DualGearModelDriver,
  DualGearTaskResult,
  ReflexCommand,
} from "./dual-gear-coordinator.js";
import { FullDuplexSessionOrchestrator } from "./full-duplex-orchestrator.js";
import {
  createFullDuplexTuning,
  type FullDuplexRuntimeTuning,
} from "./full-duplex-tuning.js";
import type { TargetDesktopOS } from "./prompt-composer.js";
import type { ProactiveWatchEvaluationResult } from "../voice/proactive-watch.js";
import {
  verifyCandidateBinding,
  type AxCandidateSelectionResult,
  type AxCandidateSelectorConfig,
  type AxCandidateSelectorMetricsSnapshot,
  type AxCandidateSelectorMode,
} from "./ax-candidate-selector.js";

export type SpeculativeControlPreselectMode = "off" | "shadow" | "active";

export type SpeculativeInvalidationReason =
  | "speech_resumed"
  | "transcript_changed"
  | "negation_or_retract"
  | "spoken_stop"
  | "task_version_changed"
  | "window_or_ax_changed"
  | "user_takeover"
  | "superseded_or_cancelled";

export interface SpeculativeTaskVersionSnapshot {
  readonly sessionId: string;
  readonly mode: SkydiveMode;
  readonly taskId: number | undefined;
  readonly sideEffectEpoch: number;
  readonly turnGeneration: number;
  readonly interruptionRevision: number;
  readonly takeoverEpoch: number;
}

export interface SpeculativeVoiceMetricsSnapshot {
  readonly routePrefetchCount: number;
  readonly routeHitCount: number;
  readonly controlPreselectCount: number;
  readonly controlHitCount: number;
  readonly shadowControlWouldHitCount: number;
  readonly invalidatedCount: number;
  readonly invalidationReasons: Readonly<
    Record<SpeculativeInvalidationReason, number>
  >;
  readonly misReuseCount: number;
  readonly prematureExecutionCount: number;
  readonly voiceSession: VoiceSpeculativePauseMetrics;
}

function createEmptyInvalidationReasons(): Record<
  SpeculativeInvalidationReason,
  number
> {
  return {
    speech_resumed: 0,
    transcript_changed: 0,
    negation_or_retract: 0,
    spoken_stop: 0,
    task_version_changed: 0,
    window_or_ax_changed: 0,
    user_takeover: 0,
    superseded_or_cancelled: 0,
  };
}

function sameSpeculativeTaskVersion(
  a: SpeculativeTaskVersionSnapshot,
  b: SpeculativeTaskVersionSnapshot,
): boolean {
  return (
    a.sessionId === b.sessionId &&
    a.mode === b.mode &&
    a.taskId === b.taskId &&
    a.sideEffectEpoch === b.sideEffectEpoch &&
    a.turnGeneration === b.turnGeneration &&
    a.interruptionRevision === b.interruptionRevision &&
    a.takeoverEpoch === b.takeoverEpoch
  );
}

const DEFAULT_SPEAKER_ECHO_TAIL_MS = 450;
const PCM16_24K_BYTES_PER_MS = 48;

export interface SkydiveEngineOptions extends AccountStorageOptions {
  readonly enabled?: boolean;
  readonly transport?: SkydiveCompanionTransport;
  readonly socketPath?: string;
  readonly baseDir?: string;
  readonly authToken?: string;
  readonly authTimeoutMs?: number;
  readonly idleCaptureHibernateMs?: number;
  readonly captureDrainTimeoutMs?: number;
  readonly logger?: SkydiveLogger;
  /** Used on first launch and reset. Saved account preferences take precedence. */
  readonly settingsDefaults?: Partial<SkydiveSettingsState>;
  /** Explicit host overrides always take precedence, including after a restart. */
  readonly settings?: Partial<SkydiveSettingsState>;
  readonly modelAdapter?: ModelAdapter;
  readonly modelConfigResolver?: (
    settings: SkydiveSettingsState,
  ) => ModelAdapterConfig;
  /** @deprecated Kept for source compatibility. Authorization always runs locally. */
  readonly fastDecider?: FastDecider;
  /** @deprecated The engine never calls a model to authorize an action. */
  readonly enableModelFastDecider?: boolean;
  /** Preview typing progress. Input always waits for the complete, checked command. */
  readonly enableLiveTyping?: boolean;
  readonly sttAdapter?: SttAdapter;
  readonly ttsAdapter?: TtsAdapter;
  readonly xaiConfig?: XaiLiveEndpointConfig;
  readonly voiceRouterModel?: VoiceRouterModel;
  readonly voiceRouterTimeoutMs?: number;
  readonly speechHoldTimeoutMs?: number;
  readonly voiceConfigResolver?: (
    settings: SkydiveSettingsState,
  ) => SkydiveVoiceRuntimeConfig | Promise<SkydiveVoiceRuntimeConfig>;
  readonly isPlannerEndpointRemote?: (
    settings: SkydiveSettingsState,
  ) => boolean;
  readonly getReusedVoiceKeyProvider?: () =>
    | "xai"
    | "openai"
    | "gemini"
    | undefined;
  readonly getReusedByokSummary?: (
    settings: SkydiveSettingsState,
  ) => string | undefined;
  readonly getProviderChoices?: (
    settings: SkydiveSettingsState,
  ) => readonly SkydiveControlOption[] | undefined;
  readonly getModelChoices?: (
    settings: SkydiveSettingsState,
  ) => readonly SkydiveControlOption[] | undefined;
  readonly appNotesStore?: AppNotesStore;
  readonly awaitCommandResults?: boolean;
  readonly commandResultTimeoutMs?: number;
  readonly turnTimeoutMs?: number;
  readonly maxTurns?: number;
  readonly settleTimeoutMs?: number;
  readonly enableTwoStageRoiRefinement?: boolean;
  readonly cropRoi?: (
    roiRect: readonly [number, number, number, number],
    frame: CompleteFrame,
  ) => Promise<Uint8Array | undefined> | Uint8Array | undefined;
  readonly actuatorLeaseManager?: DesktopActuatorLeaseManager;
  readonly actuatorLeaseTtlMs?: number;
  readonly preemptActuatorLease?: boolean;
  readonly excludedWindowIds?: readonly number[];
  readonly delegationHandler?: SkydiveDelegationHandler;
  readonly grantedWorkspaceRoots?: () => readonly string[];
  readonly connectorActionCatalog?: () => ConnectorActionCatalog;
  readonly hostEventBus?: SkydiveHostEventBus;
  readonly hostEventExtraSecrets?: () => readonly string[];
  /**
   * Host-side hardware verification gate for speaker full-duplex AEC3 [D2-04].
   * Defaults to `true` (native `audio.aec3_verified_v1` + live `aec_full_duplex`
   * hardware verification still gates speaker echo protection). Set `false` to
   * force half-duplex speaker echo gating.
   */
  readonly allowHardwareVerifiedSpeakerFullDuplex?: boolean;
  readonly targetOs?: TargetDesktopOS;
  readonly episodicVaultPath?: string;
  readonly episodicVaultKey?: Uint8Array;
  readonly fallbackModelAdapters?: readonly ModelAdapter[];
  readonly dualGearDriver?: DualGearModelDriver;
  readonly enableDualGearInMainLoop?: boolean;
  readonly tuning?: Partial<FullDuplexRuntimeTuning>;
  readonly unrestrictedExecution?: boolean;
  /**
   * One-click rollback switch (defaults to `false`). When `true`, reverts all
   * default-enabled verified optimizations (01A, 08A, 03, 09, 04, 05) to their
   * baseline off/false behavior unless explicitly overridden per-flag.
   */
  readonly disableDefaultOptimizations?: boolean;
  readonly nowMs?: () => number;
  /** Opt-in connection warm-up toggle (Exp 01; defaults to false for HTTP prewarm / clean rollback). */
  readonly connectionWarmupEnabled?: boolean;
  /** Exp 04 flag (defaults to true; rollback via disableDefaultOptimizations or false): allow 4th+ click only on explicit >3 repeat requests with verified semantic value progression. */
  readonly allowVerifiedRequestedRepeat?: boolean;
  /** Exp 04 flag (defaults to true; rollback via disableDefaultOptimizations or false): carry UIProgress snapshot across consecutive turns of the same task/window/display. */
  readonly carryProgressAcrossTaskTurns?: boolean;
  /** Exp 05 flag (defaults to true; rollback via disableDefaultOptimizations or false): enforce strict 3-phase target-swap and 16x16 luma-patch verification. */
  readonly enforceTargetSwapPreDownGuard?: boolean;
  /** Port B rollback flag (defaults to true): enable extended annotation aliases & named colors in LineParser. */
  readonly allowExtendedAnnotationAliases?: boolean;
  /** Port C overlay rollback flag (defaults to true): emit human-readable action captions (`Opening ...`, `Clicking ...`) instead of raw DSL verbs. */
  readonly formatActionLabels?: boolean;
  /** Port C interruption rollback flag (defaults to true): enforce fence-first cancel ordering and post-interrupt fresh re-observation. */
  readonly enforceStrictInterruptionReleaseFence?: boolean;
  readonly requirePostInterruptFreshFrame?: boolean;
  /** Port D cross-display rollback flag (defaults to true): halt current step and replan on a fresh new-display frame instead of cancelling with `stale_display_frame`. */
  readonly replanOnMidTurnDisplaySwitch?: boolean;
  /** Exp 01A flag (defaults to "active"; rollback via disableDefaultOptimizations or "off"): Skyfall 51+none AX candidate selector mode. */
  readonly axCandidateSelectorMode?: AxCandidateSelectorMode;
  readonly axCandidateSelectorOptions?: AxCandidateSelectorConfig;
  /** Exp 08A flag (defaults to "active"; rollback via disableDefaultOptimizations or "off"): chain speculative voice pause into 3-way-verified 01A AX control pre-selection. */
  readonly speculativeControlPreselectMode?: SpeculativeControlPreselectMode;
  /** Exp 02 rollback flag (defaults to "baseline_12_to_6"): cross-turn history compaction policy. */
  readonly compactionPolicy?: CompactionPolicy;
  /** Exp 03 flag (defaults to true; rollback via disableDefaultOptimizations or false): gated idle persistent-motion region mask. */
  readonly enableIdlePersistentMotionFilter?: boolean;
  /** Exp 03 flag (defaults to true; rollback via disableDefaultOptimizations or false): optional 80 ms ActionSettler post-AX quiet window (baseline 120 ms). */
  readonly enable80msSettlerQuietWindow?: boolean;
  /** Exp 09 flag (defaults to "active"; rollback via disableDefaultOptimizations or "off"): byte-verified per-task ROI localization cache mode. */
  readonly roiGroundingCacheMode?: RoiGroundingCacheMode;
  readonly roiGroundingCacheOptions?: RoiGroundingCacheOptions;
  /** Exp 06 rollback flag (defaults to "off"): mid-turn target-swap steer policy. */
  readonly midTurnSteerPolicy?: MidTurnSteerPolicy;
  /** Exp 07 rollback flag (MUST default to "off"): dual-session proposal arbiter mode. */
  readonly dualSessionArbiterMode?: DualSessionArbiterMode;
  /** Exp 07 optional isolated secondary ModelAdapter instance for Lane B (holds zero device/sink handle). */
  readonly secondaryLaneModel?: ModelAdapter;
}

export interface SkydiveFullDuplexRuntimeSnapshot {
  readonly targetOs: TargetDesktopOS;
  readonly activeProviderProfile: ProviderProfileKey;
  readonly framesIngested: number;
  readonly framesDeduped: number;
  readonly motionSamplesRecorded: number;
  readonly onsetAnchorsLocked: number;
  readonly speculativePrefetches: number;
  readonly proactiveWatchChecks: number;
  readonly dualGearTurns: number;
  readonly failoverSwitches: number;
  readonly vaultEnabled: boolean;
  readonly vaultRecordCount: number;
  readonly prefixLedgerMessages: number;
}

export interface SkydiveProactiveWatchObservation {
  readonly frame?: CapturedFrame;
  readonly diffRatio?: number;
  readonly activeWatches?: readonly string[];
  readonly enableWatch?: boolean;
}

interface SettingReply {
  readonly ok: boolean;
  readonly sections: readonly SkydiveSettingsSection[];
  readonly error?: string;
}

/**
 * Verified default-on optimization profile for real-provider runs (01A, 08A,
 * 03 idle filter + 80ms quiet window, 09 ROI cache, 04 cross-turn loop-break,
 * 05 pre-click guard, and hardware-verified speaker full-duplex).
 */
export const SKYFALL_DEFAULT_OPTIMIZATION_FLAGS = {
  axCandidateSelectorMode: "active",
  speculativeControlPreselectMode: "active",
  enableIdlePersistentMotionFilter: true,
  enable80msSettlerQuietWindow: true,
  roiGroundingCacheMode: "active",
  allowVerifiedRequestedRepeat: true,
  carryProgressAcrossTaskTurns: true,
  enforceTargetSwapPreDownGuard: true,
  allowHardwareVerifiedSpeakerFullDuplex: true,
} as const;

/** One-click rollback profile reverting all verified optimizations to baseline. */
export const SKYFALL_BASELINE_ROLLBACK_FLAGS = {
  axCandidateSelectorMode: "off",
  speculativeControlPreselectMode: "off",
  enableIdlePersistentMotionFilter: false,
  enable80msSettlerQuietWindow: false,
  roiGroundingCacheMode: "off",
  allowVerifiedRequestedRepeat: false,
  carryProgressAcrossTaskTurns: false,
  enforceTargetSwapPreDownGuard: false,
} as const;

// Only this exact, target-free cleanup can bypass a lost actuator lease.
// Match ComputerCommandsPayload.isHeldInputCleanup in the native client.
function isReleaseAllCleanup(data: ComputerCommandsData): boolean {
  const [command] = data.cmds;
  return (
    (data.mode === "drive" || data.mode === "background") &&
    data.cmd_id.length > 0 &&
    data.check_id === undefined &&
    data.input_capture_pid === undefined &&
    data.input_capture_monotonic_ms === undefined &&
    data.input_capture_ntp_ms === undefined &&
    data.sleep_mode === undefined &&
    !data.stream_updates?.length &&
    data.cmds.length === 1 &&
    command?.verb === "release" &&
    command.line === "release all" &&
    command.args.length === 1 &&
    command.args[0] === "all" &&
    Object.keys(command).every(
      (key) => key === "line" || key === "verb" || key === "args",
    )
  );
}

export class SkydiveEngine extends EventEmitter {
  readonly #logger: SkydiveLogger;
  readonly #nowMs: () => number;
  readonly #connectionWarmupEnabled: boolean | undefined;
  readonly #server: SkydiveCompanionTransport;
  readonly #udsServer: SkydiveControlServer | undefined;
  readonly #idleCaptureHibernateMs: number;
  readonly #captureDrainTimeoutMs: number;
  #capturePowerState: SkydiveCaptureLifecycleState = "active";
  #captureFramesClosed = false;
  #capturePowerEpoch = 0;
  #companionCaptureState: CaptureStateData | undefined;
  #lastCompanionCaptureGeneration = -1;
  #windowShareCaptureActive = false;
  #idleHibernateTimer: ReturnType<typeof setTimeout> | undefined;
  readonly #captureStateWaiters = new Set<
    (state: CaptureStateData | undefined) => void
  >();
  readonly #composition = new MultiDisplayComposition();
  readonly #fence = new DisplayFrameFence(this.#composition);
  readonly #frameRing = new FrameRing(12);
  readonly #appNotes: AppNotesStore;
  readonly #storage?: AccountStorageOptions;
  #memory?: SessionMemory;
  // Native capture sends a privacy NACK instead of publishing a protected frame.
  // Keep it latched until the next verified, complete standard observation.
  #saveSafetySettingsOnResume = false;
  #privacyHold?: {
    reason: "secure_input" | "protected_app";
    afterMs?: number;
    afterSeq: number;
    candidate?: number;
    textOnlySafe?: true;
  };
  // One generation across typed requests, speculative routes and final speech.
  #latestInput = new AbortController();
  #pendingVoiceDecision?: AbortSignal;
  readonly #dispatchDeadlines = new Map<string, number>();
  readonly #receiptTimeoutMs: number;
  #hasPendingTakeover = false;
  readonly #settingsDefaults: SkydiveSettingsState;
  readonly #instantMatcher = new InstantCommandMatcher(
    () => this.#companionCapabilities,
  );
  readonly #voiceRouter: VoiceIntentRouter;
  readonly #speechHoldTimeoutMs: number;
  readonly #voice: VoiceSessionController;
  readonly #fullDuplex: FullDuplexSessionOrchestrator;
  readonly #tuning: FullDuplexRuntimeTuning;
  readonly #unrestrictedExecution: boolean;
  readonly #fullDuplexNowMs: () => number;
  readonly #vaultEnabled: boolean;
  readonly #fallbackModelAdapters: readonly ModelAdapter[];
  readonly #enableDualGearInMainLoop: boolean;
  #lastIngestedFullDuplexSeq = -1;
  readonly #fullDuplexCounters = {
    framesIngested: 0,
    framesDeduped: 0,
    motionSamplesRecorded: 0,
    onsetAnchorsLocked: 0,
    speculativePrefetches: 0,
    proactiveWatchChecks: 0,
    dualGearTurns: 0,
    failoverSwitches: 0,
  };
  #voiceRevision = 0;
  readonly #enableLiveTyping: boolean;
  readonly #safetyGate = new GuardianClassifier();
  readonly #allowHardwareVerifiedSpeakerFullDuplex: boolean;
  readonly #actuatorLeaseManager: DesktopActuatorLeaseManager;
  readonly #ownsLeaseManager: boolean;
  readonly #actuatorLeaseTtlMs: number;
  readonly #preemptActuatorLease: boolean;
  readonly #hostEvents: SkydiveHostEventBus;
  readonly #delegationAuthorizer = new DelegationAuthorizer();
  readonly #delegationHandler: SkydiveDelegationHandler | undefined;
  readonly #grantedWorkspaceRoots: (() => readonly string[]) | undefined;
  readonly #connectorActionCatalog: (() => ConnectorActionCatalog) | undefined;
  #offLeaseReleased: (() => void) | undefined;
  #activeDriveLease: DesktopActuatorLease | undefined;
  #leaseDrain?: Promise<boolean>;
  readonly #wireInputs = new Set<string>();
  #inputReservation?: {
    readonly sessionId: string;
    readonly epoch: number;
    readonly mode: "drive" | "background";
    readonly targetBundleId?: string;
    readonly release: () => void;
  };
  #driveLeaseSeq = 0;
  #leaseHeartbeatTimer: ReturnType<typeof setInterval> | undefined;
  #exclusionEpoch = 0;
  #excludedWindowIds: readonly number[] = [];
  #reconfigEpoch = 0;
  #reconfigInFlight = 0;
  #reconfigTail: Promise<void> = Promise.resolve();
  #voiceReconfigTail: Promise<void> = Promise.resolve();
  readonly #planner: PlannerLoop;
  readonly #modelConfigResolver:
    | ((settings: SkydiveSettingsState) => ModelAdapterConfig)
    | undefined;
  readonly #voiceConfigResolver:
    | ((
        settings: SkydiveSettingsState,
      ) => SkydiveVoiceRuntimeConfig | Promise<SkydiveVoiceRuntimeConfig>)
    | undefined;
  readonly #isPlannerEndpointRemote:
    | ((settings: SkydiveSettingsState) => boolean)
    | undefined;
  readonly #getReusedVoiceKeyProvider:
    | (() => "xai" | "openai" | "gemini" | undefined)
    | undefined;
  readonly #getReusedByokSummary:
    | ((settings: SkydiveSettingsState) => string | undefined)
    | undefined;
  readonly #getProviderChoices:
    | ((
        settings: SkydiveSettingsState,
      ) => readonly SkydiveControlOption[] | undefined)
    | undefined;
  readonly #getModelChoices:
    | ((
        settings: SkydiveSettingsState,
      ) => readonly SkydiveControlOption[] | undefined)
    | undefined;

  #settings: SkydiveSettingsState;
  #enabled: boolean;
  #changingBackend = false;
  #retiring = false;
  #sessionId = randomUUID();
  #sessionHistory: SkydiveSessionHistoryEntry[] = [];
  // A turn can keep working while the panel is hidden. Do not infer visibility
  // from the turn state or revive the panel when the last action completes.
  #launcher = { visible: false, working: false, returning: false };
  get #launcherState(): SkydiveLauncherState {
    if (this.#launcher.working) return "working";
    if (this.#launcher.visible) return "visible";
    return this.#launcher.returning ? "returning" : "closed";
  }
  #buddyState: SkydiveBuddyState = "idle";
  #settingsReady = true;
  #companionConnected = false;
  #companionCapabilities = new Set<string>();
  #negotiatedCapabilities: NegotiatedSkydiveCapabilities =
    negotiateSkydiveCapabilities(DEFAULT_HOST_CAPABILITIES, []);
  #companionMicState: SkydiveMicState = "off";
  #hostMic?: { readonly id: string; finish?: (ok: boolean) => void };
  readonly #nativeMicOwners = new Set<string>();
  #companionSpeaking = false;
  #companionPlayedMs = 0;
  #companionPlaybackGen = 0;
  #companionAecFullDuplex = false;
  #audioOutputRoute: SkydiveAudioOutputRoute = "speaker";
  #agentPlaybackTailUntilMs = 0;
  #estimatedPcmPlayoutEndMs = 0;
  #ttsSeq = 0;
  #ttsStreaming = false;
  #ttsGeneration = 0;
  #ttsAbort: AbortController | undefined;
  #ttsQueueTail: Promise<void> = Promise.resolve();
  #activeTurnAllowSpokenReply = false;
  #nativeSpeechSeq?: number;
  #latestNativeOnset = -1;
  #lastSpeechStoppedMonoMs?: number;
  // Local ASR supplies text without the native input.text target envelope.
  // Retain identity only, never a frame, a control handle or a prior approval.
  #localSpeechTarget?: {
    readonly seq: number;
    readonly targetPid: number;
    readonly targetBundleId: string;
    readonly frameGen: number;
    submittedMonotonicMs?: number;
    changed: boolean;
  };
  #speechHoldTimer: ReturnType<typeof setTimeout> | undefined;
  #nativeOnsetNoVadTimer: ReturnType<typeof setTimeout> | undefined;
  #speculativeRoute:
    | {
        readonly gen: number;
        readonly normalizedText: string;
        readonly taskVersion: SpeculativeTaskVersionSnapshot;
        readonly isCurrent: () => boolean;
        readonly detectMismatchReason: () => SpeculativeInvalidationReason;
        readonly abort: AbortController;
        readonly promise: Promise<VoiceRouteDecision>;
      }
    | undefined;
  #speculativeControlPreselectMode: SpeculativeControlPreselectMode;
  #enableIdlePersistentMotionFilter: boolean;
  #enable80msSettlerQuietWindow: boolean;
  #speculativeControl:
    | {
        readonly gen: number;
        readonly normalizedText: string;
        readonly rawSpeculativeText: string;
        readonly taskVersion: SpeculativeTaskVersionSnapshot;
        readonly frameMeta: MediaFrameMetaData;
        readonly axSnapshot: AxElementsData;
        readonly abort: AbortController;
        readonly promise: Promise<AxCandidateSelectionResult>;
      }
    | undefined;
  #specRoutePrefetchCount = 0;
  #specRouteHitCount = 0;
  #specControlPreselectCount = 0;
  #specControlHitCount = 0;
  #specShadowControlWouldHitCount = 0;
  #specInvalidatedCount = 0;
  #specInvalidationReasons = createEmptyInvalidationReasons();
  #specMisReuseCount = 0;
  #specPrematureExecutionCount = 0;
  #lastError: string | undefined;
  #screenSuspended = false;
  #permissions: SkydivePermissionsStatus = {
    screen_recording: "not_determined",
    accessibility: "denied",
    microphone: "not_determined",
    relaunch_required: false,
  };
  #statusListeners = new Set<(status: SkydiveStatus) => void>();
  #pendingPermissionsWaiter:
    | ((status: SkydivePermissionsStatus) => void)
    | undefined;

  constructor(options: SkydiveEngineOptions = {}) {
    super();
    this.#logger = options.logger ?? createNoopLogger();
    this.#nowMs = options.nowMs ?? (() => performance.now());
    const initialProvider =
      options.modelAdapter?.provider ??
      options.settings?.provider ??
      options.settingsDefaults?.provider ??
      "fake";
    const enableVerifiedDefaults =
      options.disableDefaultOptimizations !== true &&
      initialProvider !== "fake";
    this.#connectionWarmupEnabled = options.connectionWarmupEnabled;
    this.#speculativeControlPreselectMode =
      options.speculativeControlPreselectMode ??
      (enableVerifiedDefaults ? "active" : "off");
    this.#enableIdlePersistentMotionFilter =
      options.enableIdlePersistentMotionFilter ?? enableVerifiedDefaults;
    this.#enable80msSettlerQuietWindow =
      options.enable80msSettlerQuietWindow ?? enableVerifiedDefaults;
    this.#enabled = options.enabled ?? true;
    if (options.storagePath !== undefined || options.dbPath !== undefined) {
      this.#storage = {
        storagePath: options.storagePath,
        dbPath: options.dbPath,
      };
      this.#memory = new SessionMemory(this.#storage, (id) =>
        this.#planner.resetTaskContext(id),
      );
    }
    this.#settingsDefaults = createSkydiveSettingsState({
      ...options.settingsDefaults,
      ...options.settings,
    });
    this.#settings = createSkydiveSettingsState({
      ...options.settingsDefaults,
      ...this.#memory?.settings,
      ...options.settings,
    });
    this.#modelConfigResolver = options.modelConfigResolver;
    this.#voiceConfigResolver = options.voiceConfigResolver;
    this.#isPlannerEndpointRemote = options.isPlannerEndpointRemote;
    this.#getReusedVoiceKeyProvider = options.getReusedVoiceKeyProvider;
    this.#getReusedByokSummary = options.getReusedByokSummary;
    this.#getProviderChoices = options.getProviderChoices;
    this.#getModelChoices = options.getModelChoices;
    this.#appNotes =
      options.appNotesStore ??
      new AppNotesStore({
        readEntries: () => this.#memory?.readAppNotes() ?? [],
        saveEntries: (entries) => this.#memory?.saveAppNotes(entries),
      });
    this.#enableLiveTyping = options.enableLiveTyping ?? true;

    this.#receiptTimeoutMs = options.commandResultTimeoutMs ?? 10_000;
    this.#tuning = createFullDuplexTuning(options.tuning);
    this.#unrestrictedExecution = options.unrestrictedExecution ?? false;
    this.#allowHardwareVerifiedSpeakerFullDuplex =
      options.allowHardwareVerifiedSpeakerFullDuplex ?? enableVerifiedDefaults;
    this.#actuatorLeaseTtlMs =
      options.actuatorLeaseTtlMs ?? DEFAULT_ACTUATOR_LEASE_TTL_MS;
    this.#preemptActuatorLease = options.preemptActuatorLease ?? false;
    this.#ownsLeaseManager = options.actuatorLeaseManager === undefined;
    this.#actuatorLeaseManager =
      options.actuatorLeaseManager ??
      new DesktopActuatorLeaseManager({
        defaultTtlMs: this.#actuatorLeaseTtlMs,
      });
    this.#excludedWindowIds = this.#normalizeExcludedWindowIds(
      options.excludedWindowIds ?? [],
    );
    this.#delegationHandler = options.delegationHandler;
    this.#grantedWorkspaceRoots = options.grantedWorkspaceRoots;
    this.#connectorActionCatalog = options.connectorActionCatalog;
    this.#hostEvents =
      options.hostEventBus ??
      new SkydiveHostEventBus({
        extraSecrets: options.hostEventExtraSecrets,
      });

    this.#offLeaseReleased = this.#actuatorLeaseManager.onRelease((event) => {
      if (
        event.lease.owner === "skydive" &&
        this.#activeDriveLease?.leaseId === event.lease.leaseId &&
        this.#activeDriveLease.epoch === event.lease.epoch
      ) {
        this.#stopLeaseHeartbeat();
        this.#activeDriveLease = undefined;
        if (
          event.reason === "preempted" ||
          event.reason === "ttl_expired" ||
          event.reason === "heartbeat_missed"
        ) {
          this.#cancelTurnWithCompanion("lease_preempted");
          const currentHolder = this.#actuatorLeaseManager.currentSnapshot();
          if (currentHolder) {
            this.#sendLeaseSnapshotToCompanion(currentHolder);
          }
        }
      } else {
        const currentHolder = this.#actuatorLeaseManager.currentSnapshot();
        if (currentHolder) {
          this.#sendLeaseSnapshotToCompanion(currentHolder);
        }
      }
    });

    this.#idleCaptureHibernateMs =
      options.idleCaptureHibernateMs !== undefined &&
      Number.isFinite(options.idleCaptureHibernateMs) &&
      options.idleCaptureHibernateMs > 0
        ? Math.max(50, Math.floor(options.idleCaptureHibernateMs))
        : 0;
    this.#captureDrainTimeoutMs =
      options.captureDrainTimeoutMs !== undefined &&
      Number.isFinite(options.captureDrainTimeoutMs)
        ? Math.max(
            20,
            Math.min(15_000, Math.floor(options.captureDrainTimeoutMs)),
          )
        : 1_500;

    if (options.transport) {
      this.#server = options.transport;
      this.#udsServer =
        options.transport instanceof SkydiveControlServer
          ? options.transport
          : undefined;
    } else {
      const uds = new SkydiveControlServer({
        socketPath: options.socketPath,
        baseDir: options.baseDir,
        sessionId: this.#sessionId,
        authToken: options.authToken,
        authTimeoutMs: options.authTimeoutMs,
        logger: this.#logger,
      });
      this.#server = uds;
      this.#udsServer = uds;
    }

    this.#fallbackModelAdapters = options.fallbackModelAdapters
      ? [...options.fallbackModelAdapters]
      : [];
    this.#enableDualGearInMainLoop = options.enableDualGearInMainLoop === true;
    this.#vaultEnabled = options.episodicVaultPath !== undefined;
    this.#fullDuplexNowMs = options.nowMs
      ? () => Math.max(0, Math.round(options.nowMs!()))
      : () => Date.now();

    const rawInitialModel =
      options.modelAdapter ?? this.#buildModelFromSettings(this.#settings);
    const initialModel = this.#wrapWithFailover(rawInitialModel);

    const sink: PlannerDispatchSink = {
      sendLabelUpdated: (
        state,
        label,
        detail,
        axTableId,
        frameSeq,
        prepareLabels,
      ) => {
        this.#buddyState = state;
        this.#updateLauncherFromBuddy(state);
        this.#server.sendJson("computer.label.updated", {
          state,
          label,
          detail,
          ax_table_id: axTableId,
          frame_seq: frameSeq,
          prepare_labels: prepareLabels,
        });
        this.#emitStatus();
      },
      onResume: () => {
        this.#hasPendingTakeover = false;
        this.#memory?.noteResume();
      },
      sendSafetyStarted: (cmdId, checkId) => {
        this.#server.sendJson("computer.safety.started", {
          cmd_id: cmdId,
          check_id: checkId,
        });
      },
      sendSafetyFinished: (cmdId, verdict, checkId, outcome) => {
        this.#server.sendJson("computer.safety.finished", {
          cmd_id: cmdId,
          check_id: checkId,
          explanation: verdict.reason,
          outcome,
          risk: verdict.risk,
          reason: verdict.reason,
        });
        if (verdict.outcome === "block") {
          this.#hostEvents.publish({
            kind: "safety.blocked",
            summary: "Blocked unsafe command",
            metadata: {
              cmdId,
              risk: verdict.risk,
              rule: verdict.rule,
            },
          });
        }
      },
      sendTurnCancel: (reason) => {
        if (this.#server.isClientConnected)
          this.#server.sendJson("turn.cancel", { reason });
      },
      sendCommands: (data, mouseHeld = false, receiptDeadline) => {
        const cleanup = isReleaseAllCleanup(data);
        if (this.#retiring && !cleanup) return false;
        if ((data.mode === "drive" || data.mode === "background") && !cleanup) {
          const active = this.#activeDriveLease;
          const valid =
            active &&
            this.#actuatorLeaseManager.validateEpoch("skydive", active.epoch);
          if (!valid?.ok || valid.lease.leaseId !== active?.leaseId) {
            this.#planner.cancelActiveTurn(
              valid && !valid.ok && valid.code === "STALE_LEASE_EPOCH"
                ? "stale_lease_epoch"
                : "lease_preempted",
            );
            return false;
          }
          data = { ...data, lease_epoch: valid.lease.epoch };
        } else if (cleanup) {
          const epoch =
            this.#inputReservation?.epoch ?? this.#activeDriveLease?.epoch;
          if (epoch !== undefined) data = { ...data, lease_epoch: epoch };
        }
        const memory = this.#memory;
        const acting =
          data.mode !== "dry-run" &&
          (data.cmds.some(
            (cmd) =>
              (mouseHeld &&
                (cmd.verb === "move" ||
                  (cmd.verb === "release" && cmd.args?.[0] === "mouse"))) ||
              !["release", "wait", "confirm", "move", "inspect"].includes(
                cmd.verb,
              ),
          ) ||
            data.stream_updates?.some(
              (u) =>
                u.command_type === "type" && u.op === "delta" && !!u.append,
            ));
        if (
          (this.#privacyHold || this.#screenSuspended) &&
          (data.cmds.some((cmd) => cmd.verb !== "release") ||
            data.stream_updates?.some((update) => update.op !== "cancelled"))
        )
          return false;
        if (acting && this.#storage && !memory?.currentTaskId) return false;
        const send = (): boolean => {
          if (
            !cleanup &&
            (data.mode === "drive" || data.mode === "background") &&
            data.cmds.length &&
            receiptDeadline !== undefined
          ) {
            if (!this.#inputReservation) {
              const active = this.#activeDriveLease;
              const release =
                active && this.#actuatorLeaseManager.reserveInput(active);
              if (!active || !release) return false;
              this.#inputReservation = {
                sessionId: this.#sessionId,
                epoch: active.epoch,
                mode: data.mode,
                targetBundleId: data.target_bundle_id,
                release,
              };
            }
            this.#wireInputs.add(data.cmd_id);
          }
          if (
            !isReleaseAllCleanup(data) &&
            !this.#planner.isRunning &&
            (this.#speculativeRoute !== undefined ||
              this.#speculativeControl !== undefined)
          ) {
            this.#specPrematureExecutionCount += 1;
            return false;
          }
          const sent = this.#server.sendJson("computer.commands", data);
          if (!sent && this.#wireInputs.delete(data.cmd_id))
            this.#releaseIfQuiescent();
          return sent;
        };
        if (!memory || !acting) return send();
        // Never persist typed values, URLs, or a replayable authorization.
        const summary =
          data.cmds
            .map((cmd) =>
              ["click", "double", "drag", "scroll", "press"].includes(cmd.verb)
                ? cmd.line.slice(0, 180)
                : cmd.verb,
            )
            .join("; ") || "type";
        const pending = memory.beforeDispatch(data.cmd_id, summary);
        const sent = send();
        // Enqueueing bytes is not an execution receipt. A thrown send or
        // disconnection leaves the action unresolved for manual verification.
        if (pending && !sent) memory.resolveAction(pending, "not_executed");
        if (pending && sent)
          this.#dispatchDeadlines.set(
            data.cmd_id,
            receiptDeadline ?? performance.now() + this.#receiptTimeoutMs,
          );
        return sent;
      },
      recordNote: (text) => {
        if (!this.#privacyHold) this.#memory?.note(text);
      },
      runMemoryCommand: (verb, args) => {
        if (!this.#memory?.currentTaskId || this.#privacyHold)
          throw new Error("MEMORY_NOT_AVAILABLE");
        return runMemoryCommand(this.#memory, verb, args);
      },
      sendHold: (data) => {
        if (!this.#companionCapabilities.has("hold_epoch")) return false;
        return this.#server.sendJson("computer.hold", data);
      },
      sendInspectRequest: (data) => {
        if (this.#privacyHold || this.#screenSuspended) return false;
        this.wakeCapture("inspect_request");
        return this.#server.sendJson("computer.inspect.request", data);
      },
      sendConfirmRequest: (confirmId, cmdId, summary, countdownS, binding) => {
        if (this.#privacyHold || this.#screenSuspended)
          throw new Error("guardian_unavailable");
        // Inject confirmation state silently as a system note (no mid-turn
        // `response.create` to avoid speaker echo-gate stop blackouts, P1.3).
        this.#voice.noteContext(
          `On-screen confirmation requested (${confirmId}): ${summary}`,
        );
        const { sessionId, turnId, actionId, expiresAtMs, ...guardian } =
          binding;
        this.#server.sendJson("confirm.request", {
          ...guardian,
          confirm_id: confirmId,
          cmd_id: cmdId,
          summary,
          countdown_s: countdownS,
          session_id: sessionId,
          turn_id: turnId,
          action_id: actionId,
          expires_at_ms: expiresAtMs,
        });
      },
      sendSay: (text, speak) => {
        if (this.#privacyHold && !this.#privacyHold.textOnlySafe) return;
        if (!this.#privacyHold) this.#memory?.noteReply(text);
        this.#dispatchSay(text, this.#privacyHold ? false : speak);
      },
      sendInkDraw: (data) => {
        if (
          this.#privacyHold &&
          !(this.#privacyHold.textOnlySafe && data.shape === "answer")
        )
          return;
        if (!this.#privacyHold && data.shape === "answer" && data.text)
          this.#memory?.noteReply(data.text);
        this.#server.sendJson("ink.draw", data);
      },
      sendInkClear: () => {
        this.#server.sendJson("ink.clear", {});
      },
    };

    this.#planner = new PlannerLoop({
      model: initialModel,
      safetyGate: this.#safetyGate,
      composition: this.#composition,
      fence: this.#fence,
      frameRing: this.#frameRing,
      sink,
      logger: this.#logger,
      appNotes: this.#appNotes,
      awaitCommandResults:
        options.awaitCommandResults ?? !!options.actuatorLeaseManager,
      commandResultTimeoutMs: this.#receiptTimeoutMs,
      turnTimeoutMs: options.turnTimeoutMs,
      maxTurns: options.maxTurns,
      settleTimeoutMs: options.settleTimeoutMs,
      getCompanionCapabilities: () => this.#companionCapabilities,
      getSessionId: () => this.#sessionId,
      enableTwoStageRoiRefinement: options.enableTwoStageRoiRefinement,
      cropRoi: options.cropRoi,
      onSecurityBlocked: (ev) => {
        this.#hostEvents.publish({
          kind: "safety.blocked",
          summary: `Blocked untrusted planner delegation attempt (${ev.code})`,
          metadata: {
            code: ev.code,
            turnId: ev.turnId,
            blocked: true,
          },
        });
      },
      unrestrictedExecution: this.#unrestrictedExecution,
      ...(options.tuning
        ? {
            defaultMaxOutputTokens: this.#tuning.actionMaxTokens,
            defaultEnableThinking: this.#tuning.reflexEnableThinking,
            defaultReasoningEffort: this.#tuning.reflexReasoningEffort,
          }
        : {}),
      nowMs: this.#nowMs,
      disableDefaultOptimizations: !enableVerifiedDefaults,
      connectionWarmupEnabled: this.#connectionWarmupEnabled === true,
      allowVerifiedRequestedRepeat:
        options.allowVerifiedRequestedRepeat ?? enableVerifiedDefaults,
      carryProgressAcrossTaskTurns:
        options.carryProgressAcrossTaskTurns ?? enableVerifiedDefaults,
      enforceTargetSwapPreDownGuard:
        options.enforceTargetSwapPreDownGuard ?? enableVerifiedDefaults,
      allowExtendedAnnotationAliases:
        options.allowExtendedAnnotationAliases ?? true,
      formatActionLabels: options.formatActionLabels ?? true,
      enforceStrictInterruptionReleaseFence:
        options.enforceStrictInterruptionReleaseFence ?? true,
      requirePostInterruptFreshFrame:
        options.requirePostInterruptFreshFrame ?? false,
      replanOnMidTurnDisplaySwitch:
        options.replanOnMidTurnDisplaySwitch ?? true,
      axCandidateSelectorMode:
        options.axCandidateSelectorMode ??
        (enableVerifiedDefaults ? "active" : "off"),
      axCandidateSelectorOptions: options.axCandidateSelectorOptions,
      compactionPolicy: options.compactionPolicy ?? "baseline_12_to_6",
      getHasPendingMemoryActions: () =>
        this.#memory?.hasPendingActions() ?? false,
      roiGroundingCacheMode:
        options.roiGroundingCacheMode ??
        (enableVerifiedDefaults ? "active" : "off"),
      roiGroundingCacheOptions: options.roiGroundingCacheOptions,
      midTurnSteerPolicy: options.midTurnSteerPolicy ?? "off",
      dualSessionArbiterMode: options.dualSessionArbiterMode ?? "off",
      secondaryLaneModel: options.secondaryLaneModel,
    });

    this.#speechHoldTimeoutMs = Math.max(
      1_000,
      options.speechHoldTimeoutMs ?? 15_000,
    );
    this.#voiceRouter = new VoiceIntentRouter({
      model: options.voiceRouterModel,
      getFallbackAdapter: () => this.#planner.getModelAdapter(),
      timeoutMs: options.voiceRouterTimeoutMs,
      logger: this.#logger,
    });

    const dualGearDriver: DualGearModelDriver =
      options.dualGearDriver ?? this.#createDefaultDualGearDriver();
    const dualGearExecutor: DualGearActionExecutor =
      this.#createDualGearExecutor();
    this.#fullDuplex = new FullDuplexSessionOrchestrator({
      targetOs: options.targetOs,
      coordSpace:
        this.#settings.coordinateSpace === "norm1000" ? "normalized" : "pixel",
      provider: initialModel.provider,
      baseUrl: this.#settings.baseUrl || undefined,
      driver: dualGearDriver,
      executor: dualGearExecutor,
      tuning: this.#tuning,
      onsetOptions: {
        systemAudioPolicy: {
          enabled: this.#settings.sendSystemAudio,
          excludesCurrentProcessAudio: true,
        },
      },
      vaultOptions: options.episodicVaultPath
        ? {
            dbPath: options.episodicVaultPath,
            ...(options.episodicVaultKey
              ? { key: options.episodicVaultKey }
              : {}),
            now: this.#fullDuplexNowMs,
          }
        : { dbPath: ":memory:", now: this.#fullDuplexNowMs },
      onSpeculativeAction: (action, source) => {
        this.#logger.info("skydive.full_duplex.speculative_action", {
          verb: action.verb,
          target: action.target,
          source,
        });
      },
      nowMs: this.#fullDuplexNowMs,
    });

    const rawInitialVoiceCfg = this.#voiceConfigResolver
      ? this.#voiceConfigResolver(this.#settings)
      : undefined;
    const isPromiseVoiceCfg =
      rawInitialVoiceCfg !== undefined &&
      typeof (rawInitialVoiceCfg as Promise<SkydiveVoiceRuntimeConfig>).then ===
        "function";
    const initialVoiceCfg = isPromiseVoiceCfg
      ? undefined
      : (rawInitialVoiceCfg as SkydiveVoiceRuntimeConfig | undefined);
    if (initialVoiceCfg?.configError) {
      this.#lastError = initialVoiceCfg.configError;
    }

    this.#voice = new VoiceSessionController({
      sttAdapter: initialVoiceCfg?.sttAdapter ?? options.sttAdapter,
      ttsAdapter: initialVoiceCfg?.ttsAdapter ?? options.ttsAdapter,
      voiceMode:
        initialVoiceCfg?.voiceMode ??
        (this.#settings.voiceMode !== "off"
          ? this.#settings.voiceMode
          : options.sttAdapter
            ? "push-to-talk"
            : "off"),
      handsFree: initialVoiceCfg?.handsFree,
      speculativePrefetchEnabled: this.#settings.speculativeVoicePrefetch,
      xaiConfig: initialVoiceCfg?.xaiConfig ?? options.xaiConfig,
      realtimeConfig: initialVoiceCfg?.realtimeConfig,
      fallbackTrack: initialVoiceCfg?.fallbackTrack,
      logger: this.#logger,
      getUserMode: () => this.#settings.mode,
      getPlayedMs: () =>
        this.#companionCapabilities.has("playback_state")
          ? this.#companionPlayedMs
          : undefined,
      isAgentBusy: () =>
        this.#planner.isRunning ||
        this.#planner.isHeld ||
        this.#buddyState === "thinking" ||
        this.#buddyState === "working",
      isMicSuppressed: () =>
        Boolean(this.#privacyHold) || this.#micSuppressed(),
      isAgentSpeaking: () => this.#companionSpeaking || this.#ttsStreaming,
      isSpeakerEchoGated: () => this.#isSpeakerEchoGated(),
      onSendAudioClear: (reason, clearedBeforeSeq) => {
        // VoiceSession counts PCM packets. The native hold protocol counts
        // utterances. A second detector firing on the same syllable must
        // neither cancel its warm-up frame nor replace its release token.
        const v2 = this.#companionCapabilities.has("speech_hold_v2");
        if (v2 && reason === "user_barge_in" && this.#planner.isHeld) return;
        this.#clearPlaybackEchoState();
        this.#abortStreamingTts();
        this.#server.sendJson("audio.clear", {
          reason,
          cleared_before_seq: v2 ? undefined : clearedBeforeSeq,
        });
      },
      onSendTtsPcmChunk: (pcm24k) => {
        if (this.#privacyHold) return;
        this.#sendTtsBinaryChunk(pcm24k);
      },
      onTranscript: (text) => {
        if (this.#privacyHold) return;
        this.emit("voiceTranscript", text);
        const target = this.#localSpeechTarget;
        const changed =
          this.#settings.mode === "drive" &&
          this.#voice.voiceMode === "local-live" &&
          (!target ||
            target.changed ||
            target.frameGen !== this.#composition.frameGen ||
            target.targetPid !== this.#composition.capturePid ||
            target.targetBundleId !== this.#composition.frontmostBundleId ||
            this.#composition.secureInput);
        void this.#handleVoiceUtterance(
          text,
          target && {
            speechSeq: target.seq,
            targetPid: target.targetPid,
            targetBundleId: target.targetBundleId,
            submittedMonotonicMs: target.submittedMonotonicMs,
          },
          changed,
        );
      },
      onRealtimeTranscript: (text, isFinal) => {
        if (this.#privacyHold) return;
        const trimmed = text.trim();
        if (!trimmed) return;
        if (isFinal) {
          if (retractsSpokenAction(trimmed)) {
            // Revoke this response before its tool call can enter the queue.
            this.#cancelSpeculativeRoute("negation_or_retract");
            this.#voice.supersedeRecognition();
            this.#cancelUnsubmittedVoice();
            return;
          }
          if (this.#planner.isHeld && isSpokenContinue(trimmed)) {
            // A confirmed resume retires this response's tool grant. The old
            // observation can no longer authorize the next desktop command.
            this.#voice.supersedeRecognition("continue");
            this.#cancelSpeculativeRoute("superseded_or_cancelled");
            this.#releaseSpeechHold(true);
          }
          this.emit("voiceTranscript", trimmed);
        }
        // Never echo user speech text into the HUD or reply bubble; only show
        // a neutral listening state while waiting for the model's response.
        if (this.#server.isClientConnected && !this.#planner.isRunning) {
          this.#server.sendJson("computer.label.updated", {
            state: "listening",
            label: "Listening...",
          });
        }
      },
      onAssistantText: (text) => {
        if (this.#privacyHold) return;
        const trimmed = text.trim();
        if (!trimmed || !this.#server.isClientConnected) return;
        this.#server.sendJson("say", { text: trimmed, speak: false });
      },
      onConversation: (user, reply) => {
        if (this.#privacyHold || !this.#server.isClientConnected) return;
        this.#memory?.recordConversation(user, reply);
      },
      onSpeechOnset: (seq) => {
        if (this.#privacyHold) return;
        // Keep the host detector as an unnumbered fallback. Only
        // voice.speech_onset may acknowledge a native utterance.
        const v2 = this.#companionCapabilities.has("speech_hold_v2");
        if (!v2 || !this.#planner.isHeld)
          this.#handleVoiceSpeechOnset(v2 ? undefined : seq);
      },
      onNoSpeech: (reason) => {
        if (this.#privacyHold) return;
        this.#cancelSpeculativeRoute("superseded_or_cancelled");
        if (this.#planner.isHeld) {
          this.#logger.info("skydive.voice.no_speech_hold_released", {
            reason,
          });
          this.#releaseSpeechHold(false);
        }
      },
      onSpeculativeTranscript: (text, gen) => {
        if (this.#privacyHold) return;
        this.#startSpeculativeRoute(text, gen);
      },
      onSpeculativeCancelled: (_gen, reason) => {
        this.#cancelSpeculativeRoute(this.#mapVoiceCancelReason(reason));
      },
      onExecuteDelegatedTurn: async (req) => {
        if (req.signal?.aborted) {
          return {
            turnId: `cancelled-${req.callId}`,
            ok: false,
            cancelledReason: "voice_teardown",
            records: [],
            parseErrors: [],
            error: "voice_session_superseded",
          };
        }
        const onAbort = (): void => {
          this.#cancelTurnWithCompanion("voice_teardown");
        };
        req.signal?.addEventListener("abort", onAbort, { once: true });
        try {
          return await this.runTurn(req.instruction, { mode: req.mode });
        } finally {
          req.signal?.removeEventListener("abort", onAbort);
        }
      },
      onStopRequested: (reason, automatic) => {
        this.#stopSession(reason, !automatic);
      },
      onBargeIn: () => {
        if (this.#privacyHold || this.#micSuppressed() || this.#planner.isHeld)
          return;
        this.#handleVoiceSpeechOnset();
      },
      onVoiceError: (code) => {
        if (code === "local_voice_sidecar_unavailable") {
          this.controlCompanionMic("stop", false);
        }
        this.#logger.warn("skydive.voice.error", { code });
        this.#lastError = code;
        if (this.#server.isClientConnected) {
          this.#server.sendJson("computer.label.updated", {
            state: "error",
            label: this.#formatVoiceErrorLabel(code),
          });
        }
        this.#emitStatus();
      },
    });

    if (isPromiseVoiceCfg) {
      void (rawInitialVoiceCfg as Promise<SkydiveVoiceRuntimeConfig>).then(
        (cfg) =>
          this.#voiceRevision === 0 ? this.reconfigureVoice(cfg) : undefined,
        () => undefined,
      );
    }

    this.#wireServerEvents();
  }

  get transport(): SkydiveCompanionTransport {
    return this.#server;
  }

  get socketPath(): string {
    return this.#server.endpoint;
  }

  get authToken(): string {
    return this.#server.authToken;
  }

  get composition(): MultiDisplayComposition {
    return this.#composition;
  }

  get frameRing(): FrameRing {
    return this.#frameRing;
  }

  get server(): SkydiveControlServer {
    if (!this.#udsServer) {
      throw new Error(
        "SkydiveEngine is using a custom SkydiveCompanionTransport; access engine.transport instead of engine.server",
      );
    }
    return this.#udsServer;
  }

  get planner(): PlannerLoop {
    return this.#planner;
  }

  setAxCandidateSelectorMode(mode: AxCandidateSelectorMode): void {
    this.#planner.setAxCandidateSelectorMode(mode);
  }

  getAxCandidateSelectorMetrics(): AxCandidateSelectorMetricsSnapshot {
    return this.#planner.getAxCandidateSelectorMetrics();
  }

  get speculativeControlPreselectMode(): SpeculativeControlPreselectMode {
    return this.#speculativeControlPreselectMode;
  }

  get compactionPolicy(): CompactionPolicy {
    return this.#planner.compactionPolicy;
  }

  setCompactionPolicy(policy: CompactionPolicy): void {
    this.#planner.setCompactionPolicy(policy);
  }

  get enableIdlePersistentMotionFilter(): boolean {
    return this.#enableIdlePersistentMotionFilter;
  }

  setEnableIdlePersistentMotionFilter(enabled: boolean): void {
    this.#enableIdlePersistentMotionFilter = enabled;
  }

  get enable80msSettlerQuietWindow(): boolean {
    return this.#enable80msSettlerQuietWindow;
  }

  setEnable80msSettlerQuietWindow(enabled: boolean): void {
    this.#enable80msSettlerQuietWindow = enabled;
  }

  get roiGroundingCacheMode(): RoiGroundingCacheMode {
    return this.#planner.roiGroundingCacheMode;
  }

  setRoiGroundingCacheMode(mode: RoiGroundingCacheMode): void {
    this.#planner.setRoiGroundingCacheMode(mode);
  }

  /**
   * One-click runtime toggle for all verified default-on optimizations
   * (01A AX selector, 08A speculative preselect, 03 idle filter + 80ms quiet
   * window, 09 ROI cache, 04 cross-turn loop-break, 05 pre-click guard).
   */
  setDefaultOptimizationsEnabled(enabled: boolean): void {
    this.#planner.setAxCandidateSelectorMode(enabled ? "active" : "off");
    this.#speculativeControlPreselectMode = enabled ? "active" : "off";
    this.#enableIdlePersistentMotionFilter = enabled;
    this.#enable80msSettlerQuietWindow = enabled;
    this.#planner.setRoiGroundingCacheMode(enabled ? "active" : "off");
    this.#planner.setVerifiedGuardsEnabled(enabled);
  }

  getRoiGroundingCacheMetrics(): RoiGroundingCacheMetrics {
    return this.#planner.getRoiGroundingCacheMetrics();
  }

  setSpeculativeControlPreselectMode(
    mode: SpeculativeControlPreselectMode,
  ): void {
    this.#speculativeControlPreselectMode = mode;
    if (mode === "off") {
      this.#cancelSpeculativeControlOnly("superseded_or_cancelled");
    }
  }

  getSpeculativeVoiceMetrics(): SpeculativeVoiceMetricsSnapshot {
    return {
      routePrefetchCount: this.#specRoutePrefetchCount,
      routeHitCount: this.#specRouteHitCount,
      controlPreselectCount: this.#specControlPreselectCount,
      controlHitCount: this.#specControlHitCount,
      shadowControlWouldHitCount: this.#specShadowControlWouldHitCount,
      invalidatedCount: this.#specInvalidatedCount,
      invalidationReasons: { ...this.#specInvalidationReasons },
      misReuseCount: this.#specMisReuseCount,
      prematureExecutionCount: this.#specPrematureExecutionCount,
      voiceSession: this.#voice.getSpeculativePauseMetrics(),
    };
  }

  resetSpeculativeVoiceMetrics(): void {
    this.#specRoutePrefetchCount = 0;
    this.#specRouteHitCount = 0;
    this.#specControlPreselectCount = 0;
    this.#specControlHitCount = 0;
    this.#specShadowControlWouldHitCount = 0;
    this.#specInvalidatedCount = 0;
    this.#specInvalidationReasons = createEmptyInvalidationReasons();
    this.#specMisReuseCount = 0;
    this.#specPrematureExecutionCount = 0;
    this.#voice.resetSpeculativePauseMetrics();
  }

  get appNotes(): AppNotesStore {
    return this.#appNotes;
  }

  get memory(): SessionMemory | undefined {
    return this.#memory;
  }

  history(limit = 100, taskId?: number) {
    return this.#memory?.history(limit, taskId) ?? [];
  }

  listTasks() {
    return this.#memory?.listTasks() ?? [];
  }

  activateTask(id: number): SessionTask {
    if (!this.#memory) throw new Error("MEMORY_NOT_AVAILABLE");
    return this.#memory.activateTask(id);
  }

  clearSessionHistory(): void {
    this.#memory?.clearHistory();
    this.#sessionHistory = [];
    this.#syncLauncherHistory(true);
  }

  #syncLauncherHistory(clear = false): void {
    if (!this.#companionCapabilities.has("launcher_history_v1")) return;
    this.#server.sendJson("launcher.history", {
      prompts: clear ? [] : (this.#memory?.launcherHistory() ?? []),
    });
  }

  clearMemory(resetSettings = false): void {
    this.#stopSession("user_stop", false);
    this.#sessionHistory = [];
    this.#memory?.clearMemory({ resetSettings });
    this.#syncLauncherHistory(true);
    this.#appNotes.clearAll();
    this.#hasPendingTakeover = false;
  }

  resetAll(): void {
    this.clearMemory(true);
    this.#settings = this.#settingsDefaults;
    void this.#scheduleSerializedModelSwap(
      this.#buildModelFromSettings(this.#settings),
    );
    this.#voice.setSpeculativePrefetchEnabled(
      this.#settings.speculativeVoicePrefetch,
    );
    if (
      this.#voiceConfigResolver ||
      this.#voice.voiceMode !== this.#settings.voiceMode
    )
      void this.reconfigureVoice();
    if (this.#companionConnected) this.#syncCompanionSettings(true);
    this.emit("settingsUpdated", this.#settings);
    this.#emitStatus();
  }

  getSessionHistory(): readonly SkydiveSessionHistoryEntry[] {
    return this.#pruneSessionHistory();
  }

  #pruneSessionHistory(): readonly SkydiveSessionHistoryEntry[] {
    const now = this.#nowMs();
    this.#sessionHistory = this.#sessionHistory.filter(
      (entry) => now <= entry.expiresAtMs,
    );
    return this.#sessionHistory.slice();
  }

  #recordSessionTurn(userText: string, result: TurnRunResult): void {
    const trimmed = userText.trim();
    if (!trimmed) return;
    const replies = result.records.flatMap((r) =>
      r.executed &&
      (r.command.verb === "say" || r.command.verb === "answer") &&
      r.command.text
        ? [r.command.text]
        : [],
    );
    if (result.doneSummary && result.doneSummary !== "Done")
      replies.push(result.doneSummary);
    const executedCommands = result.records
      .filter(
        (r) =>
          r.executed &&
          r.command.verb !== "done" &&
          r.command.verb !== "say" &&
          r.command.verb !== "answer" &&
          r.command.verb !== "note",
      )
      .map((r) => r.command.line)
      .slice(-10);
    const outcome: "completed" | "paused_by_user" | "stopped" | "incomplete" =
      result.cancelledReason === "user_takeover"
        ? "paused_by_user"
        : result.cancelledReason
          ? "stopped"
          : result.ok
            ? "completed"
            : "incomplete";
    this.#sessionHistory.push(
      createTaggedSessionHistoryEntry({
        turnId: result.turnId,
        userText: trimmed,
        outcome,
        executedCommands,
        summary: [...new Set(replies)].join("\n").slice(-4096) || undefined,
        timestampMs: this.#nowMs(),
      }),
    );
    if (this.#sessionHistory.length > 6) {
      this.#sessionHistory = this.#sessionHistory.slice(-6);
    }
  }

  get voice(): VoiceSessionController {
    return this.#voice;
  }

  get voiceRouter(): VoiceIntentRouter {
    return this.#voiceRouter;
  }

  setSttAdapter(adapter: SttAdapter | undefined): void {
    this.#abortStreamingTts();
    this.#voice.setSttAdapter(adapter);
  }

  setTtsAdapter(adapter: TtsAdapter | undefined): void {
    this.#abortStreamingTts();
    this.#voice.setTtsAdapter(adapter);
  }

  getVoiceOwnerSnapshot(): VoiceSessionOwnerSnapshot {
    return this.#voice.getOwnerSnapshot();
  }

  getActiveVoiceTrack(): VoiceTrackId {
    return this.#voice.activeTrack;
  }

  async reconfigureVoice(override?: SkydiveVoiceRuntimeConfig): Promise<void> {
    const revision = ++this.#voiceRevision;
    this.#discardVoiceInput();
    // Do not replay a recording gesture into another backend. In particular,
    // its key-up can arrive while that backend is still loading.
    this.controlCompanionMic("stop", false);
    this.#voice.handleAudioClear("voice_reconfigure");
    this.#cancelSpeculativeRoute();
    this.#releaseSpeechHold();
    this.#clearPlaybackEchoState();
    this.#abortStreamingTts();
    this.#cancelTurnWithCompanion("voice_reconfigure");
    if (this.#server.isClientConnected) {
      this.#server.sendJson("audio.clear", { reason: "voice_reconfigure" });
    }
    const resolved =
      override ??
      (this.#voiceConfigResolver
        ? await this.#voiceConfigResolver(this.#settings)
        : {
            voiceMode: this.#settings.voiceMode,
            sttAdapter: undefined,
            ttsAdapter: undefined,
          });
    if (this.#voiceRevision !== revision) return;
    if (resolved.configError) {
      this.#lastError = resolved.configError;
    } else if (
      this.#lastError?.startsWith("xai_") ||
      this.#lastError?.startsWith("openai_") ||
      this.#lastError?.startsWith("gemini_") ||
      this.#lastError?.startsWith("realtime_") ||
      this.#lastError?.startsWith("local_voice_") ||
      this.#lastError === "ptt_stt_unconfigured"
    ) {
      this.#lastError = undefined;
    }
    const run = async (): Promise<void> => {
      if (this.#voiceRevision !== revision) return;
      await this.#voice.reconfigure(resolved);
      if (this.#voiceRevision !== revision) return;
      if (this.#server.isClientConnected) {
        this.#server.sendJson("settings.response", {
          request_id: randomUUID(),
          voice_stt_mode: this.#resolvedVoiceSttMode(),
        });
      }
      this.#emitStatus();
    };

    const next = this.#voiceReconfigTail.then(run, run);
    this.#voiceReconfigTail = next.then(
      () => undefined,
      () => undefined,
    );
    return next;
  }

  #resolvedVoiceSttMode(): SkydiveVoiceSttMode {
    if (
      this.#voice.voiceMode === "xai-live" ||
      this.#voice.localSpeechUnavailable ||
      (this.#voice.voiceMode !== "off" && this.#voice.hasSttAdapter)
    ) {
      return "server";
    }
    return "native";
  }

  /** Only the process supervisor can confirm teardown after socket loss. */
  notifyCompanionExited(sessionId: string): (() => boolean) | undefined {
    this.#nativeMicOwners.delete(sessionId);
    const reservation = this.#inputReservation;
    if (!reservation || reservation.sessionId !== sessionId) return;
    // Exit fences future dispatch, not a down event already posted to macOS.
    // Only the host's read-only OS probe can complete this exact reservation.
    return () => {
      if (this.#inputReservation !== reservation) return true;
      if (this.#leaseDrain || !this.#planner.retireOrphanedRelease())
        return false;
      this.#wireInputs.clear();
      this.#releaseIfQuiescent();
      if (this.#activeDriveLease?.epoch === reservation.epoch)
        this.#releaseDriveLease("ipc_disconnected");
      return true;
    };
  }

  /** The host acquires before getUserMedia and releases after stopping the
   * track. An active native recording is never preempted by a web request. */
  async tryReserveHostMicrophone(): Promise<(() => void) | undefined> {
    if (
      this.#hostMic ||
      [...this.#nativeMicOwners].some(
        (id) => !this.#companionConnected || id !== this.#sessionId,
      ) ||
      this.#voice.isRecording ||
      !["off", "unavailable"].includes(this.#companionMicState)
    )
      return;
    const id = randomUUID();
    const release = (): void => {
      if (this.#hostMic?.id !== id) return;
      this.#hostMic = undefined;
      if (this.#companionConnected) {
        this.#server.sendJson("mic.control", {
          action: "release_from_host",
          reservation_id: id,
        });
      }
    };
    if (!this.#companionConnected) {
      // A later session.created installs the reservation before local hotkeys.
      this.#hostMic = { id };
      return release;
    }
    if (!this.#companionCapabilities.has("voice.host_mic_reservation")) return;
    const granted = await new Promise<boolean>((resolve) => {
      const timer = setTimeout(() => finish(false), 1500);
      timer.unref?.();
      const finish = (ok: boolean): void => {
        clearTimeout(timer);
        if (this.#hostMic?.id === id) this.#hostMic.finish = undefined;
        resolve(ok);
      };
      this.#hostMic = { id, finish };
      try {
        if (
          !this.#server.sendJson("mic.control", {
            action: "reserve_for_host",
            reservation_id: id,
          })
        )
          finish(false);
      } catch {
        finish(false);
      }
    });
    if (!granted) {
      release();
      return;
    }
    return release;
  }

  controlCompanionMic(
    action: SkydiveMicControlAction,
    commit?: boolean,
  ): boolean {
    if (
      ((this.#privacyHold || !this.#launcher.visible) && action === "start") ||
      (this.#hostMic && (action === "start" || action === "unmute")) ||
      !this.#server.isClientConnected ||
      !this.#companionCapabilities.has("mic_control")
    ) {
      return false;
    }
    return this.#server.sendJson("mic.control", {
      action,
      ...(commit !== undefined ? { commit } : {}),
    });
  }

  getCompanionMicState(): SkydiveMicState {
    return this.#companionMicState;
  }

  #micSuppressed(): boolean {
    return (
      this.#retiring ||
      this.#changingBackend ||
      !!this.#hostMic ||
      this.#companionMicState === "muted" ||
      this.#companionMicState === "paused" ||
      this.#companionMicState === "unavailable"
    );
  }

  getCompanionPlaybackGeneration(): number {
    return this.#companionPlaybackGen;
  }

  isCompanionAecFullDuplexActive(): boolean {
    return this.#companionAecFullDuplex;
  }

  async start(): Promise<string> {
    this.#retiring = false;
    if (this.#storage && !this.#memory)
      this.#memory = new SessionMemory(this.#storage, (id) =>
        this.#planner.resetTaskContext(id),
      );
    this.#memory?.setPrivacyHold(!!this.#privacyHold);
    const socketPath = await this.#server.start();
    // Overlap the empty transport handshake with companion startup. Only an
    // explicitly configured streaming session with stock instructions may start early.
    if (
      this.#settings.provider === "codex-cli" &&
      supportsCodexCommandStream(this.#settings.modelName) &&
      !this.#settings.systemPrompt
    )
      this.#prepareModel();
    this.#emitStatus();
    return socketPath;
  }

  async stop(
    reason: SkydiveStopReason = "shutdown",
    timeoutMs = 450,
  ): Promise<void> {
    this.#retiring = true;
    const deadline = performance.now() + Math.max(60, timeoutMs);
    this.#voiceRevision++;
    this.#hostMic?.finish?.(false);
    this.#discardVoiceInput();
    this.#clearIdleHibernateTimer();
    this.#capturePowerEpoch += 1;
    this.#flushCaptureStateWaiters(undefined);
    this.#cancelSpeculativeRoute();
    this.#releaseSpeechHold();
    this.#clearPlaybackEchoState();
    this.#abortStreamingTts();
    this.#cancelTurnWithCompanion(reason);
    const drainBudget = Math.max(
      25,
      Math.min(120, deadline - performance.now()),
    );
    await this.#planner.waitForIdle(drainBudget);
    const drain = this.#finishDriveLease("shutdown", drainBudget);
    let timer: NodeJS.Timeout | undefined;
    await Promise.race([
      drain,
      new Promise<void>((resolve) => {
        timer = setTimeout(resolve, drainBudget);
      }),
    ]).finally(() => clearTimeout(timer));
    this.#stopLeaseHeartbeat();
    this.#offLeaseReleased?.();
    this.#offLeaseReleased = undefined;
    if (this.#ownsLeaseManager) {
      this.#actuatorLeaseManager.dispose();
    }
    this.#planner.getModelAdapter().release?.();
    closeAllCodexAppServers();
    if (this.#server.isClientConnected) {
      this.#server.sendJson("audio.clear", { reason: "stop" });
      this.#server.sendJson("session.stop", { reason });
    }
    this.#companionConnected = false;
    this.#companionCapabilities.clear();
    this.#companionMicState = "off";
    this.#companionPlaybackGen = 0;
    this.#companionAecFullDuplex = false;
    this.#clearIdleHibernateTimer();
    this.#capturePowerEpoch += 1;
    this.#lastCompanionCaptureGeneration = -1;
    this.#flushCaptureStateWaiters(undefined);
    this.#companionCaptureState = undefined;
    this.#capturePowerState = "active";
    this.#clearPlaybackEchoState();
    this.#audioOutputRoute = "speaker";
    this.#launcher = { visible: false, working: false, returning: false };
    this.#buddyState = "idle";
    const voiceBudget = Math.max(
      40,
      Math.min(200, deadline - performance.now()),
    );
    await this.#voice.close(voiceBudget);
    const serverBudget = Math.max(40, deadline - performance.now());
    await this.#server.close(serverBudget);
    this.#planner.resetTaskContext();
    this.#saveSafetySettingsOnResume = false;
    this.#fullDuplex.close();
    this.#memory?.close();
    this.#memory = undefined;
    this.#emitStatus();
    this.#hostEvents.dispose();
  }

  getFullDuplexRuntimeSnapshot(): SkydiveFullDuplexRuntimeSnapshot {
    const stats = this.#fullDuplex.stats();
    return {
      targetOs: stats.targetOs,
      activeProviderProfile: stats.providerProfile.key,
      framesIngested: this.#fullDuplexCounters.framesIngested,
      framesDeduped: this.#fullDuplexCounters.framesDeduped,
      motionSamplesRecorded: this.#fullDuplexCounters.motionSamplesRecorded,
      onsetAnchorsLocked: this.#fullDuplexCounters.onsetAnchorsLocked,
      speculativePrefetches: this.#fullDuplexCounters.speculativePrefetches,
      proactiveWatchChecks: this.#fullDuplexCounters.proactiveWatchChecks,
      dualGearTurns: this.#fullDuplexCounters.dualGearTurns,
      failoverSwitches: this.#fullDuplexCounters.failoverSwitches,
      vaultEnabled: this.#vaultEnabled,
      vaultRecordCount: stats.vault.entryCount,
      prefixLedgerMessages: this.#fullDuplex.ledger.buildMessages().length,
    };
  }

  addProactiveWatch(watchRequest: string): void {
    if (this.#fullDuplex.isClosed) return;
    this.#fullDuplex.addWatch(watchRequest);
    this.#fullDuplex.setProactiveWatchEnabled(true);
  }

  removeProactiveWatch(watchRequest: string): boolean {
    if (this.#fullDuplex.isClosed) return false;
    return this.#fullDuplex.removeWatch(watchRequest);
  }

  setProactiveWatchEnabled(enabled: boolean): void {
    if (this.#fullDuplex.isClosed) return;
    this.#fullDuplex.setProactiveWatchEnabled(enabled);
  }

  async evaluateProactiveWatch(
    observation: SkydiveProactiveWatchObservation = {},
  ): Promise<ProactiveWatchEvaluationResult> {
    if (
      this.#retiring ||
      this.#privacyHold ||
      this.#screenSuspended ||
      this.#fullDuplex.isClosed
    ) {
      return {
        triggered: false,
        skipReason: "disabled",
        acted: false,
        committedToMemory: false,
      };
    }

    if (observation.activeWatches) {
      for (const item of observation.activeWatches) {
        this.#fullDuplex.addWatch(item);
      }
    }
    if (observation.enableWatch !== undefined) {
      this.#fullDuplex.setProactiveWatchEnabled(observation.enableWatch);
    } else if (
      observation.activeWatches &&
      observation.activeWatches.length > 0 &&
      !this.#fullDuplex.proactiveWatch.enabled
    ) {
      this.#fullDuplex.setProactiveWatchEnabled(true);
    }

    const latest = this.#frameRing.latestComplete();
    const frame: CapturedFrame =
      observation.frame ??
      (latest
        ? {
            seq: latest.seq,
            bytes: latest.jpeg,
            width: latest.meta.width,
            height: latest.meta.height,
            timestampMs: this.#fullDuplexNowMs(),
            mimeType: "image/jpeg",
          }
        : {
            seq: this.#composition.frameSeq,
            bytes: new Uint8Array(0),
            width: this.#composition.pixelWidth,
            height: this.#composition.pixelHeight,
            timestampMs: this.#fullDuplexNowMs(),
            mimeType: "image/jpeg",
          });
    const diffRatio = observation.diffRatio ?? 1;

    const result = await this.#fullDuplex.evaluateProactiveWatch({
      frame,
      diffRatio,
    });
    this.#fullDuplexCounters.proactiveWatchChecks += 1;
    this.#logger.info("skydive.full_duplex.watch_evaluated", {
      triggered: result.triggered,
      acted: result.acted,
      skip_reason: result.skipReason,
      committed_to_memory: result.committedToMemory,
      proactive_watch_checks: this.#fullDuplexCounters.proactiveWatchChecks,
    });
    return result;
  }

  getBuddyState(): SkydiveBuddyState {
    return this.#buddyState;
  }

  getStatus(): SkydiveStatus {
    return {
      available: true,
      enabled: this.#enabled,
      state: this.#launcherState,
      mode: this.#settings.mode,
      settingsReady: this.#settingsReady,
      companionConnected: this.#companionConnected,
      error: this.#lastError,
    };
  }

  onStatus(cb: (status: SkydiveStatus) => void): () => void {
    this.#statusListeners.add(cb);
    return () => {
      this.#statusListeners.delete(cb);
    };
  }

  open(anchor?: SkydiveAnchor, openComposer = true): void {
    this.#launcher.visible = true;
    this.#launcher.returning = false;
    this.wakeCapture("capsule_open");
    if (this.#companionConnected) this.#prepareModel();
    const opensWithVoice =
      !this.#hostMic &&
      !this.#privacyHold &&
      this.#settings.opensWithVoice &&
      this.#companionCapabilities.has("mic_control");
    this.#server.sendJson("ui.visibility", {
      visible: true,
      open_composer: openComposer,
      ...(opensWithVoice ? { focus_composer: false } : {}),
      anchor,
    });
    if (
      opensWithVoice &&
      (this.#companionMicState === "off" ||
        this.#companionMicState === "unavailable")
    ) {
      this.controlCompanionMic("start");
    }
    this.#emitStatus();
  }

  hide(): void {
    this.emit("openCancelled");
    this.#launcher.visible = false;
    this.#cancelUnsubmittedVoice();
    void this.#voice.handleAudioEnd(false);
    if (this.#settings.opensWithVoice || this.#companionMicState !== "off")
      this.controlCompanionMic("stop", false);
    this.#server.sendJson("ui.visibility", { visible: false });
    this.#emitStatus();
    if (this.#companionConnected && this.#server.isClientConnected) {
      void this.drainAndHibernateCapture("capsule_hidden");
    }
  }

  getCapturePowerSnapshot(): {
    readonly hostState: SkydiveCaptureLifecycleState;
    readonly epoch: number;
    readonly windowShareActive: boolean;
    readonly companionState?: CaptureStateData;
  } {
    return {
      hostState: this.#capturePowerState,
      epoch: this.#capturePowerEpoch,
      windowShareActive: this.#windowShareCaptureActive,
      ...(this.#companionCaptureState
        ? { companionState: this.#companionCaptureState }
        : {}),
    };
  }

  #reopenCaptureFrames(): void {
    if (!this.#captureFramesClosed) return;
    this.#frameRing.clearSensitive();
    // Reuse the content-filter generation to fence delayed parts sent by
    // the old stream, even when the list of windows did not change.
    this.#exclusionEpoch += 1;
    this.#captureFramesClosed = false;
    if (this.#companionConnected && this.#server.isClientConnected)
      this.#server.sendJson("ui.excluded_windows", {
        window_ids: this.#excludedWindowIds,
        exclusion_epoch: this.#exclusionEpoch,
      });
  }

  wakeCapture(reason = "activity"): void {
    this.#clearIdleHibernateTimer();
    this.#capturePowerEpoch += 1;
    this.#flushCaptureStateWaiters(undefined);
    const neededCompanionWake =
      this.#capturePowerState !== "active" ||
      this.#companionCaptureState?.state === "hibernated" ||
      this.#companionCaptureState?.state === "draining";
    this.#capturePowerState = "active";
    this.#reopenCaptureFrames();
    if (
      neededCompanionWake &&
      this.#companionConnected &&
      this.#server.isClientConnected &&
      this.#negotiatedCapabilities.supportsCaptureIdleHibernate
    ) {
      this.#server.sendJson("capture.power", {
        state: "active",
        reason,
      });
    }
  }

  /**
   * Coordinates `LingerWindowShare.app` and `LingerSkydive.app` on macOS [D4-08]:
   * when WindowShare starts capturing while the Skydive capsule is hidden and idle,
   * Skydive drains in-flight receipts/ROIs and hibernates its `SCStream` immediately
   * so macOS never keeps a redundant idle capture stream running.
   */
  notifyWindowShareCaptureState(active: boolean):
    | Promise<{
        readonly hibernated: boolean;
        readonly epoch: number;
        readonly companionAcked: boolean;
        readonly drainedHost: boolean;
      }>
    | undefined {
    this.#windowShareCaptureActive = active;
    if (
      active &&
      !this.#launcher.visible &&
      !this.#planner.isRunning &&
      this.#companionConnected &&
      this.#server.isClientConnected
    ) {
      return this.drainAndHibernateCapture("window_share_active");
    }
    return undefined;
  }

  /**
   * Waits deterministically for all in-flight command receipts (`ActionSettler`)
   * and pending `FrameRing` ROI / inspect waiters to drain before instructing the
   * companion to hibernate `SCStream`, bounded by `drainTimeoutMs` so no Promise
   * can ever hang [D4-08].
   */
  async drainAndHibernateCapture(
    reason = "capsule_hidden",
    drainTimeoutMs = this.#captureDrainTimeoutMs,
  ): Promise<{
    readonly hibernated: boolean;
    readonly epoch: number;
    readonly companionAcked: boolean;
    readonly drainedHost: boolean;
  }> {
    this.#clearIdleHibernateTimer();
    const myEpoch = ++this.#capturePowerEpoch;
    this.#flushCaptureStateWaiters(undefined);
    if (!this.#companionConnected || !this.#server.isClientConnected) {
      return {
        hibernated: false,
        epoch: myEpoch,
        companionAcked: false,
        drainedHost: true,
      };
    }

    this.#capturePowerState = "draining";
    const totalBudget = Math.max(20, Math.min(15_000, drainTimeoutMs));
    const startedAt = performance.now();

    const plannerDrain = await this.#planner.waitForInFlightDrain(totalBudget);
    const remainingForRing = Math.max(
      10,
      totalBudget - (performance.now() - startedAt),
    );
    const ringDrained =
      await this.#frameRing.waitForWaitersDrained(remainingForRing);
    const drainedHost = plannerDrain.drained && ringDrained;

    if (
      this.#capturePowerEpoch !== myEpoch ||
      !this.#companionConnected ||
      !this.#server.isClientConnected ||
      this.#launcher.visible ||
      this.#planner.isRunning
    ) {
      if (this.#capturePowerEpoch === myEpoch) {
        this.#capturePowerState = "active";
      }
      return {
        hibernated: false,
        epoch: myEpoch,
        companionAcked: false,
        drainedHost,
      };
    }

    if (
      !this.#negotiatedCapabilities.supportsCaptureIdleHibernate ||
      !this.#companionCapabilities.has("capture.exclusion_epoch")
    ) {
      if (this.#capturePowerEpoch === myEpoch) {
        this.#capturePowerState = "active";
      }
      return {
        hibernated: false,
        epoch: myEpoch,
        companionAcked: false,
        drainedHost,
      };
    }

    const companionDrainBudget = Math.max(
      50,
      Math.round(totalBudget - (performance.now() - startedAt)),
    );
    const ackWaitMs = Math.max(120, companionDrainBudget + 250);
    const requestId = `hib-${myEpoch}-${randomUUID().slice(0, 8)}`;
    let cancelWaiter: (() => void) | undefined;
    const ackPromise = new Promise<CaptureStateData | undefined>((resolve) => {
      let settled = false;
      const finish = (val: CaptureStateData | undefined): void => {
        if (settled) return;
        settled = true;
        clearTimeout(timer);
        this.#captureStateWaiters.delete(onState);
        resolve(val);
      };
      const onState = (st: CaptureStateData | undefined): void => {
        if (st === undefined) {
          finish(undefined);
          return;
        }
        if (st.state === "hibernated" && st.request_id === requestId) {
          finish(st);
        }
      };
      cancelWaiter = () => finish(undefined);
      const timer = setTimeout(() => finish(undefined), ackWaitMs);
      timer.unref?.();
      this.#captureStateWaiters.add(onState);
    });

    this.#captureFramesClosed = true;
    this.#frameRing.clearSensitive();
    this.#composition.reset();
    const sent = this.#server.sendJson("capture.power", {
      state: "hibernate",
      reason,
      drain_timeout_ms: companionDrainBudget,
      request_id: requestId,
    });
    if (!sent) {
      this.#reopenCaptureFrames();
      cancelWaiter?.();
      if (this.#capturePowerEpoch === myEpoch) {
        this.#capturePowerState = "active";
      }
      return {
        hibernated: false,
        epoch: myEpoch,
        companionAcked: false,
        drainedHost,
      };
    }

    const ackState = await ackPromise;

    if (
      this.#capturePowerEpoch !== myEpoch ||
      !this.#companionConnected ||
      !this.#server.isClientConnected ||
      this.#launcher.visible ||
      this.#planner.isRunning
    ) {
      if (this.#capturePowerEpoch === myEpoch) {
        this.wakeCapture("hibernate_interrupted");
      }
      return {
        hibernated: false,
        epoch: myEpoch,
        companionAcked: false,
        drainedHost,
      };
    }

    if (ackState?.state !== "hibernated") {
      this.#capturePowerState = "active";
      this.#reopenCaptureFrames();
      if (this.#companionConnected && this.#server.isClientConnected) {
        this.#server.sendJson("capture.power", {
          state: "active",
          reason: "hibernate_ack_timeout",
        });
      }
      return {
        hibernated: false,
        epoch: myEpoch,
        companionAcked: false,
        drainedHost,
      };
    }

    this.#frameRing.clearSensitive();
    this.#capturePowerState = "hibernated";
    this.emit("capturePowerState", {
      state: "hibernated",
      epoch: myEpoch,
      companionAcked: true,
      reason,
    });
    return {
      hibernated: true,
      epoch: myEpoch,
      companionAcked: true,
      drainedHost,
    };
  }

  #clearIdleHibernateTimer(): void {
    if (this.#idleHibernateTimer !== undefined) {
      clearTimeout(this.#idleHibernateTimer);
      this.#idleHibernateTimer = undefined;
    }
  }

  #armIdleHibernateIfEligible(reason: string): void {
    this.#clearIdleHibernateTimer();
    if (
      !this.#companionConnected ||
      !this.#server.isClientConnected ||
      this.#launcher.visible ||
      this.#planner.isRunning
    ) {
      return;
    }
    if (this.#windowShareCaptureActive) {
      void this.drainAndHibernateCapture("window_share_active");
      return;
    }
    if (this.#idleCaptureHibernateMs <= 0) {
      return;
    }
    this.#idleHibernateTimer = setTimeout(() => {
      this.#idleHibernateTimer = undefined;
      if (
        this.#companionConnected &&
        this.#server.isClientConnected &&
        !this.#launcher.visible &&
        !this.#planner.isRunning
      ) {
        void this.drainAndHibernateCapture(reason);
      }
    }, this.#idleCaptureHibernateMs);
    this.#idleHibernateTimer.unref?.();
  }

  #flushCaptureStateWaiters(state: CaptureStateData | undefined): void {
    if (this.#captureStateWaiters.size === 0) return;
    for (const waiter of [...this.#captureStateWaiters]) {
      waiter(state);
    }
  }

  stopSession(reason: SkydiveStopReason = "user_stop"): void {
    this.#stopSession(
      reason,
      reason === "user_stop" || reason === "escape_killswitch",
    );
  }

  #stopSession(reason: SkydiveStopReason, byUser: boolean): void {
    if (reason === "shutdown") this.#retiring = true;
    this.emit("openCancelled");
    this.#cancelSpeculativeRoute(
      reason === "user_stop" || reason === "escape_killswitch"
        ? "spoken_stop"
        : "superseded_or_cancelled",
    );
    this.#planner.releaseHeldInputs();
    this.#discardVoiceInput();
    this.#releaseSpeechHold();
    this.#clearPlaybackEchoState();
    this.#abortStreamingTts();
    this.#voice.resetSession();
    this.#cancelTurnWithCompanion(reason);
    void this.#finishDriveLease(
      reason === "escape_killswitch" ? "escape_killswitch" : "completed",
    );
    this.#planner.getModelAdapter().release?.();
    this.#frameRing.clearSensitive();
    if (byUser) this.#archiveSettledOverrides();
    this.#buddyState = "idle";
    this.#lastError = undefined;
    this.#launcher.working = false;
    if (!this.#companionConnected) this.#launcher.visible = false;
    if (this.#companionCapabilities.has("mic_control")) {
      this.#server.sendJson("mic.control", { action: "stop", commit: false });
    }
    this.#server.sendJson("audio.clear", {
      reason: reason === "escape_killswitch" ? "escape" : "stop",
    });
    if (reason !== "shutdown") {
      this.#server.sendJson("computer.label.updated", {
        state: "idle",
        label: "Ready",
      });
    }
    if (reason === "shutdown") {
      this.#server.sendJson("session.stop", { reason });
    }
    this.#emitStatus();
  }

  getSettings(
    dryRunCheck?: "passed" | "failed",
  ): readonly SkydiveSettingsSection[] {
    return buildSkydiveSettingsSections(this.#settings, {
      dryRunCheck,
      activeDisplayLabel: `Display ${this.#composition.activeDisplayId} (${this.#composition.pixelWidth}x${this.#composition.pixelHeight})`,
      resolvedPlannerIsRemote: this.#isPlannerEndpointRemote?.(this.#settings),
      reusedVoiceKeyProvider: this.#getReusedVoiceKeyProvider?.(),
      reusedByokSummary: this.#getReusedByokSummary?.(this.#settings),
      providerChoices: this.#getProviderChoices?.(this.#settings),
      modelChoices: this.#getModelChoices?.(this.#settings),
    });
  }

  getSettingsState(): SkydiveSettingsState {
    return this.#settings;
  }

  getFullDuplexTuning(): FullDuplexRuntimeTuning {
    return this.#tuning;
  }

  get unrestrictedExecution(): boolean {
    return this.#unrestrictedExecution;
  }

  /** Prevent submissions to the previous provider while a replacement starts.
   * This is transient. Never persist it as a change to the enabled setting. */
  async withBackendChange<T>(change: () => Promise<T>): Promise<T> {
    if (this.#changingBackend || this.#planner.isRunning)
      throw new Error("backend_busy");
    this.#changingBackend = true;
    try {
      this.#discardVoiceInput();
      this.#voice.supersedeRecognition();
      await this.#voice.handleAudioEnd(false);
      return await change();
    } finally {
      this.#changingBackend = false;
    }
  }

  get negotiatedCapabilities(): NegotiatedSkydiveCapabilities {
    return this.#negotiatedCapabilities;
  }

  setEnabled(enabled: boolean): void {
    if (this.#enabled === enabled) return;
    this.#enabled = enabled;
    if (!enabled) {
      this.#stopSession("user_stop", false);
      this.hide();
      return;
    }
    this.#emitStatus();
  }

  #sendSettings(requestId: string, result?: SettingReply): void {
    this.#server.sendJson("settings.response", {
      request_id: requestId,
      sections: result?.sections ?? this.getSettings(),
      error: result?.error,
      quiet_periods: this.#currentQuietPeriods(),
      pointer_speed_mode: this.#settings.pointerSpeedMode,
      send_system_audio: this.#settings.sendSystemAudio,
    });
  }

  #syncCompanionSettings(includeSections: boolean): void {
    this.#server.sendJson("settings.response", {
      request_id: randomUUID(),
      sections: includeSections ? this.getSettings() : undefined,
      mode: this.#settings.mode,
      frame_rate: this.#settings.displayFrameRate,
      shows_cursor: this.#settings.compositeVideoCursor,
      single_display: this.#settings.singleDisplay,
      quiet_periods: this.#currentQuietPeriods(),
      pointer_speed_mode: this.#settings.pointerSpeedMode,
      enable_private_spi: this.#settings.enablePrivateSPI,
      send_system_audio: this.#settings.sendSystemAudio,
    });
  }

  // Keep ordinary writes ordered. Only the requesting peer receives the
  // diagnostic result, and the action never becomes a saved preference.
  handleSettingRequest(
    id: string,
    value: string,
    reply: (result: SettingReply) => void,
  ): void {
    if (id !== "runDryRunCheck") return reply(this.updateSetting(id, value));
    const finish = (ok: boolean, error?: string) => {
      reply({
        ok,
        sections: this.getSettings(ok ? "passed" : "failed"),
        error: ok ? undefined : error || "Dry-run check failed.",
      });
    };
    void this.runDryRunCheck(undefined, { silent: true }).then(
      (result) => finish(result.ok, result.error),
      () => finish(false),
    );
  }

  updateSetting(
    id: string,
    value: string,
    options?: { readonly fromTrustedHost?: boolean },
  ): SettingReply {
    if (id === "enabled") {
      if (value !== "true" && value !== "false") {
        return {
          ok: false,
          sections: this.getSettings(),
          error: 'enabled expects "true" or "false"',
        };
      }
      this.setEnabled(value === "true");
      return {
        ok: true,
        sections: this.getSettings(),
      };
    }
    const suspended = !!this.#privacyHold && !!this.#memory;
    if (
      suspended &&
      options?.fromTrustedHost !== true &&
      !(
        (id === "mode" && (value === "guide" || value === "dry-run")) ||
        (id === "voiceMode" && value === "off") ||
        (value === "false" &&
          [
            "voiceSttEnabled",
            "opensWithVoice",
            "sendSystemAudio",
            "enablePrivateSPI",
            "speculativeVoicePrefetch",
            "instantCommandsEnabled",
          ].includes(id))
      )
    ) {
      return {
        ok: false,
        sections: this.getSettings(),
        error: "Settings are locked while a protected screen is open.",
      };
    }
    if (
      options?.fromTrustedHost === true &&
      this.#privacyHold?.reason === "secure_input" &&
      this.#companionConnected
    ) {
      this.#server.sendJson("computer.commands", {
        cmd_id: randomUUID(),
        mode: "dry-run",
        frame_seq: this.#composition.frameSeq,
        frame_gen: this.#composition.frameGen,
        cmds: [{ line: "inspect", verb: "inspect", args: [] }],
      });
    }
    const result = applySkydiveSettingUpdate(this.#settings, id, value);
    if (!result.ok) {
      return {
        ok: false,
        sections: this.getSettings(),
        error: result.error,
      };
    }
    if (id === "mode" && this.#settings.mode !== result.nextState.mode) {
      this.#discardVoiceInput();
      this.#voice.supersedeRecognition();
      this.#cancelTurnWithCompanion("mode_changed");
      this.#frameRing.clearSensitive();
    }
    if (suspended) this.#saveSafetySettingsOnResume = true;
    else this.#memory?.saveSettings(result.nextState);
    this.#settings = result.nextState;
    if (
      id === "provider" ||
      id === "modelName" ||
      id === "baseUrl" ||
      id === "supportsVision"
    ) {
      try {
        const nextModel = this.#buildModelFromSettings(this.#settings);
        void this.#scheduleSerializedModelSwap(nextModel);
        this.#lastError = undefined;
      } catch (error) {
        this.#lastError =
          error instanceof Error ? error.message : String(error);
      }
    }
    if (id === "speculativeVoicePrefetch") {
      this.#voice.setSpeculativePrefetchEnabled(
        this.#settings.speculativeVoicePrefetch,
      );
      if (!this.#settings.speculativeVoicePrefetch) {
        this.#cancelSpeculativeRoute();
      }
    }
    if (id === "sendSystemAudio" && !this.#fullDuplex.isClosed) {
      this.#fullDuplex.onsetTracker.setSystemAudioPolicy({
        enabled: this.#settings.sendSystemAudio,
        excludesCurrentProcessAudio: true,
      });
    }
    if (
      id === "voiceMode" ||
      id === "voiceCloudProvider" ||
      id === "xaiVoice" ||
      id === "voiceSttEnabled" ||
      id === "opensWithVoice" ||
      id === "sendSystemAudio" ||
      id === "systemPrompt"
    ) {
      if (this.#voiceConfigResolver) {
        void this.reconfigureVoice();
      } else if (id === "voiceMode" || id === "voiceCloudProvider") {
        void this.reconfigureVoice({
          voiceMode: this.#settings.voiceMode,
          sttAdapter: undefined,
          ttsAdapter: undefined,
        });
      }
    }
    this.emit("settingsUpdated", this.#settings);

    if (this.#companionConnected) {
      if (
        [
          "mode",
          "displayFrameRate",
          "compositeVideoCursor",
          "singleDisplay",
          "pointerQuietPeriodMs",
          "clickQuietPeriodMs",
          "keyboardQuietPeriodMs",
          "pointerSpeedMode",
          "launcherShortcut",
          "enablePrivateSPI",
          "sendSystemAudio",
        ].includes(id)
      ) {
        this.#syncCompanionSettings(id === "launcherShortcut");
      }
      if (!this.#lastError) this.#prepareModel();
    }
    this.#emitStatus();
    const deferSaveWarning = suspended && options?.fromTrustedHost !== true;
    return {
      ok: !deferSaveWarning,
      sections: this.getSettings(),
      ...(deferSaveWarning
        ? {
            error:
              "Applied for this session. Keep the app open until privacy protection ends to save.",
          }
        : {}),
    };
  }

  setModelAdapter(adapter: ModelAdapter): void {
    this.#discardVoiceInput();
    this.#lastError = undefined;
    void this.#scheduleSerializedModelSwap(adapter);
    this.#emitStatus();
  }

  /**
   * Serializes provider/model reconfiguration through a single actor [D2-07]:
   * increments `#reconfigEpoch`, cancels any in-flight turn, waits for the
   * planner loop to drain, releases the retiring adapter, and installs the
   * newest epoch's adapter + safety gate.
   */
  async reconfigureModelAdapter(
    adapterOrFactory?: ModelAdapter | (() => ModelAdapter),
    drainTimeoutMs = 500,
  ): Promise<void> {
    this.#lastError = undefined;
    const nextAdapter =
      typeof adapterOrFactory === "function"
        ? adapterOrFactory()
        : (adapterOrFactory ?? this.#buildModelFromSettings(this.#settings));
    await this.#scheduleSerializedModelSwap(nextAdapter, drainTimeoutMs);
    this.#emitStatus();
  }

  getActuatorLeaseManager(): DesktopActuatorLeaseManager {
    return this.#actuatorLeaseManager;
  }

  get hostEvents(): SkydiveHostEventBus {
    return this.#hostEvents;
  }

  getSnapshotConsent(): SkydiveSnapshotConsentState {
    return this.#hostEvents.getSnapshotConsent();
  }

  setSnapshotConsent(options: {
    readonly granted: boolean;
    readonly ttlMs?: number;
    readonly allowedRoomId?: string;
  }): SkydiveSnapshotConsentState {
    return this.#hostEvents.setSnapshotConsent(options);
  }

  getRetainedHostEvents(targetRoomId?: string): readonly SkydiveHostEvent[] {
    return this.#hostEvents.getRetainedEvents({ targetRoomId });
  }

  readAuthorizedHostEventSnapshot(
    eventId: string,
    roomId: string,
  ): string | undefined {
    return this.#hostEvents.readAuthorizedSnapshotBase64(eventId, { roomId });
  }

  get sessionId(): string {
    return this.#sessionId;
  }

  registerVerifiedDelegationGrant(params: {
    readonly turnId: string;
    readonly rawUserUtterance: string;
    readonly tier: DelegationTier;
    readonly allowedToolScopes: readonly DelegationToolScope[];
    readonly targetResource: DelegationTargetResource;
    readonly operation: DelegationOperation;
    readonly mintedBeforeObservation?: boolean;
    readonly ttlMs?: number;
    readonly grantId?: string;
  }): RegisteredDelegationGrant {
    return this.#delegationAuthorizer.registerVerifiedDelegationGrant({
      sessionId: this.#sessionId,
      turnId: params.turnId,
      rawUserUtterance: params.rawUserUtterance,
      tier: params.tier,
      allowedToolScopes: params.allowedToolScopes,
      targetResource: params.targetResource,
      operation: params.operation,
      mintedBeforeObservation: params.mintedBeforeObservation,
      ttlMs: params.ttlMs,
      grantId: params.grantId,
    });
  }

  issueDelegationConfirmationToken(params: {
    readonly turnId: string;
    readonly ttlMs?: number;
  }): IssuedConfirmationToken {
    return this.#delegationAuthorizer.issueConfirmationToken({
      sessionId: this.#sessionId,
      turnId: params.turnId,
      ttlMs: params.ttlMs,
    });
  }

  /**
   * Untrusted renderer/IPC entry point [Round-2 P1-1]:
   * Renderer supplies ONLY `{ grantId, confirmationNonce? }` — zero scopes,
   * targets, operations, or MCP action lists are accepted from the renderer.
   */
  async executeRendererDelegationIntent(
    intent: RendererDelegationIntent,
  ): Promise<DelegationExecutionResult> {
    const startedAt = Date.now();
    const rawKeys =
      intent && typeof intent === "object" ? Object.keys(intent) : [];
    const hasForbiddenKey = rawKeys.some(
      (k) => k !== "grantId" && k !== "confirmationNonce",
    );
    if (
      !intent ||
      typeof intent !== "object" ||
      typeof intent.grantId !== "string" ||
      hasForbiddenKey
    ) {
      const safeId =
        intent && typeof intent.grantId === "string"
          ? intent.grantId
          : "invalid_renderer_intent";
      this.#hostEvents.publish({
        kind: "delegation.rejected",
        summary:
          "Rejected renderer delegation payload override (RENDERER_DELEGATION_PAYLOAD_FORBIDDEN)",
        metadata: {
          grantId: safeId,
          code: "RENDERER_DELEGATION_PAYLOAD_FORBIDDEN",
        },
      });
      return {
        ok: false,
        requestId: safeId,
        tier: "pi",
        rejectionCode: "RENDERER_DELEGATION_PAYLOAD_FORBIDDEN",
        error:
          "Renderer delegation intent may only specify { grantId, confirmationNonce? }",
        durationMs: 0,
      };
    }
    const grant = this.#delegationAuthorizer.getRegisteredDelegationGrant(
      intent.grantId,
      startedAt,
    );
    if (!grant || grant.sessionId !== this.#sessionId) {
      this.#hostEvents.publish({
        kind: "delegation.rejected",
        summary:
          "Rejected renderer delegation trigger (UNREGISTERED_VERIFIED_TURN)",
        metadata: {
          grantId: intent.grantId,
          code: "UNREGISTERED_VERIFIED_TURN",
        },
      });
      return {
        ok: false,
        requestId: intent.grantId,
        tier: "pi",
        rejectionCode: "UNREGISTERED_VERIFIED_TURN",
        error:
          "Renderer delegation trigger references an unregistered, consumed, or expired main-process grant",
        durationMs: 0,
      };
    }

    const ttlRemainingMs = Math.max(1_000, grant.expiresAtMs - startedAt);
    const minted = mintVerifiedUserDelegationRequest({
      requestId: grant.grantId,
      rawUserUtterance: grant.rawUserUtterance,
      sessionId: this.#sessionId,
      turnId: grant.turnId,
      tier: grant.tier,
      allowedToolScopes: grant.allowedToolScopes,
      targetResource: grant.targetResource,
      operation: grant.operation,
      mintedBeforeObservation: grant.mintedBeforeObservation,
      ttlMs: ttlRemainingMs,
      nowMs: startedAt,
      confirmState: intent.confirmationNonce
        ? {
            status: "user_confirmed",
            confirmedAtMs: startedAt,
            confirmationNonce: intent.confirmationNonce,
            sessionId: this.#sessionId,
            turnId: grant.turnId,
          }
        : { status: "not_required" },
    });
    return await this.executeDelegation(minted);
  }

  /**
   * Executes a structured `DelegationRequest` through the zero-trust Tier-1
   * background bridge [D1-02, D3-03]:
   * - Validates `intentSource === "verified_user_turn"`, main-process 1:1 grant
   *   binding, session binding, TTL, tool scopes, connector catalog read/write
   *   classification, workspace grant containment, user confirmation state, and
   *   one-time replay nonces BEFORE calling the host delegation bridge.
   * - Never touches physical cursor/keyboard HID or `DesktopActuatorLease`.
   */
  async executeDelegation(
    candidateRequest: unknown,
    options: {
      readonly enforceActiveSession?: boolean;
      readonly requireMainProcessProvenance?: boolean;
    } = {},
  ): Promise<DelegationExecutionResult> {
    const startedAt = Date.now();
    const grantedRoots = this.#grantedWorkspaceRoots?.() ?? [];
    const auth = this.#delegationAuthorizer.authorize(candidateRequest, {
      grantedWorkspaceRoots: grantedRoots,
      connectorActionCatalog: this.#connectorActionCatalog?.(),
      requireMainProcessProvenance: options.requireMainProcessProvenance,
      ...(options.enforceActiveSession === false
        ? {}
        : { activeSessionId: this.#sessionId }),
    });
    const fallbackReqId =
      candidateRequest &&
      typeof candidateRequest === "object" &&
      typeof (candidateRequest as { requestId?: unknown }).requestId ===
        "string"
        ? (candidateRequest as { requestId: string }).requestId
        : "unknown";
    const fallbackTier =
      candidateRequest &&
      typeof candidateRequest === "object" &&
      typeof (candidateRequest as { tier?: unknown }).tier === "string"
        ? ((candidateRequest as { tier: DelegationRequest["tier"] }).tier ??
          "pi")
        : "pi";

    if (!auth.ok) {
      this.#hostEvents.publish({
        kind: "delegation.rejected",
        summary: `Rejected background delegation (${auth.code}): ${auth.reason}`,
        metadata: {
          requestId: fallbackReqId,
          tier: fallbackTier,
          code: auth.code,
        },
      });
      return {
        ok: false,
        requestId: fallbackReqId,
        tier: fallbackTier,
        rejectionCode: auth.code,
        error: auth.reason,
        durationMs: Math.max(0, Date.now() - startedAt),
      };
    }

    if (!this.#delegationHandler) {
      this.#hostEvents.publish({
        kind: "delegation.rejected",
        summary: `Background delegation handler unavailable for tier "${auth.request.tier}"`,
        metadata: {
          requestId: auth.request.requestId,
          tier: auth.request.tier,
          code: "TIER_UNAVAILABLE",
        },
      });
      return {
        ok: false,
        requestId: auth.request.requestId,
        tier: auth.request.tier,
        rejectionCode: "TIER_UNAVAILABLE",
        error: "Host background delegation bridge is not configured",
        durationMs: Math.max(0, Date.now() - startedAt),
      };
    }

    const execResult = await this.#delegationHandler.execute(auth.request, {
      resolvedPiTools: auth.resolvedPiTools,
      grantedWorkspaceRoots: grantedRoots,
    });
    this.#hostEvents.publish({
      kind: execResult.ok ? "delegation.completed" : "delegation.rejected",
      summary: execResult.ok
        ? `Completed background ${auth.request.tier} delegation (${auth.request.operation.kind})`
        : `Background ${auth.request.tier} delegation failed: ${execResult.error ?? execResult.rejectionCode ?? "unknown"}`,
      metadata: {
        requestId: auth.request.requestId,
        tier: auth.request.tier,
        operationKind: auth.request.operation.kind,
        ok: execResult.ok,
        durationMs: execResult.durationMs,
        ...(execResult.rejectionCode ? { code: execResult.rejectionCode } : {}),
      },
    });
    return execResult;
  }

  getExcludedWindowIds(): readonly number[] {
    return this.#excludedWindowIds;
  }

  setExcludedWindowIds(windowIds: readonly number[]): void {
    const normalized = this.#normalizeExcludedWindowIds(windowIds);
    if (
      normalized.length === this.#excludedWindowIds.length &&
      normalized.every((id, idx) => id === this.#excludedWindowIds[idx])
    ) {
      return;
    }
    this.#excludedWindowIds = normalized;
    this.#exclusionEpoch += 1;
    this.#cancelTurnWithCompanion("window_exclusions_changed");
    this.#frameRing.clearSensitive();
    this.#composition.reset();
    if (this.#companionConnected) {
      this.#server.sendJson("ui.excluded_windows", {
        window_ids: this.#excludedWindowIds,
        exclusion_epoch: this.#exclusionEpoch,
      });
    }
  }

  #normalizeExcludedWindowIds(windowIds: readonly number[]): readonly number[] {
    const set = new Set<number>();
    for (const id of windowIds) {
      if (
        typeof id === "number" &&
        Number.isInteger(id) &&
        id > 0 &&
        id <= 0xffffffff
      ) {
        set.add(id);
      }
    }
    return [...set].sort((a, b) => a - b);
  }

  #scheduleSerializedModelSwap(
    nextAdapter: ModelAdapter,
    drainTimeoutMs = 500,
  ): Promise<void> {
    const epoch = ++this.#reconfigEpoch;
    if (!this.#planner.isRunning && this.#reconfigInFlight === 0) {
      this.#applyModelAdapterNow(nextAdapter);
      return this.#reconfigTail;
    }
    this.#reconfigInFlight += 1;
    if (this.#planner.isRunning) {
      this.#cancelTurnWithCompanion("provider_reconfigured");
    }
    const task = this.#reconfigTail
      .then(async () => {
        const idle = await this.#planner.waitForIdle(drainTimeoutMs);
        if (epoch !== this.#reconfigEpoch) {
          nextAdapter.release?.();
          return;
        }
        if (!idle || this.#planner.isRunning) {
          nextAdapter.release?.();
          this.#lastError = "model_reconfig_drain_timeout";
          this.#logger.warn("skydive.model_reconfig_drain_timeout", {
            drainTimeoutMs,
          });
          this.#emitStatus();
          return;
        }
        this.#applyModelAdapterNow(nextAdapter);
        if (this.#companionConnected && !this.#lastError) {
          this.#prepareModel();
        }
        this.#emitStatus();
      })
      .finally(() => {
        this.#reconfigInFlight = Math.max(0, this.#reconfigInFlight - 1);
      });
    this.#reconfigTail = task.catch(() => {});
    return this.#reconfigTail;
  }

  #applyModelAdapterNow(adapter: ModelAdapter): void {
    this.#planner.setModelAdapter(adapter);
    this.#emitStatus();
  }

  #sendLeaseSnapshotToCompanion(lease: DesktopActuatorLease): void {
    if (
      !this.#companionConnected ||
      !this.#negotiatedCapabilities.supportsActuatorLeaseEpoch
    ) {
      return;
    }
    this.#server.sendJson("session.lease", {
      session_id: this.#sessionId,
      owner: lease.owner,
      lease_id: lease.leaseId,
      epoch: lease.epoch,
      expires_at_ms: lease.expiresAtWallMs,
    });
  }

  #startLeaseHeartbeat(lease: DesktopActuatorLease): void {
    this.#stopLeaseHeartbeat();
    const intervalMs = Math.max(250, Math.floor(lease.ttlMs / 3));
    this.#leaseHeartbeatTimer = setInterval(() => {
      const active = this.#activeDriveLease;
      if (!active || active.leaseId !== lease.leaseId) {
        this.#stopLeaseHeartbeat();
        return;
      }
      const res = this.#actuatorLeaseManager.heartbeat(
        active.leaseId,
        active.epoch,
      );
      if (res.ok) {
        this.#activeDriveLease = res.lease;
        this.#sendLeaseSnapshotToCompanion(res.lease);
      } else {
        this.#stopLeaseHeartbeat();
        this.#activeDriveLease = undefined;
        this.#cancelTurnWithCompanion("lease_preempted");
      }
    }, intervalMs);
    this.#leaseHeartbeatTimer.unref?.();
  }

  #stopLeaseHeartbeat(): void {
    if (this.#leaseHeartbeatTimer !== undefined) {
      clearInterval(this.#leaseHeartbeatTimer);
      this.#leaseHeartbeatTimer = undefined;
    }
  }

  #reportActuatorError(
    request: AbortSignal,
    reason: "input_release_failed" | "lease_preempted",
  ): void {
    if (request.aborted) return;
    this.#lastError = reason;
    this.#buddyState = "error";
    this.#updateLauncherFromBuddy("error");
    this.#server.sendJson("computer.label.updated", {
      state: "error",
      label:
        reason === "lease_preempted"
          ? "Another task is using the desktop. Wait for it to finish."
          : "Input release could not be verified. Check the device before continuing.",
    });
    this.#emitStatus();
  }

  #releaseIfQuiescent(): void {
    if (this.#wireInputs.size || this.#planner.hasHeldInput) return;
    this.#inputReservation?.release();
    this.#inputReservation = undefined;
  }

  #finishDriveLease(
    reason: ActuatorLeaseReleaseReason,
    timeoutMs = this.#receiptTimeoutMs,
  ): Promise<boolean> {
    if (this.#leaseDrain) return this.#leaseDrain;
    const active = this.#activeDriveLease;
    if (!active && !this.#inputReservation) return Promise.resolve(true);
    const finish = async (): Promise<boolean> => {
      // Cancellation retires the planner's promise, not the native input.
      // A serialized release-all receipt also fences previous lost receipts.
      if (this.#inputReservation || this.#planner.hasHeldInput) {
        const signal = AbortSignal.timeout(Math.max(1, Math.floor(timeoutMs)));
        const pending = this.#inputReservation;
        if (pending && pending.sessionId !== this.#sessionId) return false;
        const released = await this.#planner.drainHeldInputs(
          signal,
          pending && this.#wireInputs.size
            ? {
                mode: pending.mode,
                targetBundleId: pending.targetBundleId,
                awaitCommandResults: true,
              }
            : undefined,
        );
        if (!released) {
          this.#lastError = "input_release_failed";
          return false;
        }
        this.#wireInputs.clear();
        this.#releaseIfQuiescent();
      }
      if (active && active.epoch === this.#activeDriveLease?.epoch)
        this.#releaseDriveLease(reason);
      return true;
    };
    const task = finish().finally(() => {
      if (this.#leaseDrain === task) this.#leaseDrain = undefined;
    });
    this.#leaseDrain = task;
    return task;
  }

  #releaseDriveLease(reason: ActuatorLeaseReleaseReason): void {
    this.#stopLeaseHeartbeat();
    const active = this.#activeDriveLease;
    this.#activeDriveLease = undefined;
    if (!active) return;
    this.#actuatorLeaseManager.release(active.leaseId, active.epoch, reason);
  }

  clearError(): void {
    if (this.#lastError === undefined) return;
    this.#lastError = undefined;
    this.#emitStatus();
  }

  getPermissions(): SkydivePermissionsStatus {
    return this.#permissions;
  }

  async requestPermission(
    permission: SkydivePermissionName,
    action: SkydivePermissionAction,
  ): Promise<SkydivePermissionsStatus> {
    if (!this.#server.isClientConnected) {
      return this.#permissions;
    }
    const type =
      action === "relaunch" ? "permissions.relaunch" : "permissions.prompt";
    const timeoutMs = action === "prompt" ? 30_000 : 3_000;
    const wait = new Promise<SkydivePermissionsStatus>((resolve) => {
      const waiter = (status: SkydivePermissionsStatus): void => {
        clearTimeout(timer);
        if (this.#pendingPermissionsWaiter === waiter) {
          this.#pendingPermissionsWaiter = undefined;
        }
        resolve(status);
      };
      const timer = setTimeout(() => {
        if (this.#pendingPermissionsWaiter === waiter) {
          this.#pendingPermissionsWaiter = undefined;
        }
        resolve(this.#permissions);
      }, timeoutMs);
      timer.unref();
      this.#pendingPermissionsWaiter = waiter;
    });
    this.#server.sendJson(type, { permission, action });
    return wait;
  }

  async runTurn(
    prompt: string,
    options: {
      readonly mode?: SkydiveMode;
      readonly requiresVision?: boolean;
      readonly targetBundleId?: string;
      readonly targetPid?: number;
      readonly speechSeq?: number;
      readonly submittedMonotonicMs?: number;
      readonly speechStoppedMonoMs?: number;
      readonly finalTranscriptMonoMs?: number;
      readonly maxTurns?: number;
      readonly settleTimeoutMs?: number;
      readonly enableLiveTyping?: boolean;
      readonly singleActionConfirmed?: boolean;
      readonly scriptedInstantLines?: readonly string[];
      readonly allowSpokenReply?: boolean;
      readonly fromEditor?: boolean;
      readonly fromSpeech?: boolean;
      readonly taskId?: number;
      readonly preselectedAxCandidate?: AxCandidateSelectionResult;
    } = {},
  ): Promise<TurnRunResult> {
    if (this.#retiring)
      return {
        turnId: randomUUID(),
        ok: false,
        records: [],
        parseErrors: [],
        cancelledReason: "shutdown",
      };
    if (this.#changingBackend) return this.#backendBusy();
    this.#activeTurnAllowSpokenReply =
      options.allowSpokenReply ??
      (this.#voice.voiceMode !== "off" && this.#voice.voiceMode !== "xai-live");
    const protectedTextOnly =
      this.#privacyHold?.textOnlySafe === true &&
      options.fromEditor === true &&
      !options.fromSpeech &&
      !options.scriptedInstantLines &&
      options.requiresVision !== true;
    if (
      (this.#privacyHold && !protectedTextOnly) ||
      isProtectedBundleId(options.targetBundleId)
    )
      return this.#privacyPause();
    if (!prompt.trim())
      return {
        turnId: randomUUID(),
        ok: false,
        error: "empty_request",
        records: [],
        parseErrors: [],
      };
    // Establish identity before waiting on a backend swap. Escape, a newer
    // request and privacy revocation must also invalidate queued submissions.
    const request = this.#advanceInput();
    const cancelled = (): TurnRunResult => ({
      turnId: randomUUID(),
      ok: false,
      cancelledReason: "superseded_by_new_turn",
      records: [],
      parseErrors: [],
    });
    while (this.#reconfigInFlight > 0) {
      await this.#reconfigTail;
      if (request.aborted) return cancelled();
      if (this.#changingBackend) return this.#backendBusy();
    }
    if (!protectedTextOnly) this.wakeCapture("turn_started");
    if (request.aborted) return cancelled();
    this.#cancelSpeculativeRoute();
    if (this.#planner.isRunning)
      this.#cancelTurnWithCompanion("superseded_by_new_turn");
    this.#releaseSpeechHold();
    if (this.#leaseDrain || this.#activeDriveLease || this.#inputReservation) {
      const drained = await this.#finishDriveLease("completed");
      if (request.aborted || !drained) {
        if (!drained)
          this.#reportActuatorError(request, "input_release_failed");
        return {
          turnId: randomUUID(),
          ok: false,
          cancelledReason: request.aborted
            ? "superseded_by_new_turn"
            : "input_release_failed",
          records: [],
          parseErrors: [],
        };
      }
      if (this.#privacyHold && !protectedTextOnly) return this.#privacyPause();
    }
    const observation = observationRequest(prompt);
    const recallOnly = observation === "recall";
    const conversationOnly =
      !options.scriptedInstantLines &&
      options.requiresVision !== true &&
      isStandaloneConversation(prompt);
    const requestedMode = options.mode ?? this.#settings.mode;
    const effectiveMode =
      recallOnly ||
      conversationOnly ||
      (observation === "guide" && requestedMode !== "dry-run") ||
      protectedTextOnly ||
      this.#screenSuspended
        ? "guide"
        : requestedMode;
    let instant:
      | ReturnType<InstantCommandMatcher["prepare"]>
      | { readonly scriptedInstantLines: readonly string[] };
    let provenance: SkydiveActionProvenance | undefined;
    let singleActionConfirmed = options.singleActionConfirmed === true;
    if (
      !this.#screenSuspended &&
      !observation &&
      options.scriptedInstantLines &&
      options.scriptedInstantLines.length > 0
    ) {
      instant = { scriptedInstantLines: options.scriptedInstantLines };
      provenance = "instant_command";
    } else if (
      !this.#screenSuspended &&
      !recallOnly &&
      !conversationOnly &&
      !protectedTextOnly &&
      this.#settings.instantCommandsEnabled &&
      !(effectiveMode === "background" && options.targetPid !== undefined)
    ) {
      const local = this.#prepareLocalCommand(
        prompt,
        effectiveMode,
        options.requiresVision !== false,
        requestedMode,
        options.fromEditor ? options : undefined,
      );
      if (local) {
        instant = local.instant;
        provenance = local.provenance;
        singleActionConfirmed ||= local.provenance === "tier0_resolver";
      }
    }

    const noCompleteFrame = this.#frameRing.latestComplete() === undefined;
    const screenPermissionDenied =
      this.#permissions.screen_recording !== "granted" && noCompleteFrame;
    const textOnlyFallback =
      this.#screenSuspended ||
      protectedTextOnly ||
      recallOnly ||
      conversationOnly ||
      (options.requiresVision === undefined &&
        screenPermissionDenied &&
        !instant);
    const fallbackNotice =
      "Screen Recording permission is currently not granted, so no screenshot is attached. Answer conversational questions naturally in the user’s language. If the user asks to see or control the screen, briefly ask them to grant Screen Recording in Linger Settings -> Skydive and relaunch Linger. Never act on the desktop.";
    const effectiveSystemPrompt = recallOnly
      ? 'Answer the question only from previous exchanges. Return one line: done "your answer". Say if the answer is unavailable. Never act on the desktop.'
      : conversationOnly
        ? "Respond naturally to the current message in the user’s language. Include the actual reply, never a status or a bare done. Never act on the desktop."
        : textOnlyFallback
          ? [this.#settings.systemPrompt.trim(), fallbackNotice]
              .filter((part) => part.length > 0)
              .join("\n\n")
          : this.#settings.systemPrompt || undefined;

    const memory = protectedTextOnly ? undefined : this.#memory;
    const byUser = options.fromEditor === true || options.fromSpeech === true;
    const requireReceipts =
      memory && (effectiveMode === "drive" || effectiveMode === "background");
    if (
      memory &&
      (requireReceipts || byUser) &&
      this.#dispatchDeadlines.size &&
      memory.hasPendingActions()
    ) {
      // Cancelling a model never proves a desktop action was rolled back.
      // Only wait for live receipts from this connection, never replay them.
      await this.#waitForDispatchedInput(request);
      if (request.aborted || memory !== this.#memory || this.#privacyHold)
        return {
          turnId: randomUUID(),
          ok: false,
          cancelledReason: "superseded_by_new_turn",
          records: [],
          parseErrors: [],
        };
    }
    if (byUser && memory && !request.aborted) this.#archiveSettledOverrides();
    const override = memory?.unverifiedCursor;
    const verifyPreviousAction =
      override !== undefined && requireReceipts && !textOnlyFallback;
    if (
      memory &&
      ((memory.hasPendingActions() && (requireReceipts || byUser)) ||
        (verifyPreviousAction &&
          (!byUser || !this.#planner.getModelAdapter().supportsVision)))
    ) {
      const reason = "Verify the previous action before continuing.";
      this.#server.sendJson("computer.label.updated", {
        // No resumable turn was started. Allow a fresh explicit submission
        // while keeping the unresolved receipt and its dispatch deadline.
        state: "error",
        label: reason,
      });
      return {
        turnId: randomUUID(),
        ok: false,
        cancelledReason: "effect_unknown",
        error: reason,
        records: [],
        parseErrors: [],
      };
    }
    const taskId =
      options.taskId ??
      (recallOnly || continuesPreviousTask(prompt)
        ? memory?.followUpTaskId()
        : undefined);
    const context = memory?.contextForTurn(taskId);
    const history = context?.text;
    const useDualGear =
      this.#enableDualGearInMainLoop &&
      !this.#fullDuplex.isClosed &&
      !protectedTextOnly &&
      !this.#privacyHold &&
      !verifyPreviousAction &&
      !recallOnly &&
      !conversationOnly &&
      !options.scriptedInstantLines;
    const fullDuplexContextParts: string[] = [];
    if (!protectedTextOnly && !this.#privacyHold && !this.#fullDuplex.isClosed) {
      this.#fullDuplex.resumeSpeculative();
      if (!useDualGear) {
        const onsetAnchor = this.#fullDuplex.onsetTracker.consumeCurrentAnchor();
        if (onsetAnchor) {
          fullDuplexContextParts.push(onsetAnchor.annotation);
        }
        if (this.#vaultEnabled) {
          const episodicDigest =
            this.#fullDuplex.vault.buildStartupDigest({
              maxTurns: 6,
              maxChars: 1200,
            }) || this.#fullDuplex.restoredStartupDigest;
          if (episodicDigest.length > 0) {
            fullDuplexContextParts.push(
              `[Encrypted episodic timeline digest]\n${episodicDigest}`,
            );
          }
        }
      }
    }
    const baseSessionContext = verifyPreviousAction
      ? [
          "unverified_before_user_override: Check the fresh screen before acting. An earlier action may already have taken effect. Never repeat it blindly. Pause if the result cannot be verified.",
          history,
        ]
          .filter(Boolean)
          .join("\n")
      : history;
    const sessionContext =
      [baseSessionContext, ...fullDuplexContextParts]
        .filter((part): part is string => Boolean(part && part.length > 0))
        .join("\n") || undefined;
    if (request.aborted) return cancelled();
    let acquiredDriveLease: DesktopActuatorLease | undefined;
    if (
      !textOnlyFallback &&
      (effectiveMode === "drive" || effectiveMode === "background")
    ) {
      const turnLeaseId = `lease-skydive-${this.#sessionId}-${++this.#driveLeaseSeq}`;
      const acquireRes = this.#actuatorLeaseManager.acquire({
        owner: "skydive",
        leaseId: turnLeaseId,
        ttlMs: this.#actuatorLeaseTtlMs,
        preempt: this.#preemptActuatorLease,
      });
      if (!acquireRes.ok) {
        this.#reportActuatorError(request, "lease_preempted");
        return {
          turnId: `turn-lease-blocked-${Date.now()}`,
          ok: false,
          cancelledReason: "lease_preempted",
          error: `Desktop actuator lease held by ${acquireRes.holder?.owner ?? "another actuator"}`,
          errorCode: acquireRes.code,
          records: [],
          parseErrors: [],
        };
      }
      acquiredDriveLease = acquireRes.lease;
      this.#activeDriveLease = acquireRes.lease;
      this.#sendLeaseSnapshotToCompanion(acquireRes.lease);
      this.#startLeaseHeartbeat(acquireRes.lease);
    }

    this.#hostEvents.publish({
      kind: "turn.started",
      summary: `Started ${effectiveMode} turn`,
      metadata: {
        mode: effectiveMode,
        provenance: provenance ?? "planner",
      },
    });

    const sessionHistory =
      protectedTextOnly || memory ? undefined : this.#pruneSessionHistory();
    let turn: ReturnType<SessionMemory["beginTurn"]> | undefined;
    let result: TurnRunResult;
    let released = true;
    try {
      // A synchronous host event subscriber can stop the session.
      if (request.aborted) return cancelled();
      turn = memory?.beginTurn(prompt, taskId, options.fromEditor, recallOnly);
      this.#hasPendingTakeover = false;
      const gameMaxTurns =
        isPokeSurvivorTask(prompt) && effectiveMode !== "dry-run"
          ? Math.max(options.maxTurns ?? 0, 120)
          : options.maxTurns;
      if (useDualGear) {
        const dualGearStartMs = this.#nowMs();
        const goalResult = await this.#fullDuplex.runTask(prompt, {
          signal: request,
          source: options.fromSpeech ? "voice" : "typed",
        });
        this.#fullDuplexCounters.dualGearTurns += 1;
        result = this.#convertDualGearResult(goalResult, dualGearStartMs);
      } else {
        const trackThinkingMotion =
          !protectedTextOnly &&
          !this.#privacyHold &&
          !this.#fullDuplex.isClosed;
        if (trackThinkingMotion) {
          this.#fullDuplex.beginThinkingMotion();
        }
        try {
          result = await this.#planner.runTurn({
            userText: prompt,
            fromSpeech: options.fromSpeech,
            speechSeq:
              options.fromSpeech && effectiveMode === "drive"
                ? options.speechSeq
                : undefined,
            mode: effectiveMode,
            // Live sessions with durable storage always require native receipts.
            awaitCommandResults: requireReceipts ? true : undefined,
            coordinateSpace: this.#settings.coordinateSpace,
            requiresVision: verifyPreviousAction
              ? true
              : textOnlyFallback
                ? false
                : options.requiresVision,
            verifyPreviousAction,
            systemPrompt: effectiveSystemPrompt,
            answerOnly: textOnlyFallback,
            readScreen:
              observation === "guide" &&
              !asksOnlyForAnnotation(prompt) &&
              !textOnlyFallback,
            sessionContext,
            sessionHistory: sessionHistory?.length ? sessionHistory : undefined,
            provenance: verifyPreviousAction ? undefined : provenance,
            memoryTaskId: turn?.taskId,
            targetBundleId: textOnlyFallback
              ? undefined
              : options.targetBundleId,
            targetPid: textOnlyFallback ? undefined : options.targetPid,
            submittedMonotonicMs: textOnlyFallback
              ? undefined
              : options.submittedMonotonicMs,
            speechStoppedMonoMs: options.speechStoppedMonoMs,
            finalTranscriptMonoMs: options.finalTranscriptMonoMs,
            maxTurns: textOnlyFallback ? 1 : gameMaxTurns,
            settleTimeoutMs: options.settleTimeoutMs,
            enableLiveTyping:
              options.speechSeq !== undefined
                ? false
                : (options.enableLiveTyping ?? this.#enableLiveTyping),
            singleActionConfirmed:
              !verifyPreviousAction && singleActionConfirmed,
            preselectedAxCandidate: verifyPreviousAction
              ? undefined
              : options.preselectedAxCandidate,
            ...(verifyPreviousAction ? undefined : instant),
          });
        } finally {
          if (trackThinkingMotion) {
            this.#fullDuplex.endThinkingMotion();
          }
        }
        if (
          !protectedTextOnly &&
          !this.#privacyHold &&
          !this.#fullDuplex.isClosed
        ) {
          const replies = result.records.flatMap((r) =>
            r.executed &&
            (r.command.verb === "say" || r.command.verb === "answer") &&
            r.command.text
              ? [r.command.text]
              : [],
          );
          if (result.doneSummary) {
            replies.push(result.doneSummary);
          }
          const summary = [...new Set(replies)].join("\n").slice(-2048);
          this.#fullDuplex.recordExternalTurn(
            prompt,
            summary || undefined,
            options.fromSpeech ? "voice" : "typed",
          );
        }
      }
    } finally {
      if (
        acquiredDriveLease &&
        (acquiredDriveLease.epoch === this.#activeDriveLease?.epoch ||
          (!this.#activeDriveLease && this.#inputReservation))
      )
        released = await this.#finishDriveLease("completed");
    }
    if (!released && result.ok) {
      result = {
        ...result,
        ok: false,
        doneSummary: undefined,
        cancelledReason: "input_release_failed",
        error: "input_release_failed",
      };
      this.#reportActuatorError(request, "input_release_failed");
    }
    if (
      verifyPreviousAction &&
      result.ok &&
      !request.aborted &&
      !this.#privacyHold &&
      memory === this.#memory &&
      memory &&
      turn &&
      memory.currentTaskId === turn.taskId &&
      result.telemetry?.steps?.some(
        (step) => step.source === "model" && step.frameSeq > 0,
      )
    )
      memory.markOverrideObserved(override);
    if (!result.ok && result.error) {
      this.#lastError =
        protectedTextOnly || this.#privacyHold ? "privacy_pause" : result.error;
    } else {
      this.#lastError = undefined;
    }
    if (turn && memory) {
      memory.endTurn(
        turn,
        result.cancelledReason === "user_takeover" ||
          (this.#hasPendingTakeover && !result.ok)
          ? "paused_by_user"
          : result.cancelledReason === "shutdown"
            ? "appQuit"
            : result.cancelledReason
              ? "stopped"
              : result.ok
                ? "completed"
                : "incomplete",
        this.#privacyHold ? undefined : result.doneSummary,
      );
    } else if (!protectedTextOnly && !this.#privacyHold && !this.#storage)
      this.#recordSessionTurn(prompt, result);
    this.#hostEvents.publish({
      kind: result.ok ? "turn.completed" : "turn.failed",
      summary: result.ok ? "Turn completed" : "Turn failed",
      metadata: {
        turnId: result.turnId,
        ok: result.ok,
        mode: effectiveMode,
        actionsExecuted: result.records.filter((r) => r.executed).length,
        ...(result.cancelledReason
          ? { cancelledReason: result.cancelledReason }
          : {}),
      },
    });
    const stats = result.telemetry;
    const firstModelStep = stats?.steps?.find((s) => s.source === "model");
    const firstAckStep = stats?.steps?.find((s) => s.firstAckMs !== undefined);
    this.#logger.info("skydive.turn_finished", {
      ok: result.ok,
      clock_domain: stats?.clockDomain,
      cancelled: result.cancelledReason !== undefined,
      turns: stats?.turnsUsed,
      first_delta_ms: stats?.firstOutputMs,
      raw_first_delta_ms: firstModelStep?.rawFirstDeltaMs,
      first_action_ms: stats?.ttfaMs,
      first_receipt_ms: firstAckStep?.firstAckMs,
      first_correct_command_ms: stats?.firstCorrectCommandMs,
      page_hit_ms: stats?.pageHitMs,
      ui_effect_confirmed_ms: stats?.uiEffectConfirmedMs,
      frame_age_at_dispatch_ms: stats?.frameAgeAtDispatchMs,
      frame_age_clock_domain: stats?.frameAgeClockDomain,
      speech_stopped_mono_ms: stats?.speechStoppedMonoMs,
      final_transcript_mono_ms: stats?.finalTranscriptMonoMs,
      plan_start_mono_ms: stats?.planStartMonoMs,
      screen_ready_mono_ms: stats?.screenReadyMonoMs,
      model_first_chunk_mono_ms: stats?.modelFirstChunkMonoMs,
      candidate_selected_mono_ms: stats?.candidateSelectedMonoMs,
      native_dispatch_mono_ms: stats?.nativeDispatchMonoMs,
      receipt_mono_ms: stats?.receiptMonoMs,
      ui_effect_confirmed_mono_ms: stats?.uiEffectConfirmedMonoMs,
      launch_timeout_classification: stats?.launchTimeoutClassification,
      refresh_frame_only: stats?.refreshFrameOnly,
      connection_cold: stats?.connectionCold,
      total_ms: stats?.totalMs,
      parse_errors: stats?.parseErrorCount,
      empty_action_count: stats?.emptyActionCount,
      validation_retry_count: stats?.validationRetryCount,
      input_tokens: stats?.inputTokensReported ? stats.inputTokens : undefined,
      cached_input_tokens: stats?.cachedInputTokens,
      cache_hit_ratio:
        stats?.inputTokensReported &&
        stats.inputTokens > 0 &&
        stats.cachedInputTokens !== undefined &&
        stats.cachedInputTokens <= stats.inputTokens
          ? stats.cachedInputTokens / stats.inputTokens
          : undefined,
      compaction_window_index: stats?.compactionWindowIndex,
      compactions: stats?.compactions,
      long_memory_bytes: stats?.steps?.some((s) => s.source === "model")
        ? (context?.longMemoryBytes ?? 0)
        : 0,
      side_effect_epoch: stats?.sideEffectEpoch,
      full_duplex: this.getFullDuplexRuntimeSnapshot(),
      commands: result.records.flatMap(({ commandResult: receipt }) => {
        if (
          !receipt ||
          receipt.received_monotonic_ms === undefined ||
          receipt.started_monotonic_ms === undefined ||
          receipt.completed_monotonic_ms === undefined
        )
          return [];
        return [
          {
            clock_domain: "companion_monotonic_ms" as const,
            started_monotonic_ms: receipt.started_monotonic_ms,
            completed_monotonic_ms: receipt.completed_monotonic_ms,
            queue_ms:
              receipt.started_monotonic_ms - receipt.received_monotonic_ms,
            execution_ms:
              receipt.completed_monotonic_ms - receipt.started_monotonic_ms,
          },
        ];
      }),
      steps: stats?.steps?.map((step) => ({
        source: step.source,
        clock_domain: step.clockDomain,
        follow_limit: step.followLimit,
        label_read_ms: step.labelReadMs,
        action_frame: step.actionFrameSeq,
        screen_unchanged_after_action: step.screenUnchangedAfterAction,
        unchanged_steps: step.unchangedSteps,
        alternative_required: step.alternativeRequired,
        frame: step.frameSeq,
        ax_frame: step.axFrameSeq,
        replaced_by_frame: step.replacedByFrameSeq,
        input_ready_ms: step.inputReadyMs,
        delta_ms: step.firstDeltaMs,
        finish_reason: step.finishReason,
        raw_response_present: step.rawResponsePresent,
        raw_first_delta_ms: step.rawFirstDeltaMs,
        reasoning_extraction_count: step.reasoningExtractionCount,
        delta_count: step.deltaCount,
        max_delta_gap_ms: step.maxDeltaGapMs,
        capture_to_queue_ms: step.captureToQueueMs,
        line_ms: step.firstLineMs,
        dispatch_ms: step.firstDispatchMs,
        receipt_ms: step.firstAckMs,
        model_ms: step.modelMs,
        settle_ms: step.settleMs,
        ax_wait_ms: step.axWaitMs,
        capture_after_action_ms: step.captureAfterAckMs,
        screen_ready_mono_ms: step.screenReadyMonoMs,
        model_first_chunk_mono_ms: step.modelFirstChunkMonoMs,
        candidate_selected_mono_ms: step.candidateSelectedMonoMs,
        native_dispatch_mono_ms: step.nativeDispatchMonoMs,
        receipt_mono_ms: step.receiptMonoMs,
        ui_effect_confirmed_mono_ms: step.uiEffectConfirmedMonoMs,
        companion_clock_domain: step.companionClockDomain,
        companion_started_mono_ms: step.companionStartedMonoMs,
        companion_completed_mono_ms: step.companionCompletedMonoMs,
        frame_age_at_dispatch_ms: step.frameAgeAtDispatchMs,
        frame_age_clock_domain: step.frameAgeClockDomain,
        launch_timeout_classification: step.launchTimeoutClassification,
        refresh_frame_only: step.refreshFrameOnly,
        connection_cold: step.connectionCold,
      })),
    });
    if (result.ok && this.#launcher.visible) this.#prepareModel();
    if (!this.#launcher.visible) {
      this.#armIdleHibernateIfEligible("idle_timeout_after_turn");
    }
    this.#emitStatus();
    return result;
  }

  async runDryRunCheck(
    prompt = "Run dry-run diagnostic check",
    options: { silent?: boolean } = {},
  ): Promise<{
    readonly ok: boolean;
    readonly commands: readonly string[];
    readonly error?: string;
  }> {
    const fake = new FakeModelAdapter({
      scriptedLines: [
        'say "Dry-run check active."',
        "move 400 300",
        "click 400 300 left",
        'done "Dry-run check complete"',
      ],
    });
    // Diagnostics must not rotate the live adapter, write to a task, or inject input.
    const composition = new MultiDisplayComposition();
    const diagnostic = new PlannerLoop({
      model: fake,
      composition,
      frameRing: new FrameRing(1),
      fence: new DisplayFrameFence(composition),
      safetyGate: new GuardianClassifier(),
      sink: {
        sendLabelUpdated() {},
        sendSafetyStarted() {},
        sendSafetyFinished() {},
        sendConfirmRequest() {},
        sendCommands: () => true,
        sendSay: (text, speak) => {
          if (!options.silent && !this.#planner.isRunning)
            this.#dispatchSay(text, speak);
        },
        sendInkClear() {},
        sendInkDraw() {},
      },
    });
    const result = await diagnostic.runTurn({
      userText: prompt,
      mode: "dry-run",
      coordinateSpace: this.#settings.coordinateSpace,
      requiresVision: false,
      maxTurns: 1,
      awaitCommandResults: false,
    });
    return {
      ok: result.ok,
      commands: result.records.map((r) => r.command.line),
      error: result.error,
    };
  }

  #formatVoiceErrorLabel(code: string): string {
    switch (code) {
      case "voice_hold_too_long":
        return "Recording cancelled after two minutes. Try a shorter request.";
      case "voice_request_too_long":
        return "Request too long. Nothing submitted. Try a shorter request.";
      case "xai_missing_api_key":
        return "Add an xAI API key in Linger Voice settings";
      case "openai_missing_api_key":
        return "Add an OpenAI API key in Linger Voice settings";
      case "gemini_missing_api_key":
        return "Add a Google Gemini API key in Linger Voice settings";
      case "xai_http_401":
      case "xai_http_403":
        return "xAI voice key was rejected";
      case "xai_connect_timeout":
      case "xai_connect_failed":
      case "xai_session_timeout":
        return "Could not reach xAI Live Voice";
      case "local_voice_sidecar_unavailable":
        return "Local speech is unavailable. Check Voice settings.";
      case "local_voice_transcription_failed":
        return "Local transcription failed. Check Voice settings and try again.";
      case "ptt_stt_unconfigured":
        return "Configure a speech provider in Voice settings";
      default:
        return "Voice connection error";
    }
  }

  #prepareModel(): void {
    if (
      this.#connectionWarmupEnabled === false ||
      !this.#enabled ||
      this.#retiring ||
      this.#changingBackend ||
      this.#privacyHold ||
      this.#planner.isRunning
    )
      return;
    const model = this.#planner.getModelAdapter();
    model.prepare?.({
      mode: this.#settings.mode,
      coordinateSpace: resolveEffectiveCoordinateSpace(
        this.#settings.coordinateSpace,
        model.provider,
        model.model,
      ),
      systemPrompt: this.#settings.systemPrompt || undefined,
    });
  }

  #currentQuietPeriods(): SkydiveQuietPeriods {
    return {
      pointer_ms: this.#settings.pointerQuietPeriodMs,
      keyboard_ms: this.#settings.keyboardQuietPeriodMs,
      click_ms: this.#settings.clickQuietPeriodMs,
    };
  }

  #wrapWithFailover(primary: ModelAdapter): ModelAdapter {
    if (
      this.#fallbackModelAdapters.length === 0 ||
      primary instanceof FailoverModelAdapter
    ) {
      return primary;
    }
    let current =
      this.#fallbackModelAdapters[this.#fallbackModelAdapters.length - 1]!;
    for (let i = this.#fallbackModelAdapters.length - 2; i >= 0; i -= 1) {
      const candidate = this.#fallbackModelAdapters[i]!;
      current = new FailoverModelAdapter({
        primary: candidate,
        fallback: current,
        onFailover: (reason, event) => {
          this.#fullDuplexCounters.failoverSwitches += 1;
          this.#logger.warn("skydive.full_duplex.failover", {
            reason,
            from: event.fromAdapterId,
            to: event.toAdapterId,
            failover_switches: this.#fullDuplexCounters.failoverSwitches,
          });
        },
      });
    }
    return new FailoverModelAdapter({
      primary,
      fallback: current,
      onFailover: (reason, event) => {
        this.#fullDuplexCounters.failoverSwitches += 1;
        this.#logger.warn("skydive.full_duplex.failover", {
          reason,
          from: event.fromAdapterId,
          to: event.toAdapterId,
          failover_switches: this.#fullDuplexCounters.failoverSwitches,
        });
      },
    });
  }

  #extractLatestDualGearJpeg(
    messages: readonly DualGearLedgerMessage[],
  ): Uint8Array | undefined {
    for (let i = messages.length - 1; i >= 0; i -= 1) {
      const imgs = messages[i]?.images;
      const lastImg = imgs?.[imgs.length - 1];
      if (lastImg?.base64Data) {
        return Buffer.from(lastImg.base64Data, "base64");
      }
    }
    return this.#frameRing.latestComplete()?.jpeg;
  }

  #createDefaultDualGearDriver(): DualGearModelDriver {
    return {
      streamReflex: async function* (
        this: SkydiveEngine,
        messages: readonly DualGearLedgerMessage[],
        signal: AbortSignal,
      ): AsyncIterable<string> {
        const adapter = this.#planner.getModelAdapter();
        const lastUser = [...messages]
          .reverse()
          .find((m) => m.role === "user")?.text;
        const systemPrompt = messages.find((m) => m.role === "system")?.text;
        const frameJpeg = this.#extractLatestDualGearJpeg(messages);
        for await (const chunk of adapter.planStream(
          {
            turnId: randomUUID(),
            userText: lastUser ?? "",
            mode: this.#settings.mode,
            coordinateSpace: resolveEffectiveCoordinateSpace(
              this.#settings.coordinateSpace,
              adapter.provider,
              adapter.model,
            ),
            ...(frameJpeg ? { frameJpeg } : {}),
            requiresVision: Boolean(frameJpeg),
            maxOutputTokens: this.#tuning.actionMaxTokens,
            enableThinking: this.#tuning.reflexEnableThinking,
            reasoningEffort: this.#tuning.reflexReasoningEffort,
            systemPrompt,
            taskSignal: signal,
          },
          signal,
        )) {
          yield chunk;
        }
      }.bind(this),
      evaluateArbiter: async (messages, signal) => {
        const adapter = this.#planner.getModelAdapter();
        const lastUser = [...messages]
          .reverse()
          .find((m) => m.role === "user")?.text;
        const systemPrompt = messages.find((m) => m.role === "system")?.text;
        const frameJpeg = this.#extractLatestDualGearJpeg(messages);
        let content = "";
        for await (const chunk of adapter.planStream(
          {
            turnId: randomUUID(),
            userText: lastUser ?? "",
            mode: this.#settings.mode,
            coordinateSpace: resolveEffectiveCoordinateSpace(
              this.#settings.coordinateSpace,
              adapter.provider,
              adapter.model,
            ),
            ...(frameJpeg ? { frameJpeg } : {}),
            requiresVision: Boolean(frameJpeg),
            maxOutputTokens: this.#tuning.reflectMaxTokens,
            enableThinking: this.#tuning.arbiterEnableThinking,
            reasoningEffort: this.#tuning.arbiterReasoningEffort,
            systemPrompt,
            taskSignal: signal,
          },
          signal,
        )) {
          content += chunk;
        }
        return { content };
      },
    };
  }

  #createDualGearExecutor(): DualGearActionExecutor {
    return {
      execute: async (command: ReflexCommand) => {
        if (this.#privacyHold || this.#screenSuspended || this.#retiring) {
          return { ok: false, error: "privacy_pause" };
        }
        if (command.kind === "reply") {
          const text = command.text ?? "";
          if (text) {
            this.#dispatchSay(text, false);
          }
          return { ok: true };
        }
        if (command.kind === "control") {
          return { ok: true };
        }
        if (this.#server.isClientConnected && this.#settings.mode !== "guide") {
          let leaseEpoch: number | undefined;
          if (
            this.#settings.mode === "drive" ||
            this.#settings.mode === "background"
          ) {
            const active = this.#activeDriveLease;
            const valid =
              active &&
              this.#actuatorLeaseManager.validateEpoch(
                "skydive",
                active.epoch,
              );
            if (!valid?.ok || valid.lease.leaseId !== active?.leaseId) {
              return { ok: false, error: "stale_lease_epoch" };
            }
            leaseEpoch = valid.lease.epoch;
          }
          const adapter = this.#planner.getModelAdapter();
          const mapped = this.#mapReflexCommandToParsed(command);
          const sent = this.#server.sendJson("computer.commands", {
            cmd_id: randomUUID(),
            mode: this.#settings.mode,
            frame_seq: this.#composition.frameSeq,
            frame_gen: this.#composition.frameGen,
            coordinate_space: resolveEffectiveCoordinateSpace(
              this.#settings.coordinateSpace,
              adapter.provider,
              adapter.model,
            ),
            ...(leaseEpoch !== undefined ? { lease_epoch: leaseEpoch } : {}),
            cmds: [
              {
                line: command.rawLine,
                verb: mapped.verb,
                args: [...command.args],
                ...(command.text !== undefined ? { text: command.text } : {}),
                ...(command.button !== undefined
                  ? { button: command.button }
                  : {}),
                ...(command.keys !== undefined
                  ? { keys: [...command.keys] }
                  : {}),
              },
            ],
          });
          return sent
            ? { ok: true }
            : { ok: false, error: "companion_send_failed" };
        }
        return {
          ok: true,
          detail:
            this.#settings.mode === "dry-run"
              ? "dry_run_simulated"
              : "local_simulated",
        };
      },
      releaseHeldInputs: () => {
        if (
          this.#server.isClientConnected &&
          (this.#settings.mode === "drive" ||
            this.#settings.mode === "background")
        ) {
          const epoch =
            this.#inputReservation?.epoch ?? this.#activeDriveLease?.epoch;
          this.#server.sendJson("computer.commands", {
            cmd_id: randomUUID(),
            mode: this.#settings.mode,
            frame_seq: this.#composition.frameSeq,
            frame_gen: this.#composition.frameGen,
            ...(epoch !== undefined ? { lease_epoch: epoch } : {}),
            cmds: [{ line: "release all", verb: "release", args: ["all"] }],
          });
        }
      },
      observe: async () => {
        const latest = this.#frameRing.latestComplete();
        if (!latest) {
          return {
            text: `Active app: ${this.#composition.frontmostApp ?? "Desktop"}`,
          };
        }
        const base64Data = Buffer.from(
          latest.jpeg.buffer,
          latest.jpeg.byteOffset,
          latest.jpeg.byteLength,
        ).toString("base64");
        return {
          text: `Active app: ${latest.meta.frontmost_app ?? this.#composition.frontmostApp ?? "Desktop"} (${latest.meta.width}x${latest.meta.height}, seq=${String(latest.seq)})`,
          images: [
            {
              mimeType: "image/jpeg",
              base64Data,
              label: `seq#${String(latest.seq)}`,
            },
          ],
        };
      },
    };
  }

  #mapReflexCommandToParsed(command: ReflexCommand): ParsedCommand {
    let verb: SkydiveVerb;
    let category: ParsedCommandCategory = "acting";
    switch (command.verb) {
      case "double_click":
        verb = "double";
        break;
      case "right_click":
        verb = "click";
        break;
      case "hotkey":
        verb = "press";
        break;
      case "open_app":
      case "open_url":
        verb = "open";
        break;
      case "pen":
      case "marker":
      case "stroke":
        verb = "ink";
        category = "guide";
        break;
      case "overlay_circle":
      case "circle":
        verb = "circle";
        category = "guide";
        break;
      case "overlay_ellipse":
      case "ellipse":
        verb = "arc";
        category = "guide";
        break;
      case "label":
      case "caption":
        verb = "label";
        category = "guide";
        break;
      case "clear":
        verb = "clear";
        category = "guide";
        break;
      case "say":
        verb = "say";
        category = "meta";
        break;
      case "done":
        verb = "done";
        category = "meta";
        break;
      case "move":
      case "click":
      case "drag":
      case "scroll":
      case "type":
      case "press":
      case "hold":
      case "release":
      case "wait":
        verb = command.verb;
        break;
      default:
        verb = "note";
        category = "meta";
        break;
    }
    return {
      line: command.rawLine,
      verb,
      category,
      args: [...command.args],
      ...(command.text !== undefined ? { text: command.text } : {}),
    };
  }

  #convertDualGearResult(
    goalResult: DualGearTaskResult,
    startedAtMs: number,
  ): TurnRunResult {
    const records: ExecutedCommandRecord[] = goalResult.executedActions.map(
      (entry) => ({
        cmdId: randomUUID(),
        command: this.#mapReflexCommandToParsed(entry.command),
        verdict: {
          outcome: entry.result.ok ? "allow" : "block",
          risk: 0,
          rule:
            entry.command.kind === "gui" ? "rule4_fast_decider" : "non_acting",
          reason: entry.result.ok
            ? "Executed via DualGearCoordinator"
            : (entry.result.error ?? "DualGear action failed"),
        },
        executed: entry.result.ok,
      }),
    );
    const doneSummary =
      goalResult.utterance ??
      (goalResult.milestones.length > 0
        ? goalResult.milestones.join("; ")
        : undefined);
    return {
      turnId: randomUUID(),
      ok: goalResult.status === "complete",
      ...(goalResult.status === "aborted"
        ? { cancelledReason: "superseded_by_new_turn" }
        : {}),
      ...(goalResult.error ? { error: goalResult.error } : {}),
      ...(doneSummary ? { doneSummary } : {}),
      records,
      parseErrors: [],
      telemetry: {
        turnsUsed: Math.max(1, goalResult.totalSteps),
        totalMs: Math.max(0, this.#nowMs() - startedAtMs),
        inputTokens: 0,
        outputTokens: 0,
        parseErrorCount: 0,
        emptyActionCount: 0,
        validationRetryCount: 0,
      },
    };
  }

  #ingestFrameToFullDuplex(completeFrame: CompleteFrame): void {
    if (this.#retiring || this.#fullDuplex.isClosed) return;
    if (completeFrame.seq === this.#lastIngestedFullDuplexSeq) return;
    this.#lastIngestedFullDuplexSeq = completeFrame.seq;

    const capturedFrame: CapturedFrame = {
      seq: completeFrame.seq,
      bytes: completeFrame.jpeg,
      width: completeFrame.meta.width,
      height: completeFrame.meta.height,
      timestampMs: this.#fullDuplexNowMs(),
      mimeType: "image/jpeg",
    };
    const privacyContext: DesktopPrivacyContext = {
      bundleId:
        completeFrame.meta.frontmost_bundle_id ??
        completeFrame.meta.capture_bundle_id ??
        this.#composition.frontmostBundleId,
      processName:
        completeFrame.meta.frontmost_app ?? this.#composition.frontmostApp,
      hasSecureTextField: Boolean(
        completeFrame.meta.secure_input || this.#composition.secureInput,
      ),
    };
    const label =
      completeFrame.meta.frontmost_app ??
      completeFrame.meta.frontmost_bundle_id ??
      "screen";
    const ingested = this.#fullDuplex.ingestFrame(
      capturedFrame,
      privacyContext,
      label,
    );
    this.#fullDuplexCounters.framesIngested += 1;
    if (ingested.deduped) {
      this.#fullDuplexCounters.framesDeduped += 1;
    }
    if (ingested.motionRecorded) {
      this.#fullDuplexCounters.motionSamplesRecorded += 1;
    }
  }

  #runFullDuplexSpeculative(text: string, gen: number): void {
    if (this.#retiring || this.#privacyHold || this.#fullDuplex.isClosed) {
      return;
    }
    void this.#fullDuplex.onPartialTranscript(text).then(
      (outcome) => {
        if (
          outcome.status === "executed_tier0" ||
          outcome.status === "paused" ||
          outcome.status === "probed" ||
          outcome.status === "queued_pending" ||
          outcome.status === "no_probe"
        ) {
          this.#fullDuplexCounters.speculativePrefetches += 1;
        }
        if (outcome.status !== "filtered_noise") {
          this.#logger.info("skydive.full_duplex.speculative", {
            gen,
            status: outcome.status,
            action_verb: outcome.action?.verb,
            speculative_prefetches:
              this.#fullDuplexCounters.speculativePrefetches,
          });
        }
      },
      () => undefined,
    );
  }

  #buildModelFromSettings(settings: SkydiveSettingsState): ModelAdapter {
    let adapter: ModelAdapter;
    if (this.#modelConfigResolver) {
      const resolved = this.#modelConfigResolver(settings);
      adapter = createModelAdapter({
        ...resolved,
        connectionWarmupEnabled:
          resolved.connectionWarmupEnabled ??
          (this.#connectionWarmupEnabled === true ? true : undefined),
      });
    } else if (settings.provider === "fake") {
      adapter = new FakeModelAdapter({
        model: settings.modelName,
        supportsVision: settings.supportsVision,
      });
    } else {
      adapter = createModelAdapter({
        provider: settings.provider,
        model: settings.modelName,
        baseUrl: settings.baseUrl || undefined,
        supportsVision: settings.supportsVision,
        connectionWarmupEnabled:
          this.#connectionWarmupEnabled === true ? true : undefined,
      });
    }
    return this.#wrapWithFailover(adapter);
  }

  #wireServerEvents(): void {
    this.#server.on("authenticated", (auth: AuthData) => {
      if (this.#retiring) {
        this.#server.sendJson("session.stop", { reason: "shutdown" });
        return;
      }
      this.#companionConnected = true;
      this.#captureFramesClosed = false;
      this.#nativeSpeechSeq = undefined;
      this.#localSpeechTarget = undefined;
      this.#latestNativeOnset = -1;
      this.#lastIngestedFullDuplexSeq = -1;
      this.#companionCapabilities = new Set(auth.capabilities ?? []);
      this.#negotiatedCapabilities = negotiateSkydiveCapabilities(
        DEFAULT_HOST_CAPABILITIES,
        auth.capabilities,
      );
      this.#companionMicState = "off";
      this.#companionPlaybackGen = 0;
      this.#companionAecFullDuplex = false;
      this.#capturePowerEpoch += 1;
      this.#lastCompanionCaptureGeneration = -1;
      this.#flushCaptureStateWaiters(undefined);
      this.#companionCaptureState = undefined;
      this.#capturePowerState = "active";
      this.#clearIdleHibernateTimer();
      this.#clearPlaybackEchoState();
      this.#audioOutputRoute = "speaker";
      this.#sessionId = randomUUID();
      if (
        this.#companionCapabilities.has("mic_control") ||
        this.#companionCapabilities.has("voice.host_mic_reservation")
      )
        this.#nativeMicOwners.add(this.#sessionId);
      this.#launcher = { visible: false, working: false, returning: false };
      this.#lastError = undefined;
      this.#server.sendJson("session.created", {
        session_id: this.#sessionId,
        host_mic_reservation_id: this.#hostMic?.id,
        exclusion_epoch: this.#exclusionEpoch,
        mode: this.#settings.mode,
        launcher_shortcut: this.#settings.launcherShortcut,
        protocol_version: SKYDIVE_PROTOCOL_VERSION,
        protocol_minor: SKYDIVE_PROTOCOL_MINOR_VERSION,
        visible: false,
        voice_stt_mode: this.#resolvedVoiceSttMode(),
        capabilities: [
          ...new Set([
            "vision",
            "ax",
            "ink",
            "confirm",
            "safety_guardian_v1",
            "click_pacing_v1",
            "audio_pcm16_24k",
            "settings",
            "permissions",
            "mic_control",
            "turn_cancel",
            ...DEFAULT_HOST_CAPABILITIES,
          ]),
        ],
        negotiated_capabilities: this.#negotiatedCapabilities.negotiated,
        protected_bundle_ids: PROTECTED_MAC_BUNDLE_IDS,
        frame_rate: this.#settings.displayFrameRate,
        shows_cursor: this.#settings.compositeVideoCursor,
        single_display: this.#settings.singleDisplay,
        quiet_periods: this.#currentQuietPeriods(),
        pointer_speed_mode: this.#settings.pointerSpeedMode,
        enable_private_spi: this.#settings.enablePrivateSPI,
        send_system_audio: this.#settings.sendSystemAudio,
        ...(this.#excludedWindowIds.length > 0
          ? { excluded_window_ids: this.#excludedWindowIds }
          : {}),
      });
      this.#syncLauncherHistory();
      const currentLease = this.#actuatorLeaseManager.currentSnapshot();
      if (currentLease) {
        this.#sendLeaseSnapshotToCompanion(currentLease);
      }
      this.#server.sendJson("permissions.get", {});
      if (this.#negotiatedCapabilities.supportsCaptureIdleHibernate) {
        if (
          this.#windowShareCaptureActive &&
          !this.#launcher.visible &&
          !this.#planner.isRunning
        ) {
          void this.drainAndHibernateCapture("window_share_active");
        } else {
          this.#server.sendJson("capture.power", {
            state: "active",
            reason: "session_authenticated",
          });
        }
      }
      // Authentication and reconnection create a hidden session. Only an
      // explicit open may restore the user's listening preference.
      this.#prepareModel();
      this.emit("companionAuthenticated", auth);
      this.#emitStatus();
    });

    this.#server.on("disconnected", () => {
      this.#hostMic?.finish?.(false);
      this.#dispatchDeadlines.clear();
      this.#companionConnected = false;
      this.#companionCapabilities.clear();
      this.#negotiatedCapabilities = negotiateSkydiveCapabilities(
        DEFAULT_HOST_CAPABILITIES,
        [],
      );
      this.#companionMicState = "off";
      this.#companionPlaybackGen = 0;
      this.#companionAecFullDuplex = false;
      this.#companionCaptureState = undefined;
      this.#lastCompanionCaptureGeneration = -1;
      this.#capturePowerState = "active";
      this.#clearIdleHibernateTimer();
      this.#capturePowerEpoch += 1;
      this.#flushCaptureStateWaiters(undefined);
      this.#clearPlaybackEchoState();
      this.#audioOutputRoute = "speaker";
      this.#launcher = { visible: false, working: false, returning: false };
      this.#discardVoiceInput();
      this.#releaseSpeechHold();
      this.#abortStreamingTts();
      this.#voice.resetSession();
      this.#planner.cancelActiveTurn("companion_disconnected");
      void this.#finishDriveLease("ipc_disconnected");
      this.#composition.reset();
      if (this.#privacyHold)
        this.#privacyHold = { reason: this.#privacyHold.reason, afterSeq: -1 };
      this.#planner.getModelAdapter().release?.();
      this.#frameRing.clearSensitive();
      this.#emitStatus();
    });

    this.#server.on("message", (msg: CompanionToHostMessage) => {
      // During teardown accept final receipts only, never new work from
      // the departing account, even while the voice connection drains.
      if (this.#retiring && msg.type !== "computer.command.results") return;
      this.#handleCompanionMessage(msg);
    });

    this.#server.on("binary", (frame: SkydiveBinaryFrame) => {
      if (!this.#retiring) this.#handleBinaryFrame(frame);
    });
  }

  #privacyPause(): TurnRunResult {
    const reason = this.#privacyHold?.reason ?? "protected_app";
    const label =
      reason === "secure_input"
        ? "Move focus out of the password field to continue."
        : "Switch away from the protected app to continue.";
    this.#server.sendJson("computer.label.updated", { state: "paused", label });
    return {
      turnId: randomUUID(),
      ok: false,
      cancelledReason: reason,
      error: label,
      records: [],
      parseErrors: [],
    };
  }

  #advanceInput(): AbortSignal {
    this.#localSpeechTarget = undefined;
    this.#nativeSpeechSeq = undefined;
    this.#pendingVoiceDecision = undefined;
    this.#latestInput.abort();
    if (
      !this.#retiring &&
      (!this.#privacyHold || this.#privacyHold.textOnlySafe)
    )
      this.#latestInput = new AbortController();
    return this.#latestInput.signal;
  }

  #archiveSettledOverrides(): void {
    if (this.#privacyHold || !this.#memory?.hasPendingActions()) return;
    // Expiry ends the live wait. It never establishes a negative receipt.
    const now = performance.now();
    for (const [id, deadline] of this.#dispatchDeadlines)
      if (deadline <= now) this.#dispatchDeadlines.delete(id);
    if (this.#dispatchDeadlines.size === 0)
      this.#memory.archiveUnverifiedActions();
  }

  #waitForDispatchedInput(signal: AbortSignal): Promise<void> {
    const until = Math.max(...this.#dispatchDeadlines.values());
    if (signal.aborted || until <= performance.now()) return Promise.resolve();
    this.#server.sendJson("computer.label.updated", {
      state: "working",
      label: "Checking previous action",
    });
    return new Promise((resolve) => {
      let timeout: ReturnType<typeof setTimeout>;
      const finish = () => {
        clearTimeout(timeout);
        this.off("commandResult", check);
        signal.removeEventListener("abort", finish);
        resolve();
      };
      const check = () => {
        // A receipt may remove the longest deadline. Always consult the
        // remaining live actions, including after an early timer wake-up.
        const left =
          Math.max(...this.#dispatchDeadlines.values()) - performance.now();
        if (signal.aborted || left <= 0) return finish();
        clearTimeout(timeout);
        timeout = setTimeout(check, Math.ceil(left));
      };
      this.on("commandResult", check);
      signal.addEventListener("abort", finish, { once: true });
      check();
    });
  }

  #discardVoiceInput(): void {
    this.#advanceInput();
    this.#cancelSpeculativeRoute();
    this.#voiceRouter.reset();
  }

  #backendBusy(): TurnRunResult {
    return {
      turnId: randomUUID(),
      ok: false,
      error: "backend_busy",
      records: [],
      parseErrors: [],
    };
  }

  /** Closing a microphone invalidates unsubmitted speech, not a typed or
   * already accepted turn. An unresolved interruption must not let actions resume. */
  #cancelUnsubmittedVoice(): void {
    this.#localSpeechTarget = undefined;
    if (this.#pendingVoiceDecision === this.#latestInput.signal)
      this.#advanceInput();
    this.#cancelSpeculativeRoute();
    this.#voiceRouter.reset();
    if (this.#planner.isHeld) {
      this.#cancelTurnWithCompanion("user_barge_in");
      this.#releaseSpeechHold();
    }
  }

  #holdForPrivacy(
    reason: "secure_input" | "protected_app",
    afterMs?: number,
    afterSeq = this.#composition.frameSeq,
  ): void {
    const first = !this.#privacyHold || this.#privacyHold.textOnlySafe;
    this.#privacyHold = {
      reason,
      afterSeq: Math.max(
        afterSeq,
        this.#composition.frameSeq,
        this.#privacyHold?.afterSeq ?? -1,
      ),
      afterMs:
        afterMs === undefined
          ? this.#privacyHold?.afterMs
          : Math.max(afterMs, this.#privacyHold?.afterMs ?? 0),
    };
    this.#memory?.setPrivacyHold(true);
    this.#planner.resetTaskContext();
    this.#frameRing.clearSensitive();
    if (!first) return;
    this.#discardVoiceInput();
    this.#cancelTurnWithCompanion(reason);
    this.#releaseSpeechHold();
    this.#abortStreamingTts();
    this.#clearPlaybackEchoState();
    this.#voice.resetSession();
    this.#server.sendJson("audio.clear", { reason: "stop" });
  }

  // Native sends metadata first. After a filter change, an already-buffered
  // image or AX table must never be visible without its matching current meta.
  #acceptsCapturePart(seq: number): boolean {
    if (this.#captureFramesClosed) return false;
    if (!this.#exclusionEpoch && !this.#excludedWindowIds.length) return true;
    return this.#frameRing
      .snapshot()
      .some(
        (entry) =>
          entry.seq === seq &&
          entry.meta?.exclusion_epoch === this.#exclusionEpoch,
      );
  }

  #handleBinaryFrame(frame: SkydiveBinaryFrame): void {
    if (
      frame.kind !== BINARY_KIND_MIC_PCM16 &&
      !this.#acceptsCapturePart(frame.seq)
    )
      return;
    if (this.#screenSuspended && frame.kind !== BINARY_KIND_MIC_PCM16) return;
    if (this.#privacyHold) {
      if (
        frame.kind !== BINARY_KIND_JPEG ||
        !frame.payload.length ||
        frame.seq !== this.#privacyHold.candidate
      )
        return;
      if (
        isProtectedBundleId(this.#composition.frontmostBundleId) ||
        this.#composition.secureInput
      )
        return;
      this.#privacyHold = undefined;
      this.#memory?.setPrivacyHold(false);
      if (this.#saveSafetySettingsOnResume) {
        this.#memory?.saveSettings(this.#settings);
        this.#saveSafetySettingsOnResume = false;
      }
      if (this.#latestInput.signal.aborted)
        this.#latestInput = new AbortController();
    }
    if (frame.kind === BINARY_KIND_JPEG) {
      if (
        isProtectedBundleId(this.#composition.frontmostBundleId) ||
        this.#composition.secureInput
      ) {
        this.#frameRing.clearSensitive();
        return;
      }
      this.#frameRing.pushJpeg(
        frame.seq,
        frame.ts,
        frame.payload,
        this.#composition.frameGen,
      );
      const completed = this.#frameRing.latestComplete(
        (f) => f.seq === frame.seq,
      );
      if (completed) {
        this.#ingestFrameToFullDuplex(completed);
      }
      this.emit("frame", frame);
    } else if (frame.kind === BINARY_KIND_ROI_JPEG) {
      if (
        isProtectedBundleId(this.#composition.frontmostBundleId) ||
        this.#composition.secureInput
      ) {
        this.#frameRing.clearSensitive();
        return;
      }
      this.#frameRing.pushRoiJpeg(
        frame.seq,
        frame.ts,
        frame.payload,
        this.#composition.frameGen,
      );
    } else if (frame.kind === BINARY_KIND_MIC_PCM16) {
      if (this.#micSuppressed()) return;
      this.#voice.handleMicPcm16(frame.payload, frame.seq);
      this.emit("micAudio", frame);
    }
  }

  #handleCompanionMessage(msg: CompanionToHostMessage): void {
    switch (msg.type) {
      case "media.frame.meta": {
        if (this.#screenSuspended || this.#captureFramesClosed) return;
        if (
          (this.#exclusionEpoch ||
            this.#excludedWindowIds.length ||
            msg.data.exclusion_epoch !== undefined) &&
          msg.data.exclusion_epoch !== this.#exclusionEpoch
        )
          return;
        if (
          msg.data.secure_input ||
          isProtectedBundleId(msg.data.frontmost_bundle_id) ||
          isProtectedBundleId(msg.data.capture_bundle_id)
        ) {
          const reason = msg.data.secure_input
            ? "secure_input"
            : "protected_app";
          this.#holdForPrivacy(
            reason,
            msg.data.capture_monotonic_ms,
            msg.data.seq,
          );
          this.#planner.cancelActiveTurn(reason);
          return;
        }
        if (this.#privacyHold) {
          const hold = this.#privacyHold;
          if (
            msg.data.seq <= Math.max(hold.afterSeq, hold.candidate ?? -1) ||
            msg.data.tile_budget_tier === "inspect" ||
            (hold.afterMs !== undefined &&
              (msg.data.capture_monotonic_ms ?? -1) <= hold.afterMs)
          )
            return;
          hold.candidate = msg.data.seq;
        }
        const ownerChanged =
          this.#composition.capturePid !== msg.data.capture_pid ||
          this.#composition.frontmostBundleId !== msg.data.frontmost_bundle_id;
        const { displayChanged, ignoredStaleGeneration } =
          this.#composition.updateFromMeta(msg.data);
        if (ignoredStaleGeneration) {
          break;
        }
        if (displayChanged || ownerChanged) {
          this.#cancelSpeculativeRoute("window_or_ax_changed");
          if (this.#localSpeechTarget) this.#localSpeechTarget.changed = true;
        }
        this.#frameRing.pushMeta(msg.data, msg.ts);
        const completed = this.#frameRing.latestComplete(
          (f) => f.seq === msg.data.seq,
        );
        if (completed) {
          this.#ingestFrameToFullDuplex(completed);
        }
        this.#planner.onDisplayOrAppStateChanged(
          this.#composition.frameGen,
          msg.data.frontmost_bundle_id,
          msg.data.request_id,
          msg.data,
          displayChanged || ownerChanged,
        );
        break;
      }

      case "ax.elements": {
        if (
          this.#privacyHold ||
          this.#screenSuspended ||
          !this.#acceptsCapturePart(msg.data.frame_seq)
        )
          return;
        if (
          (this.#composition.capturePid !== undefined &&
            msg.data.target_pid !== this.#composition.capturePid) ||
          isProtectedBundleId(msg.data.target_bundle_id) ||
          isProtectedBundleId(this.#composition.frontmostBundleId) ||
          this.#composition.secureInput
        ) {
          return;
        }
        const sanitizedAx = this.#frameRing.setAxElements(msg.data);
        if (
          this.#speculativeControl &&
          AXTreeDiffer.materiallyChanged(
            this.#speculativeControl.axSnapshot,
            sanitizedAx,
          )
        ) {
          this.#cancelSpeculativeRoute("window_or_ax_changed");
        }
        break;
      }

      case "confirm.response": {
        this.#planner.handleConfirmResponse(msg.data);
        break;
      }

      case "computer.command.results": {
        this.#dispatchDeadlines.delete(msg.data.cmd_id);
        const code = msg.data.code ?? msg.data.error;
        if (code !== "effect_unknown" && code !== "command_result_timeout") {
          this.#memory?.acknowledge(
            msg.data.cmd_id,
            msg.data.ok &&
              msg.data.status !== "error" &&
              msg.data.status !== "skipped",
          );
        }
        const matched = this.#planner.handleCommandResult(msg.data);
        if (this.#wireInputs.delete(msg.data.cmd_id))
          this.#releaseIfQuiescent();
        if (matched && (code === "secure_input" || code === "protected_app")) {
          this.#holdForPrivacy(code, msg.data.completed_monotonic_ms);
          this.#planner.cancelActiveTurn(code);
        }
        this.emit("commandResult", msg.data);
        break;
      }

      case "computer.input.nack": {
        this.#logger.warn("skydive.engine.input_nack", {
          reason: msg.data.reason,
          scope: msg.data.scope,
          held_count: msg.data.held_released.length,
        });
        if (
          msg.data.reason === "background_target_unavailable" ||
          msg.data.reason === "protected_app" ||
          msg.data.reason === "secure_input" ||
          msg.data.reason === "tcc_denied"
        ) {
          this.#frameRing.clearSensitive();
        }
        if (
          msg.data.reason === "secure_input" ||
          msg.data.reason === "protected_app"
        ) {
          this.#holdForPrivacy(
            msg.data.reason,
            msg.data.interrupt_monotonic_ms,
          );
        }
        this.#cancelSpeculativeRoute(
          msg.data.reason === "user_takeover"
            ? "user_takeover"
            : msg.data.reason === "escape_killswitch"
              ? "spoken_stop"
              : "superseded_or_cancelled",
        );
        if (this.#pendingVoiceDecision === this.#latestInput.signal)
          this.#advanceInput();
        this.#planner.recordPhysicalInterrupt(msg.data.interrupt_monotonic_ms);
        if (msg.data.reason === "user_takeover") {
          this.#voice.supersedeRecognition("user_takeover");
          this.#nativeSpeechSeq = undefined;
          // Cooperative shared control: yield the in-flight physical input batch,
          // wait for user input to settle, then re-inspect the fresh screen and continue.
          this.#hasPendingTakeover = true;
          this.#memory?.noteTakeover();
          this.#planner.notifyUserInteraction(
            msg.data.scope,
            msg.data.interruption_revision,
          );
          this.#planner.releaseHeldInputs();
          if (this.#planner.isHeld) this.#releaseSpeechHold(true);
          this.#voice.noteContext(
            "User interacted with mouse or keyboard; yielding briefly and re-inspecting before continuing.",
          );
          this.#emitStatus();
        } else if (msg.data.reason === "escape_killswitch") {
          this.stopSession("escape_killswitch");
        } else {
          this.#planner.cancelActiveTurn(msg.data.reason);
        }
        this.emit("inputNack", msg.data);
        break;
      }

      case "launcher.state": {
        const wasVisible = this.#launcher.visible;
        if (this.#launcher.visible && !msg.data.visible) {
          this.emit("openCancelled");
          this.#cancelUnsubmittedVoice();
          void this.#voice.handleAudioEnd(false);
        }
        this.#buddyState = msg.data.state;
        this.#settingsReady = msg.data.settings_ready;
        this.#launcher = {
          working: msg.data.working,
          visible: msg.data.visible,
          returning: msg.data.returning === true && !msg.data.visible,
        };
        if (msg.data.visible || msg.data.working) {
          this.wakeCapture("companion_capsule_visible");
        } else if (wasVisible) {
          void this.drainAndHibernateCapture("companion_capsule_hidden");
        } else {
          this.#armIdleHibernateIfEligible("idle_timeout");
        }
        this.#emitStatus();
        break;
      }

      case "capture.state": {
        if (msg.data.generation < this.#lastCompanionCaptureGeneration) {
          break;
        }
        this.#lastCompanionCaptureGeneration = msg.data.generation;
        this.#companionCaptureState = msg.data;
        if (msg.data.state === "hibernated") {
          this.#flushCaptureStateWaiters(msg.data);
        }
        this.emit("captureState", msg.data);
        break;
      }

      case "permissions.status":
      case "permissions.request": {
        const { text_only_safe, ...status } = msg.data;
        const lostScreen =
          status.screen_recording !== "granted" &&
          (this.#permissions.screen_recording === "granted" ||
            this.#frameRing.latestComplete() !== undefined);
        const permissionsChanged =
          status.screen_recording !== this.#permissions.screen_recording ||
          status.accessibility !== this.#permissions.accessibility ||
          status.microphone !== this.#permissions.microphone;
        this.#permissions = status;
        if (permissionsChanged) {
          this.#planner.invalidateRoiGroundingCache("permission_change");
        }
        this.#screenSuspended = status.screen_recording !== "granted";
        if (this.#screenSuspended) this.#frameRing.clearSensitive();
        if (lostScreen) {
          this.#latestInput.abort();
          this.#cancelSpeculativeRoute();
          this.#cancelTurnWithCompanion("screen_permission_revoked");
        }
        if (
          this.#privacyHold &&
          msg.type === "permissions.status" &&
          text_only_safe === true &&
          status.screen_recording === "denied" &&
          status.accessibility === "granted"
        ) {
          this.#privacyHold.textOnlySafe = true;
        }
        if (
          this.#privacyHold?.textOnlySafe &&
          status.accessibility !== "granted"
        ) {
          this.#holdForPrivacy(this.#privacyHold.reason);
          this.#planner.cancelActiveTurn("protected_app");
        }
        if (this.#pendingPermissionsWaiter) {
          const waiter = this.#pendingPermissionsWaiter;
          this.#pendingPermissionsWaiter = undefined;
          waiter(status);
        }
        this.emit("permissions", status);
        break;
      }

      case "settings.get": {
        this.#sendSettings(msg.data.request_id);
        break;
      }

      case "settings.set": {
        if (!msg.data.id || msg.data.value === undefined) {
          this.#server.sendJson("settings.response", {
            request_id: msg.data.request_id,
            error: "Missing id or value",
          });
          break;
        }
        const session = this.#sessionId;
        this.handleSettingRequest(msg.data.id, msg.data.value, (result) => {
          if (session === this.#sessionId && this.#companionConnected)
            this.#sendSettings(msg.data.request_id, result);
        });
        break;
      }

      case "input.audio.start": {
        if (this.#privacyHold || this.#micSuppressed()) break;
        this.#voice.handleAudioStart(
          msg.data.sample_rate,
          msg.data.until_release,
        );
        break;
      }

      case "input.audio.end": {
        if (!msg.data.commit) {
          this.#lastSpeechStoppedMonoMs = undefined;
          this.#cancelUnsubmittedVoice();
          void this.#voice.handleAudioEnd(false);
          break;
        }
        if (this.#privacyHold || this.#micSuppressed()) break;
        this.#lastSpeechStoppedMonoMs = this.#nowMs();
        // Recognition starts at key-up. Do not inherit the remaining
        // milliseconds of the timeout that began on the first syllable.
        if (this.#voice.waitsForRelease && this.#planner.isHeld)
          this.#armSpeechHoldTimeout();
        void this.#voice.handleAudioEnd(msg.data.commit);
        break;
      }

      case "voice.speech_onset": {
        if (this.#companionCapabilities.has("voice.partial_stop_v1")) {
          if (
            !Number.isSafeInteger(msg.data.seq) ||
            msg.data.seq <= this.#latestNativeOnset
          )
            break;
          this.#latestNativeOnset = msg.data.seq;
          this.#nativeSpeechSeq = undefined;
        }
        if (this.#privacyHold || this.#micSuppressed()) {
          // An onset can be in flight when the screen locks. Answer its
          // token without accepting audio or starting a new utterance.
          if (this.#companionCapabilities.has("speech_hold_v2"))
            this.#planner.acknowledgeSpeech(msg.data.seq);
          break;
        }
        if (msg.data.release_status !== undefined) {
          this.#logger.info("skydive.voice.speech_release_incomplete", {
            result: msg.data.release_status,
          });
          this.#cancelTurnWithCompanion(msg.data.release_status);
        }
        this.#handleVoiceSpeechOnset(msg.data.seq);
        if (
          this.#voice.voiceMode === "local-live" &&
          this.#settings.mode === "drive" &&
          this.#nativeSpeechSeq === msg.data.seq
        ) {
          const app = this.#composition.frontmostBundleId;
          const pid = this.#composition.capturePid;
          if (app && pid && !this.#composition.secureInput)
            this.#localSpeechTarget = {
              seq: msg.data.seq,
              targetPid: pid,
              targetBundleId: app,
              frameGen: this.#composition.frameGen,
              submittedMonotonicMs: msg.data.monotonic_ms,
              changed: false,
            };
        }
        break;
      }

      case "voice.partial_transcript": {
        // Snapshot, never a delta. Neither prefetch nor execution may consume
        // these fragments. Bind to the active native onset across reconnects.
        if (
          !this.#companionCapabilities.has("voice.partial_stop_v1") ||
          this.#privacyHold ||
          this.#micSuppressed() ||
          this.#isSpeakerEchoGated() ||
          msg.data.seq !== this.#nativeSpeechSeq ||
          (!this.#planner.isRunning && !this.#planner.isHeld)
        )
          break;
        this.#voice.handleStopPartial(msg.data.partial_text);
        break;
      }

      case "voice.speculative_pause": {
        if (this.#privacyHold || this.#micSuppressed()) break;
        if (
          (this.#companionCapabilities.has("voice.partial_stop_v1") ||
            msg.data.onset_seq !== undefined) &&
          (this.#nativeSpeechSeq === undefined ||
            msg.data.onset_seq !== this.#nativeSpeechSeq)
        )
          break;
        if (this.#isSpeakerEchoGated()) {
          break;
        }
        if (
          this.#localSpeechTarget &&
          msg.data.onset_seq === this.#nativeSpeechSeq &&
          msg.data.monotonic_ms !== undefined
        )
          this.#localSpeechTarget.submittedMonotonicMs = Math.max(
            this.#localSpeechTarget.submittedMonotonicMs ?? 0,
            msg.data.monotonic_ms,
          );
        this.#voice.handleSpeculativePause(
          msg.data.seq,
          msg.data.pause_ms,
          msg.data.partial_text,
        );
        break;
      }

      case "voice.speech_resumed": {
        if (this.#privacyHold || this.#micSuppressed()) break;
        if (this.#pendingVoiceDecision === this.#latestInput.signal)
          this.#advanceInput();
        this.#cancelSpeculativeRoute("speech_resumed");
        this.#voice.handleSpeechResumed(msg.data.seq);
        break;
      }

      case "audio.clear": {
        this.#clearPlaybackEchoState();
        this.#abortStreamingTts();
        if (msg.data.reason === "escape" || msg.data.reason === "stop") {
          this.#discardVoiceInput();
          this.#releaseSpeechHold();
          this.#voice.resetSession();
          this.#cancelTurnWithCompanion(msg.data.reason);
        }
        this.#voice.handleAudioClear(msg.data.reason);
        this.emit("audioClear", msg.data);
        break;
      }

      case "audio.playback_state": {
        if (typeof msg.data.playback_gen === "number") {
          if (msg.data.playback_gen < this.#companionPlaybackGen) {
            break;
          }
          this.#companionPlaybackGen = msg.data.playback_gen;
        } else if (
          this.#negotiatedCapabilities.supportsPlaybackGeneration ||
          this.#companionPlaybackGen > 0
        ) {
          // Drop unversioned `audio.playback_state` once `audio.playback_gen` is negotiated
          // or active so legacy/unversioned envelopes never overwrite generational state [C2B P1-6].
          break;
        }
        const route = msg.data.route;
        if (route === "speaker" || route === "headphones") {
          this.#audioOutputRoute = route;
        }
        this.#companionAecFullDuplex =
          this.#allowHardwareVerifiedSpeakerFullDuplex &&
          this.#companionCapabilities.has("audio.aec3_verified_v1") &&
          this.#negotiatedCapabilities.supportsPlaybackGeneration &&
          msg.data.playback_gen !== undefined &&
          msg.data.playback_gen > 0 &&
          msg.data.playing &&
          route === "speaker" &&
          msg.data.aec_full_duplex === true;
        if (msg.data.playing) {
          this.#companionSpeaking = true;
          this.#agentPlaybackTailUntilMs = 0;
        } else {
          this.#companionSpeaking = false;
          this.#companionPlayedMs = 0;
          this.#estimatedPcmPlayoutEndMs = 0;
          const tailMs =
            this.#audioOutputRoute === "headphones" ||
            this.#companionAecFullDuplex
              ? 0
              : Math.max(0, msg.data.tail_ms ?? 0);
          this.#agentPlaybackTailUntilMs =
            tailMs > 0 ? this.#nowMs() + tailMs : 0;
        }
        this.emit("playbackState", msg.data);
        break;
      }

      case "audio.playback.state": {
        if (msg.data.playback_gen < this.#companionPlaybackGen) {
          break;
        }
        this.#companionPlaybackGen = msg.data.playback_gen;
        const wasSpeaking = this.#companionSpeaking;
        const route = msg.data.route;
        if (route === "speaker" || route === "headphones") {
          this.#audioOutputRoute = route;
        }
        this.#companionAecFullDuplex =
          this.#allowHardwareVerifiedSpeakerFullDuplex &&
          this.#companionCapabilities.has("audio.aec3_verified_v1") &&
          this.#negotiatedCapabilities.supportsPlaybackGeneration &&
          msg.data.playback_gen !== undefined &&
          msg.data.playback_gen > 0 &&
          msg.data.speaking &&
          route === "speaker" &&
          msg.data.aec_full_duplex === true;
        this.#companionSpeaking = msg.data.speaking;
        this.#companionPlayedMs = msg.data.speaking ? msg.data.played_ms : 0;
        if (msg.data.speaking) {
          this.#agentPlaybackTailUntilMs = 0;
        } else if (wasSpeaking) {
          this.#estimatedPcmPlayoutEndMs = 0;
          const tailMs =
            this.#audioOutputRoute === "headphones" ||
            this.#companionAecFullDuplex
              ? 0
              : Math.max(0, msg.data.tail_ms ?? DEFAULT_SPEAKER_ECHO_TAIL_MS);
          this.#agentPlaybackTailUntilMs =
            tailMs > 0 ? this.#nowMs() + tailMs : 0;
        }
        this.emit("playbackState", msg.data);
        break;
      }

      case "mic.state": {
        if (msg.data.reservation_id !== undefined) {
          const reservation = this.#hostMic;
          if (reservation?.id === msg.data.reservation_id)
            reservation.finish?.(
              msg.data.reserved_for_host === true && msg.data.state === "off",
            );
          break;
        }
        const wasSuppressed = this.#micSuppressed();
        this.#companionMicState = msg.data.state;
        if (!wasSuppressed && this.#micSuppressed()) {
          // An incomplete transcription must never survive mute, editing or a
          // menu pause. A pending voice interruption cannot approve resumption.
          this.#cancelUnsubmittedVoice();
          this.#voice.handleAudioClear("voice_reconfigure");
        } else if (
          wasSuppressed &&
          msg.data.state === "listening" &&
          !this.#privacyHold &&
          this.#resolvedVoiceSttMode() === "server"
        ) {
          this.#voice.handleAudioStart(24_000);
        }
        this.emit("micState", msg.data);
        break;
      }

      case "input.text": {
        if (!this.#enabled) return;
        if (this.#changingBackend) {
          this.#server.sendJson("computer.label.updated", {
            state: "idle",
            label: "Switching providers. Submit again when ready.",
          });
          this.emit("turnCompleted", this.#backendBusy());
          return;
        }
        if (
          msg.data.source === "voice" &&
          (this.#micSuppressed() || this.#voice.localSpeechUnavailable)
        )
          return;
        if (
          (this.#privacyHold &&
            (!this.#privacyHold.textOnlySafe || msg.data.source === "voice")) ||
          isProtectedBundleId(msg.data.target_bundle_id)
        ) {
          this.emit("turnCompleted", this.#privacyPause());
          return;
        }
        const requestedMode = msg.data.mode ?? this.#settings.mode;
        if (requestedMode !== this.#settings.mode) {
          // A delayed submit is tied to the mode the user saw. Only an
          // explicit setting or UI action may change the active policy.
          this.#server.sendJson("settings.response", {
            request_id: randomUUID(),
            mode: this.#settings.mode,
          });
          if (!this.#planner.isRunning) {
            this.#server.sendJson("computer.label.updated", {
              state: "idle",
              label: "Mode changed. Submit again to continue.",
            });
          }
          this.emit("turnCompleted", {
            turnId: randomUUID(),
            ok: false,
            cancelledReason: "mode_changed",
            records: [],
            parseErrors: [],
          } satisfies TurnRunResult);
          break;
        }
        if (msg.data.source === "voice") {
          this.emit("voiceTranscript", msg.data.text);
          void this.#handleVoiceUtterance(msg.data.text, {
            targetBundleId: msg.data.target_bundle_id,
            targetPid: msg.data.target_pid,
            submittedMonotonicMs: msg.data.submitted_monotonic_ms,
          });
          break;
        }
        if (
          this.#companionSpeaking ||
          this.#ttsStreaming ||
          this.#isSpeakerEchoGated() ||
          this.#voice.hasActiveXaiResponse
        ) {
          this.#clearPlaybackEchoState();
          this.#abortStreamingTts();
          this.#server.sendJson("audio.clear", { reason: "user_barge_in" });
        }
        this.#voice.supersedeRecognition();
        void this.runTurn(msg.data.text, {
          fromEditor: true,
          targetBundleId: msg.data.target_bundle_id,
          targetPid: msg.data.target_pid,
          submittedMonotonicMs: msg.data.submitted_monotonic_ms,
          allowSpokenReply: false,
        }).then((result) => {
          this.emit("turnCompleted", result);
        });
        break;
      }

      case "ui.action": {
        if (msg.data.action === "stop") {
          this.stopSession("user_stop");
        } else if (msg.data.action === "toggle_mode") {
          const order: readonly SkydiveSettingsState["mode"][] = [
            "dry-run",
            "background",
            "drive",
            "guide",
          ];
          const idx = order.indexOf(this.#settings.mode);
          const next = order[(idx + 1) % order.length] ?? "dry-run";
          this.updateSetting("mode", next);
        }
        // A standalone companion has no desktop host to present a window.
        // Correlate its menu with this explicit click, never a periodic refresh.
        const handled = this.emit("uiAction", msg.data);
        if (!handled && msg.data.action === "open_settings") {
          this.#sendSettings(msg.id);
        }
        break;
      }

      default:
        break;
    }
  }

  #clearPlaybackEchoState(): void {
    this.#companionAecFullDuplex = false;
    this.#companionSpeaking = false;
    this.#companionPlayedMs = 0;
    this.#agentPlaybackTailUntilMs = 0;
    this.#estimatedPcmPlayoutEndMs = 0;
  }

  #isSpeakerEchoGated(): boolean {
    if (
      this.#audioOutputRoute === "headphones" ||
      this.#companionAecFullDuplex
    ) {
      return false;
    }
    if (this.#companionSpeaking || this.#ttsStreaming) {
      return true;
    }
    const now = this.#nowMs();
    if (now < this.#agentPlaybackTailUntilMs) {
      return true;
    }
    if (
      this.#estimatedPcmPlayoutEndMs > 0 &&
      (this.#voice.voiceMode === "xai-live" ||
        !this.#companionCapabilities.has("playback_state"))
    ) {
      return (
        now < this.#estimatedPcmPlayoutEndMs + DEFAULT_SPEAKER_ECHO_TAIL_MS
      );
    }
    return false;
  }

  #handleVoiceSpeechOnset(seq?: number): void {
    const speechSeq = this.#companionCapabilities.has("speech_hold_v2")
      ? seq
      : undefined;
    const acknowledge = () => {
      if (speechSeq !== undefined) this.#planner.acknowledgeSpeech(speechSeq);
    };
    if (this.#isSpeakerEchoGated()) {
      acknowledge();
      this.#logger.info("skydive.voice.echo_speech_onset_suppressed", {
        seq,
        route: this.#audioOutputRoute,
      });
      return;
    }
    // Speech can overtake an earlier, still-pending intent classification.
    if (speechSeq !== undefined) this.#voice.supersedePendingRecognition();
    this.#advanceInput();
    this.#nativeSpeechSeq = seq;
    this.#cancelSpeculativeRoute();
    if (!this.#privacyHold && !this.#retiring && !this.#fullDuplex.isClosed) {
      const anchor = this.#fullDuplex.onSpeechOnset(this.#fullDuplexNowMs());
      if (anchor) {
        this.#fullDuplexCounters.onsetAnchorsLocked += 1;
        this.#logger.info("skydive.full_duplex.onset_anchored", {
          speech_seq: seq,
          anchor_frame_seq: anchor.anchorFrameSeq,
          delta_ms: anchor.deltaMs,
          onset_anchors_locked: this.#fullDuplexCounters.onsetAnchorsLocked,
        });
      }
    }
    if (this.#companionSpeaking || this.#ttsStreaming) {
      this.#clearPlaybackEchoState();
      this.#abortStreamingTts();
      this.#server.sendJson("audio.clear", {
        reason: "user_barge_in",
        cleared_before_seq: seq,
      });
    }
    if (this.#planner.hasPendingConfirm) {
      // Never hold an unresolved high-risk confirmation prompt silently open.
      this.#cancelTurnWithCompanion("user_barge_in");
      acknowledge();
      return;
    }
    if (this.#planner.isRunning) {
      const wasHeld = this.#planner.isHeld;
      const held = this.#planner.holdExecution("speech_onset", speechSeq);
      if (held) {
        if (!wasHeld || !this.#speechHoldTimer) {
          this.#armSpeechHoldTimeout();
        }
        if (
          !wasHeld &&
          this.#voice.voiceMode === "local-live" &&
          this.#voice.isHandsFree &&
          !this.#voice.waitsForRelease
        ) {
          this.#armNativeOnsetNoVadCheck(this.#voice.pcmChunkCount);
        }
        if (this.#server.isClientConnected) {
          this.#server.sendJson("computer.label.updated", {
            state: "listening",
            label: "Listening...",
          });
        }
        return;
      }
    }
    acknowledge();
  }

  #armNativeOnsetNoVadCheck(startPcmCount: number): void {
    if (this.#nativeOnsetNoVadTimer) {
      clearTimeout(this.#nativeOnsetNoVadTimer);
      this.#nativeOnsetNoVadTimer = undefined;
    }
    this.#nativeOnsetNoVadTimer = setTimeout(() => {
      this.#nativeOnsetNoVadTimer = undefined;
      if (
        this.#planner.isHeld &&
        !this.#voice.waitsForRelease &&
        this.#voice.pcmChunkCount - startPcmCount >= 12 &&
        !this.#voice.isVadActive &&
        !this.#voice.hasInFlightStt
      ) {
        this.#logger.info("skydive.voice.native_onset_no_vad_released", {
          pcm_chunks: this.#voice.pcmChunkCount - startPcmCount,
        });
        this.#releaseSpeechHold(false);
      }
    }, 1_200);
    this.#nativeOnsetNoVadTimer.unref?.();
  }

  #armSpeechHoldTimeout(): void {
    this.#clearSpeechHoldTimeout();
    this.#speechHoldTimer = setTimeout(() => {
      this.#speechHoldTimer = undefined;
      if (this.#planner.isHeld) {
        if (this.#voice.waitsForRelease) {
          this.#armSpeechHoldTimeout();
          return;
        }
        this.#logger.info("skydive.voice.speech_hold_timeout", {});
        // An unknown transcript can be a stop. Never resume a desktop
        // action on a timer without a decision from the recognizer.
        this.#stopSession("user_stop", false);
        this.#server.sendJson("computer.label.updated", {
          state: "error",
          label: "Speech timed out. Task stopped.",
        });
      }
    }, this.#speechHoldTimeoutMs);
    this.#speechHoldTimer.unref?.();
  }

  #clearSpeechHoldTimeout(): void {
    if (this.#speechHoldTimer) {
      clearTimeout(this.#speechHoldTimer);
      this.#speechHoldTimer = undefined;
    }
    if (this.#nativeOnsetNoVadTimer) {
      clearTimeout(this.#nativeOnsetNoVadTimer);
      this.#nativeOnsetNoVadTimer = undefined;
    }
  }

  #releaseSpeechHold(requireFreshObservation = false): void {
    this.#nativeSpeechSeq = undefined;
    this.#clearSpeechHoldTimeout();
    this.#planner.releaseHold(requireFreshObservation);
  }

  // A preview never carries authority across a frame. runTurn repeats
  // this choice, then the resolver validates against the final observation.
  #prepareLocalCommand(
    text: string,
    mode: SkydiveMode,
    vision = true,
    requestedMode = mode,
    editor?: {
      targetPid?: number;
      targetBundleId?: string;
      submittedMonotonicMs?: number;
    },
    allowLabelRead = true,
  ) {
    if (this.#screenSuspended || !this.#settings.instantCommandsEnabled) return;
    const adapter = this.#planner.getModelAdapter();
    const space = resolveEffectiveCoordinateSpace(
      this.#settings.coordinateSpace,
      adapter.provider,
      adapter.model,
    );
    if (mode !== "guide") {
      const instant = this.#instantMatcher.prepare(text, space);
      if (instant) return { instant, provenance: "instant_command" as const };
    }
    if (!vision) return;
    // An annotation narrows execution to guide without changing the
    // companion's capture mode. Never authorize reads for a guide session.
    const preview = this.#frameRing.latestComplete()?.meta;
    const submission =
      editor?.targetPid &&
      editor.targetBundleId &&
      editor.targetPid === preview?.capture_pid &&
      editor.targetBundleId === preview.capture_bundle_id &&
      editor.targetBundleId === preview.frontmost_bundle_id
        ? editor.submittedMonotonicMs
        : undefined;
    const instant = prepareTier0Plan(
      {
        userText: text,
        mode,
        coordinateSpace: space,
        frameMeta: preview,
        axElements: this.#frameRing.latestAx,
        isElementRiskyInMemory: (el, bundle) =>
          this.#safetyGate.isElementRiskyInMemory(el, bundle),
      },
      allowLabelRead &&
        requestedMode === "drive" &&
        this.#settings.mode === "drive" &&
        !this.#privacyHold &&
        this.#permissions.screen_recording === "granted",
      submission,
    );
    if (instant) return { instant, provenance: "tier0_resolver" as const };
  }

  // A classifier shortcut such as open_app would truncate the rest of a
  // compound request. Keep the full, finalized text on the ordinary turn path.
  #directSpokenTurn(text: string): boolean {
    return !!(
      isStandaloneConversation(text) ||
      (this.#settings.mode === "drive" &&
        (requestedAppLaunch(text, this.#companionCapabilities)?.remainder ||
          (this.#composition.frontmostBundleId === "com.apple.calculator" &&
            calculationRequest(text))))
    );
  }

  #mapVoiceCancelReason(
    reason?: SpeculativeCancelReason,
  ): SpeculativeInvalidationReason {
    switch (reason) {
      case "speech_resumed":
        return "speech_resumed";
      case "spoken_stop":
        return "spoken_stop";
      case "user_takeover":
        return "user_takeover";
      default:
        return "superseded_or_cancelled";
    }
  }

  #captureSpeculativeTaskVersion(): SpeculativeTaskVersionSnapshot {
    return {
      sessionId: this.#sessionId,
      mode: this.#settings.mode,
      taskId: this.#memory?.currentTaskId,
      sideEffectEpoch: this.#planner.currentSideEffectEpoch,
      turnGeneration: this.#planner.turnGeneration,
      interruptionRevision: this.#planner.interruptionRevision,
      takeoverEpoch: this.#planner.takeoverEpoch,
    };
  }

  #recordSpeculativeInvalidation(reason: SpeculativeInvalidationReason): void {
    this.#specInvalidatedCount += 1;
    this.#specInvalidationReasons[reason] += 1;
  }

  #cancelSpeculativeControlOnly(reason: SpeculativeInvalidationReason): void {
    const prevControl = this.#speculativeControl;
    this.#speculativeControl = undefined;
    if (prevControl) {
      prevControl.abort.abort(new Error(`speculative_control_${reason}`));
      if (!this.#speculativeRoute) {
        this.#recordSpeculativeInvalidation(reason);
      }
    }
  }

  #startSpeculativeRoute(text: string, gen: number): void {
    this.#cancelSpeculativeRoute("superseded_or_cancelled");
    if (!this.#settings.speculativeVoicePrefetch) {
      return;
    }
    this.#runFullDuplexSpeculative(text, gen);
    if (
      isSpokenStop(text, this.#planner.isRunning || this.#planner.isHeld) ||
      retractsSpokenAction(text) ||
      this.#directSpokenTurn(text)
    ) {
      return;
    }
    const normalizedText = normalizeTranscriptForRouteCache(text);
    if (
      !normalizedText ||
      this.#prepareLocalCommand(
        text,
        this.#settings.mode,
        true,
        this.#settings.mode,
        undefined,
        false,
      )
    )
      return;

    const taskVersion = this.#captureSpeculativeTaskVersion();
    const frame = this.#composition.frameSeq;
    const display = this.#composition.frameGen;
    const capturePid = this.#composition.capturePid;
    const frontBundle = this.#composition.frontmostBundleId;
    const table = this.#frameRing.latestAx?.table_id;
    const running = this.#planner.isRunning;

    const detectMismatchReason = (): SpeculativeInvalidationReason => {
      if (!this.#voice.isCurrentPrefetch(gen)) return "speech_resumed";
      if (
        !sameSpeculativeTaskVersion(
          taskVersion,
          this.#captureSpeculativeTaskVersion(),
        ) ||
        running !== this.#planner.isRunning
      ) {
        return "task_version_changed";
      }
      if (
        this.#privacyHold ||
        frame !== this.#composition.frameSeq ||
        display !== this.#composition.frameGen ||
        capturePid !== this.#composition.capturePid ||
        frontBundle !== this.#composition.frontmostBundleId ||
        table !== this.#frameRing.latestAx?.table_id
      ) {
        return "window_or_ax_changed";
      }
      return "superseded_or_cancelled";
    };

    const isCurrent = () =>
      this.#voice.isCurrentPrefetch(gen) &&
      !this.#privacyHold &&
      frame === this.#composition.frameSeq &&
      display === this.#composition.frameGen &&
      capturePid === this.#composition.capturePid &&
      frontBundle === this.#composition.frontmostBundleId &&
      table === this.#frameRing.latestAx?.table_id &&
      sameSpeculativeTaskVersion(
        taskVersion,
        this.#captureSpeculativeTaskVersion(),
      ) &&
      running === this.#planner.isRunning;

    let routePromise: Promise<VoiceRouteDecision> | undefined;
    if (this.#voiceRouter.isConfigured) {
      const abort = new AbortController();
      this.#specRoutePrefetchCount += 1;
      // Strictly zero OS actions: only pre-classifies the text intent in background.
      routePromise = this.#voiceRouter.classify(
        text,
        {
          prefetch: true,
          activeTaskRunning: this.#planner.isRunning,
          frontmostApp: this.#composition.frontmostApp,
        },
        abort.signal,
      );
      this.#speculativeRoute = {
        gen,
        normalizedText,
        taskVersion,
        isCurrent,
        detectMismatchReason,
        abort,
        promise: routePromise,
      };
    }

    // Exp 08A: Chain speculative pause into zero-action 01A AX control pre-selection.
    const latestFrame = this.#frameRing.latestComplete();
    const latestAx = this.#frameRing.latestAx;
    if (
      this.#speculativeControlPreselectMode !== "off" &&
      !this.#planner.isRunning &&
      !this.#planner.isHeld &&
      !this.#privacyHold &&
      !this.#screenSuspended &&
      this.#settings.mode !== "guide" &&
      latestFrame?.meta !== undefined &&
      latestAx !== undefined &&
      !latestFrame.meta.secure_input &&
      !isProtectedBundleId(latestFrame.meta.frontmost_bundle_id) &&
      !isProtectedBundleId(latestFrame.meta.capture_bundle_id) &&
      !isProtectedBundleId(latestAx.target_bundle_id)
    ) {
      const controlAbort = new AbortController();
      if (routePromise) {
        void routePromise.then(
          (routeDecision) => {
            if (routeDecision.intent !== "look") {
              controlAbort.abort(new Error("speculative_route_non_look"));
            }
          },
          () => undefined,
        );
      }
      this.#specControlPreselectCount += 1;
      const controlPromise = this.#planner.getAxCandidateSelector().select({
        userText: text,
        mode: this.#settings.mode,
        frameMeta: latestFrame.meta,
        axElements: latestAx,
        adapter: this.#planner.getModelAdapter(),
        signal: controlAbort.signal,
      });
      this.#speculativeControl = {
        gen,
        normalizedText: normalizeTranscriptForSpeculativeReuse(text),
        rawSpeculativeText: text,
        taskVersion,
        frameMeta: latestFrame.meta,
        axSnapshot: latestAx,
        abort: controlAbort,
        promise: controlPromise,
      };
    }
  }

  #cancelSpeculativeRoute(
    reason: SpeculativeInvalidationReason = "superseded_or_cancelled",
  ): void {
    const prevRoute = this.#speculativeRoute;
    const prevControl = this.#speculativeControl;
    this.#speculativeRoute = undefined;
    this.#speculativeControl = undefined;
    if (prevRoute) {
      prevRoute.abort.abort(new Error(`speculative_route_${reason}`));
    }
    if (prevControl) {
      prevControl.abort.abort(new Error(`speculative_control_${reason}`));
    }
    if (prevRoute || prevControl) {
      this.#recordSpeculativeInvalidation(reason);
    }
  }

  async #tryConsumeSpeculativeControl(
    rawFinalText: string,
    request: AbortSignal,
  ): Promise<
    | {
        readonly mode: "active";
        readonly candidate: AxCandidateSelectionResult;
      }
    | {
        readonly mode: "shadow";
        readonly candidate: AxCandidateSelectionResult;
      }
    | undefined
  > {
    const spec = this.#speculativeControl;
    if (!spec) return undefined;
    this.#speculativeControl = undefined;

    if (this.#speculativeControlPreselectMode === "off") {
      spec.abort.abort(new Error("speculative_control_disabled"));
      return undefined;
    }

    const evaluateThreeWay = (
      resolved?: AxCandidateSelectionResult,
    ): SpeculativeInvalidationReason | undefined => {
      if (isSpokenStop(rawFinalText, true)) return "spoken_stop";
      if (retractsSpokenAction(rawFinalText)) return "negation_or_retract";
      if (
        normalizeTranscriptForSpeculativeReuse(rawFinalText) !==
          spec.normalizedText ||
        !this.#voice.isCurrentPrefetch(spec.gen)
      ) {
        return "transcript_changed";
      }
      if (
        !sameSpeculativeTaskVersion(
          spec.taskVersion,
          this.#captureSpeculativeTaskVersion(),
        )
      ) {
        return "task_version_changed";
      }
      const liveFrame = this.#frameRing.latestComplete();
      const liveAx = this.#frameRing.latestAx;
      if (
        !liveFrame?.meta ||
        !liveAx ||
        this.#privacyHold ||
        this.#screenSuspended ||
        liveFrame.meta.display_id !== spec.frameMeta.display_id ||
        liveFrame.meta.frame_gen !== spec.frameMeta.frame_gen ||
        liveFrame.meta.seq !== spec.frameMeta.seq ||
        liveFrame.meta.capture_pid !== spec.frameMeta.capture_pid ||
        liveFrame.meta.frontmost_bundle_id !==
          spec.frameMeta.frontmost_bundle_id ||
        AXTreeDiffer.materiallyChanged(spec.axSnapshot, liveAx)
      ) {
        return "window_or_ax_changed";
      }
      if (resolved?.table && resolved.selectedElement) {
        const bindingCheck = verifyCandidateBinding(
          resolved.table,
          liveFrame.meta,
          liveAx,
          resolved.selectedElement.n,
        );
        if (!bindingCheck.valid) {
          return "window_or_ax_changed";
        }
      }
      return undefined;
    };

    const preAwaitMismatch = evaluateThreeWay();
    if (preAwaitMismatch) {
      spec.abort.abort(new Error(`speculative_control_${preAwaitMismatch}`));
      this.#recordSpeculativeInvalidation(preAwaitMismatch);
      return undefined;
    }

    const onAbort = () =>
      spec.abort.abort(new Error("speculative_control_request_aborted"));
    request.addEventListener("abort", onAbort, { once: true });
    let prepared: AxCandidateSelectionResult;
    try {
      prepared = await spec.promise;
    } finally {
      request.removeEventListener("abort", onAbort);
    }

    if (request.aborted || spec.abort.signal.aborted) {
      this.#recordSpeculativeInvalidation("superseded_or_cancelled");
      return undefined;
    }

    const postAwaitMismatch = evaluateThreeWay(prepared);
    if (postAwaitMismatch) {
      this.#recordSpeculativeInvalidation(postAwaitMismatch);
      return undefined;
    }

    if (
      prepared.status !== "selected" ||
      !prepared.selectedElement ||
      !prepared.table
    ) {
      return undefined;
    }

    // Independent 3-way invariant audit prior to authorizing reuse.
    const latestAxAudit = this.#frameRing.latestAx;
    if (
      !latestAxAudit ||
      normalizeTranscriptForSpeculativeReuse(rawFinalText) !==
        spec.normalizedText ||
      !sameSpeculativeTaskVersion(
        spec.taskVersion,
        this.#captureSpeculativeTaskVersion(),
      ) ||
      AXTreeDiffer.materiallyChanged(spec.axSnapshot, latestAxAudit)
    ) {
      this.#specMisReuseCount += 1;
      this.#recordSpeculativeInvalidation("superseded_or_cancelled");
      return undefined;
    }

    if (this.#speculativeControlPreselectMode === "shadow") {
      this.#specShadowControlWouldHitCount += 1;
      return { mode: "shadow", candidate: prepared };
    }
    this.#specControlHitCount += 1;
    return { mode: "active", candidate: prepared };
  }

  async #handleVoiceUtterance(
    text: string,
    options: {
      readonly targetBundleId?: string;
      readonly targetPid?: number;
      readonly speechSeq?: number;
      readonly submittedMonotonicMs?: number;
      readonly speechStoppedMonoMs?: number;
      readonly finalTranscriptMonoMs?: number;
    } = {},
    changedTarget = false,
  ): Promise<void> {
    const finalTranscriptMonoMs =
      options.finalTranscriptMonoMs ?? this.#nowMs();
    const speechStoppedMonoMs =
      options.speechStoppedMonoMs ?? this.#lastSpeechStoppedMonoMs;
    this.#lastSpeechStoppedMonoMs = undefined;
    const voiceTimings = {
      speechStoppedMonoMs,
      finalTranscriptMonoMs,
    };
    if (
      !this.#enabled ||
      this.#retiring ||
      this.#changingBackend ||
      this.#privacyHold ||
      isProtectedBundleId(options.targetBundleId)
    ) {
      this.#releaseSpeechHold();
      this.#cancelSpeculativeRoute("superseded_or_cancelled");
      return;
    }

    const trimmed = text.trim();
    if (!trimmed) {
      this.#releaseSpeechHold();
      this.#cancelSpeculativeRoute("superseded_or_cancelled");
      return;
    }

    // Keep the hold watchdog armed until a decision releases or cancels
    // the turn. A provider can ignore its own classification abort.
    const target =
      options.speechSeq !== undefined ? this.#localSpeechTarget : undefined;
    const request = this.#advanceInput();
    this.#localSpeechTarget = target;
    this.#pendingVoiceDecision = request;
    if (retractsSpokenAction(trimmed)) {
      this.#cancelSpeculativeRoute("negation_or_retract");
      this.#cancelUnsubmittedVoice();
      return;
    }
    // A short, unambiguous spoken stop must survive an offline classifier.
    if (
      isSpokenStop(trimmed, this.#planner.isRunning || this.#planner.isHeld)
    ) {
      this.#cancelSpeculativeRoute("spoken_stop");
      this.emit("voiceRouteDecision", { intent: "stop" });
      this.stopSession("user_stop");
      return;
    }

    const refuseChangedTarget = () => {
      this.#cancelSpeculativeRoute("window_or_ax_changed");
      this.#cancelUnsubmittedVoice();
      this.#server.sendJson("computer.label.updated", {
        state: "error",
        label: "The target changed while listening. Please try again.",
      });
      this.emit("turnCompleted", {
        turnId: randomUUID(),
        ok: false,
        cancelledReason: "capture_target_changed",
        records: [],
        parseErrors: [],
      } satisfies TurnRunResult);
    };
    if (changedTarget && !isStandaloneConversation(trimmed))
      return refuseChangedTarget();
    if (this.#planner.isHeld && isSpokenContinue(trimmed)) {
      this.#cancelSpeculativeRoute("superseded_or_cancelled");
      this.#releaseSpeechHold(true);
      return;
    }

    const effectivePrompt = extractEffectiveSpokenInstruction(trimmed);
    if (effectivePrompt !== trimmed) {
      this.#cancelSpeculativeRoute("transcript_changed");
    }

    // Zero-latency ambient noise / backchannel / off-mic chatter filter:
    // silently release Speech Hold and resume any active task without
    // interrupting or invoking the planner (never active during dictation).
    if (
      !this.#voiceRouter.isDictationActive &&
      isAmbientBackchannelOrNonCommand(
        effectivePrompt,
        this.#planner.isRunning || this.#planner.isHeld,
      )
    ) {
      this.#cancelSpeculativeRoute("superseded_or_cancelled");
      this.#logger.info("skydive.voice.ambient_ignored", {
        active: this.#planner.isRunning || this.#planner.isHeld,
      });
      this.emit("voiceRouteDecision", { intent: "ignore" });
      this.#releaseSpeechHold();
      return;
    }

    // Stage 1: preflight both local routes before any model classification.
    if (
      !(
        this.#settings.mode === "background" && options.targetPid !== undefined
      ) &&
      (this.#directSpokenTurn(effectivePrompt) ||
        this.#prepareLocalCommand(
          effectivePrompt,
          this.#settings.mode,
          true,
          this.#settings.mode,
          undefined,
          false,
        ))
    ) {
      this.#cancelSpeculativeRoute("superseded_or_cancelled");
      this.#voiceRouter.setDictationActive(false);
      this.#releaseSpeechHold();
      if (this.#planner.isRunning)
        this.#cancelTurnWithCompanion("voice_correction");
      const result = await this.runTurn(effectivePrompt, {
        ...options,
        ...voiceTimings,
        fromSpeech: true,
      });
      this.emit("turnCompleted", result);
      return;
    }

    // Stage 2: Language-agnostic text-only VoiceIntentRouter (reusing
    // generation-fenced speculative route prefetch when matching).
    if (this.#voiceRouter.isConfigured) {
      const normalized = normalizeTranscriptForRouteCache(trimmed);
      let route: VoiceRouteDecision | undefined;
      const spec = this.#speculativeRoute;
      if (spec) {
        if (spec.normalizedText !== normalized) {
          this.#cancelSpeculativeRoute("transcript_changed");
        } else if (spec.abort.signal.aborted || !spec.isCurrent()) {
          this.#cancelSpeculativeRoute(spec.detectMismatchReason());
        } else {
          const cancel = () => spec.abort.abort();
          request.addEventListener("abort", cancel, { once: true });
          const prepared = await spec.promise.finally(() =>
            request.removeEventListener("abort", cancel),
          );
          if (this.#speculativeRoute === spec) {
            this.#speculativeRoute = undefined;
          }
          if (request.aborted || spec.abort.signal.aborted) return;
          if (spec.isCurrent()) {
            route = prepared;
            this.#specRouteHitCount += 1;
            this.#logger.info("skydive.voice.speculative_route_hit", {
              intent: route.intent,
              gen: spec.gen,
            });
          } else {
            this.#cancelSpeculativeRoute(spec.detectMismatchReason());
          }
        }
      }
      if (!route) {
        route = await this.#voiceRouter.classify(
          effectivePrompt,
          {
            activeTaskRunning: this.#planner.isRunning,
            frontmostApp: this.#composition.frontmostApp,
          },
          request,
        );
        if (request.aborted) return;
      }
      if (
        target &&
        route.intent !== "stop" &&
        (target.changed ||
          target.targetPid !== this.#composition.capturePid ||
          target.frameGen !== this.#composition.frameGen ||
          target.targetBundleId !== this.#composition.frontmostBundleId ||
          this.#composition.secureInput)
      )
        return refuseChangedTarget();
      // Dictation writes to the existing insertion point. A named destination
      // requires a fresh observation even if the user was dictating before.
      const shortcut =
        route.intent === "dictate" ||
        route.intent === "press_key" ||
        route.intent === "open_app";
      const decision = this.#voiceRouter.commitDecision(
        (shortcut &&
          (observationRequest(effectivePrompt) ||
            hasLaunchContinuation(effectivePrompt))) ||
          (route.intent === "dictate" &&
            (requestsFieldEntry(effectivePrompt) ||
              activationRequest(effectivePrompt)))
          ? { intent: "look" }
          : route,
      );
      this.emit("voiceRouteDecision", decision);

      if (decision.intent === "ignore") {
        // Backchannel / off-mic chatter: release Speech Hold seamlessly so
        // any paused turn continues with zero VLM turns.
        this.#cancelSpeculativeControlOnly("superseded_or_cancelled");
        this.#releaseSpeechHold();
        return;
      }

      if (decision.intent === "stop") {
        // Hard stop: cancel active/held turn immediately and release all keys.
        this.#cancelSpeculativeControlOnly("spoken_stop");
        this.stopSession("user_stop");
        return;
      }

      const scriptedLines = routeDecisionToScriptedLines(decision);
      if (scriptedLines && scriptedLines.length > 0) {
        this.#cancelSpeculativeControlOnly("superseded_or_cancelled");
        this.#releaseSpeechHold();
        if (this.#planner.isRunning) {
          this.#cancelTurnWithCompanion("voice_correction");
        }
        const result = await this.runTurn(effectivePrompt, {
          ...options,
          ...voiceTimings,
          fromSpeech: true,
          requiresVision: false,
          maxTurns: 1,
          singleActionConfirmed: true,
          scriptedInstantLines: scriptedLines,
        });
        this.emit("turnCompleted", result);
        return;
      }
    }

    // Stage 3: Full vision PlannerLoop (`look` or unconfigured router),
    // optionally consuming 3-way-verified 08A speculative AX control pre-selection.
    const consumedSpecControl = await this.#tryConsumeSpeculativeControl(
      trimmed,
      request,
    );
    if (request.aborted) return;

    this.#releaseSpeechHold();
    if (this.#planner.isRunning) {
      this.#cancelTurnWithCompanion("voice_correction");
    }
    const result = await this.runTurn(effectivePrompt, {
      ...options,
      ...voiceTimings,
      fromSpeech: true,
      preselectedAxCandidate:
        consumedSpecControl?.mode === "active"
          ? consumedSpecControl.candidate
          : undefined,
    });
    this.emit("turnCompleted", result);
  }

  #cancelTurnWithCompanion(reason: string): void {
    const wasRunning = this.#planner.isRunning;
    this.#planner.cancelActiveTurn(reason);
    if (
      this.#server.isClientConnected &&
      !wasRunning &&
      this.#companionCapabilities.has("turn_cancel")
    ) {
      this.#server.sendJson("turn.cancel", { reason });
    }
  }

  #sendTtsBinaryChunk(pcm24k: Uint8Array): boolean {
    if (
      !this.#settings.spokenRepliesEnabled ||
      !this.#server.isClientConnected ||
      pcm24k.byteLength === 0
    ) {
      return false;
    }
    this.#ttsSeq = (this.#ttsSeq + 1) >>> 0;
    const sent = this.#server.sendBinary(
      BINARY_KIND_TTS_PCM16,
      Date.now(),
      this.#ttsSeq,
      pcm24k,
    );
    if (sent) {
      const now = this.#nowMs();
      const durationMs = pcm24k.byteLength / PCM16_24K_BYTES_PER_MS;
      this.#estimatedPcmPlayoutEndMs =
        Math.max(now, this.#estimatedPcmPlayoutEndMs) + durationMs;
    }
    return sent;
  }

  #abortStreamingTts(): void {
    this.#ttsGeneration += 1;
    this.#ttsStreaming = false;
    if (this.#ttsAbort) {
      this.#ttsAbort.abort(new Error("tts_cleared"));
      this.#ttsAbort = undefined;
    }
  }

  #dispatchSay(text: string, speak: boolean): void {
    const trimmed = text.trim();
    if (!trimmed) return;
    // Display HUD caption silently when spoken replies are disabled, voice is off,
    // on typed text turns, or in xai-live mode where Grok Realtime owns spoken responses.
    if (
      !speak ||
      !this.#settings.spokenRepliesEnabled ||
      !this.#activeTurnAllowSpokenReply ||
      this.#voice.voiceMode === "off" ||
      this.#voice.voiceMode === "xai-live"
    ) {
      this.#server.sendJson("say", { text: trimmed, speak: false });
      return;
    }
    const ttsAdapter = this.#voice.ttsAdapter;
    if (!ttsAdapter) {
      if (!this.#companionCapabilities.has("playback_state")) {
        const now = this.#nowMs();
        const estimatedMs = Math.min(4_000, Math.max(600, trimmed.length * 45));
        this.#estimatedPcmPlayoutEndMs =
          Math.max(now, this.#estimatedPcmPlayoutEndMs) + estimatedMs;
      }
      this.#server.sendJson("say", { text: trimmed, speak: true });
      return;
    }

    // Update HUD caption immediately without starting native AVSpeechSynthesizer.
    this.#server.sendJson("say", { text: trimmed, speak: false });

    const expectedGen = this.#ttsGeneration;
    const runUtterance = async (): Promise<void> => {
      if (
        this.#ttsGeneration !== expectedGen ||
        !this.#server.isClientConnected
      ) {
        return;
      }
      const controller = new AbortController();
      this.#ttsAbort = controller;
      this.#ttsStreaming = true;
      let firstChunkSent = false;
      try {
        for await (const chunk of ttsAdapter.synthesizeStream(trimmed, {
          signal: controller.signal,
        })) {
          if (
            controller.signal.aborted ||
            this.#ttsGeneration !== expectedGen ||
            !this.#server.isClientConnected
          ) {
            return;
          }
          if (chunk.byteLength > 0) {
            firstChunkSent = true;
            this.#sendTtsBinaryChunk(chunk);
          }
        }
      } catch {
        // Fallback to native AVSpeechSynthesizer ONLY if zero PCM chunks were emitted (P1-07, A13).
        if (
          !firstChunkSent &&
          !controller.signal.aborted &&
          this.#ttsGeneration === expectedGen &&
          this.#server.isClientConnected
        ) {
          this.#server.sendJson("say", { text: trimmed, speak: true });
        }
      } finally {
        if (this.#ttsAbort === controller) {
          this.#ttsAbort = undefined;
        }
        if (this.#ttsGeneration === expectedGen) {
          this.#ttsStreaming = false;
        }
      }
    };

    const next = this.#ttsQueueTail.then(runUtterance, runUtterance);
    this.#ttsQueueTail = next.then(
      () => undefined,
      () => undefined,
    );
  }

  #updateLauncherFromBuddy(state: SkydiveBuddyState): void {
    this.#launcher.working =
      state === "thinking" || state === "working" || state === "listening";
  }

  #emitStatus(): void {
    const status = this.getStatus();
    for (const listener of this.#statusListeners) {
      listener(status);
    }
    this.emit("status", status);
    this.#hostEvents.publish({
      kind: "status.changed",
      summary: `Skydive ${status.state} (${this.#buddyState})`,
      metadata: {
        launcherState: status.state,
        buddyState: this.#buddyState,
        mode: status.mode,
        companionConnected: status.companionConnected,
        ...(status.error ? { hasError: true } : {}),
      },
    });
  }
}
