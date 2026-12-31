/**
 * Host option, setting-reply, and turn-result contracts for `LiveSkydiveHost`
 * (spec §13).
 */

import type { SkydiveHostEventBus } from "../../engine/host-event-bus.js";
import type {
  ModelAdapter,
  ModelAdapterConfig,
} from "../../models/adapters.js";
import type { ParsedCommand } from "../../parser/line-parser.js";
import type { DesktopActuatorLeaseManager } from "../../protocol/contracts.js";
import type {
  CaptureStateData,
  ComputerCommandResultsData,
  SkydiveCaptureLifecycleState,
  SkydiveControlOption,
  SkydiveLogger,
  SkydiveMode,
  SkydivePermissionName,
  SkydivePermissionsStatus,
  SkydiveSafetyOutcome,
  SkydiveSettingsSection,
} from "../../protocol/types.js";
import type {
  BackgroundDelegationTier,
  HandoffReason,
  HostDelegateBackgroundResolution,
  HostDelegateBackgroundTaskEvent,
  StuckFallbackSignal,
} from "../../host-bridge/hybrid-protocol.js";
import type {
  ConnectorActionCatalog,
  SkydiveDelegationHandler,
} from "../../safety/delegation.js";
import type { AppNotesStore } from "../../settings/app-notes.js";
import type { SkydiveSettingsState } from "../../settings/schema.js";
import type { AccountStorageOptions } from "../../storage/account-database.js";
import type { SkydiveCompanionTransport } from "../../transport/companion-transport.js";
import type {
  NeuralVadFactory,
  SkydiveVoiceRuntimeConfig,
  SttAdapter,
  TtsAdapter,
  VoiceRouterModel,
  VoiceIntentClassifier,
  XaiLiveEndpointConfig,
} from "../../voice/index.js";
import type { LiveMetricsTargetOs } from "../metrics.js";
import type { LiveParams } from "../params.js";
import type { LiveShellRunner } from "../slow-gear.js";
import type {
  LiveClock,
  LiveExecutor,
  LiveFrame,
  LiveFrameSource,
  LiveLoopEventListener,
  LiveLoopState,
  LiveModel,
  LiveTaskCompletedEvent,
  LiveTaskSource,
  LiveTaskStatus,
} from "../types.js";

export type LiveExecutedVerdictRule =
  | "guide_mode"
  | "text_focus"
  | "rule1_hard_deny"
  | "rule2_protected_app"
  | "rule2_secure_input"
  | "rule3_always_confirm"
  | "rule4_fast_decider"
  | "non_acting";

export interface LiveExecutedRecordVerdict {
  readonly outcome: SkydiveSafetyOutcome;
  readonly risk: number;
  readonly rule: LiveExecutedVerdictRule;
  readonly reason: string;
}

export interface LiveExecutedCommandRecord {
  readonly cmdId: string;
  readonly command: ParsedCommand;
  readonly verdict: LiveExecutedRecordVerdict;
  readonly executed: boolean;
  readonly commandResult?: ComputerCommandResultsData;
}

export interface LiveTurnParseError {
  readonly line: string;
  readonly code: string;
  readonly error: string;
}

export interface LiveHostTurnTelemetry {
  readonly turnsUsed: number;
  readonly firstOutputMs?: number;
  readonly ttfaMs?: number;
  readonly totalMs: number;
  readonly inputTokens: number;
  readonly inputTokensReported?: boolean;
  readonly cachedInputTokens?: number;
  readonly outputTokens: number;
  readonly parseErrorCount: number;
  readonly emptyActionCount: number;
  readonly validationRetryCount: number;
}

export interface LiveHostDelegationInfo {
  readonly handoffId: string;
  readonly tier: BackgroundDelegationTier;
  readonly reason: HandoffReason;
  readonly stuckSignal?: StuckFallbackSignal;
  readonly receiptCount: number;
}

/**
 * Turn execution result returned by `LiveSkydiveHost.runTurn(...)` (used by
 * VoiceSession delegated turns, CLI demo checks, and Arena evaluation).
 */
export interface LiveHostTurnResult {
  readonly turnId: string;
  readonly ok: boolean;
  readonly status?: LiveTaskStatus;
  readonly doneSummary?: string;
  /** A tentative done is still in the audit log but was withdrawn during review or at exit. */
  readonly supersededDone?: boolean;
  readonly cancelledReason?: string;
  readonly errorCode?: string;
  readonly error?: string;
  readonly delegated?: LiveHostDelegationInfo;
  readonly records: readonly LiveExecutedCommandRecord[];
  readonly parseErrors: readonly LiveTurnParseError[];
  readonly telemetry?: LiveHostTurnTelemetry;
}

export interface LiveSettingUpdateReply {
  readonly ok: boolean;
  readonly sections: readonly SkydiveSettingsSection[];
  readonly settings: readonly SkydiveSettingsSection[];
  readonly state: SkydiveSettingsState;
  readonly warning?: string;
  readonly error?: string;
}

export interface LiveCapturePowerSnapshot {
  readonly hostState: SkydiveCaptureLifecycleState;
  readonly epoch: number;
  readonly windowShareActive: boolean;
  readonly companionState?: CaptureStateData;
}

export interface LiveCaptureHibernateResult {
  readonly hibernated: boolean;
  readonly epoch: number;
  readonly companionAcked: boolean;
  readonly drainedHost: boolean;
}

export interface SkydivePermissionBlockInfo {
  readonly missing: readonly SkydivePermissionName[];
  readonly relaunchRequired: boolean;
  readonly mode: SkydiveMode;
  readonly source: LiveTaskSource | "open";
  readonly permissions: SkydivePermissionsStatus;
}

export interface LivePushInput {
  readonly speech?: string;
  readonly frame?: LiveFrame;
  readonly ratio?: number;
}

export interface LiveLoopController {
  readonly state: LiveLoopState;
  submitTask(
    text: string,
    source?: LiveTaskSource,
  ): Promise<LiveTaskCompletedEvent>;
  submitPartial(
    text: string,
  ): Promise<LiveTaskCompletedEvent | undefined> | void;
  submitScreenWatch(
    frame: LiveFrame,
    ratio: number,
  ): Promise<LiveTaskCompletedEvent | undefined> | void;
  pushLive(input: LivePushInput): void;
  stop(reason: string): Promise<void> | void;
  softPause(paused: boolean): void;
  onEvent?(listener: LiveLoopEventListener): () => void;
  setWatches?(items: readonly string[]): void;
  getWatches?(): readonly string[];
}

export interface LiveIngestedFrameOutcome {
  readonly frame: LiveFrame;
  readonly diffRatio: number;
}

export interface LiveFrameStoreController extends LiveFrameSource {
  ingestCompanionFrame(
    jpeg: Uint8Array,
    meta: {
      readonly seq: number;
      readonly frameGen: number;
      readonly ts: number;
      readonly width?: number;
      readonly height?: number;
      readonly captureMonotonicMs?: number;
      readonly pointerMarker?: [number, number];
      readonly secureInput?: boolean;
      readonly frontmostApp?: string;
    },
  ):
    | Promise<LiveIngestedFrameOutcome | undefined>
    | LiveIngestedFrameOutcome
    | undefined;
  clear?(): void;
}

export interface LiveTriggerRouterController {
  onFrameIngested(frame: LiveFrame, diffRatio?: number): Promise<void> | void;
  onPartialTranscript(text: string): Promise<void> | void;
  onFinalTranscript(
    text: string,
  ): Promise<LiveTaskCompletedEvent | void> | void;
  onTypedText(text: string): Promise<LiveTaskCompletedEvent | void> | void;
  onStop?(): void;
  setSpeaking?(speaking: boolean): void;
  setEscPaused?(paused: boolean): void;
  recordAction?(atMs?: number): void;
  addWatch?(request: string): void;
  removeWatch?(request: string): boolean;
  setWatchEnabled?(enabled: boolean): void;
  getWatches?(): readonly string[];
}

export interface LiveSkydiveHostOptions extends AccountStorageOptions {
  readonly enabled?: boolean;
  readonly transport?: SkydiveCompanionTransport;
  readonly socketPath?: string;
  readonly baseDir?: string;
  readonly authToken?: string;
  readonly authTimeoutMs?: number;
  readonly idleCaptureHibernateMs?: number;
  readonly captureDrainTimeoutMs?: number;
  readonly proactiveWatchEnabled?: boolean;
  readonly logger?: SkydiveLogger;
  readonly settingsDefaults?: Partial<SkydiveSettingsState>;
  readonly settings?: Partial<SkydiveSettingsState>;
  readonly modelAdapter?: ModelAdapter;
  readonly modelConfigResolver?: (
    settings: SkydiveSettingsState,
  ) => ModelAdapterConfig;
  readonly fallbackModelAdapters?: readonly ModelAdapter[];
  readonly sttAdapter?: SttAdapter;
  readonly ttsAdapter?: TtsAdapter;
  readonly xaiConfig?: XaiLiveEndpointConfig;
  /** A host may explicitly disable microphone input, including native dictation. */
  readonly voiceInputEnabled?: () => boolean;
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
  readonly actuatorLeaseManager?: DesktopActuatorLeaseManager;
  readonly actuatorLeaseTtlMs?: number;
  readonly preemptActuatorLease?: boolean;
  readonly excludedWindowIds?: readonly number[];
  readonly delegationHandler?: SkydiveDelegationHandler;
  /** Disable built-in PlaywrightBackgroundWorkerPool when hosted by Linger (`--host-ipc`). */
  readonly allowPlaywrightPool?: boolean;
  /** Async pre-HID barrier hook for thin-host external foreground lease confirmation. */
  readonly onBeforePhysicalInput?: (info: {
    readonly cmdId: string;
    readonly summary: string;
    readonly mode: SkydiveMode;
    readonly signal: AbortSignal;
  }) =>
    | Promise<{ readonly allowed: boolean; readonly reason?: string } | void>
    | { readonly allowed: boolean; readonly reason?: string }
    | void;
  /** Bridge forwarding pre-observation trusted background delegations to the host IPC peer. */
  readonly backgroundDelegationBridge?: (
    event: HostDelegateBackgroundTaskEvent,
  ) => Promise<HostDelegateBackgroundResolution>;
  /** Optional readiness predicate indicating whether a capable host peer accepts background delegations. */
  readonly isBackgroundDelegationReady?: () => boolean;
  readonly grantedWorkspaceRoots?: () => readonly string[];
  readonly connectorActionCatalog?: () => ConnectorActionCatalog;
  readonly hostEventBus?: SkydiveHostEventBus;
  readonly hostEventExtraSecrets?: () => readonly string[];
  readonly allowHardwareVerifiedSpeakerFullDuplex?: boolean;
  /** Optional controlled shell runner for Slow Gear (e.g. `createSafeBashRunner()` in standalone mode). */
  readonly shellRunner?: LiveShellRunner;
  /** Enable `linger-blob://<sha24>` session frame deduplication against a `linger-skydive dedup-gateway`. */
  readonly frameDedup?: boolean;
  /** Execute `open_app` / `open_url` directly on macOS Host (defaults true for real UDS companion on darwin). */
  readonly enableHostDirectOpen?: boolean;
  /** Fall back to macOS `screencapture` if companion hasn't delivered a frame yet (defaults true for real UDS companion on darwin). */
  readonly enableLocalScreenCaptureFallback?: boolean;
  readonly targetOs?: LiveMetricsTargetOs;
  readonly episodicVaultPath?: string;
  readonly episodicVaultKey?: Uint8Array;
  /** Auto-detect by default. "strict" requires calibration. False disables discovery. */
  readonly voiceIntent?: VoiceIntentClassifier | "strict" | false;
  readonly speechHoldTimeoutMs?: number;
  readonly turnTimeoutMs?: number;
  readonly nowMs?: LiveClock;
  readonly hostPermissionChecker?: () =>
    | Partial<SkydivePermissionsStatus>
    | undefined;
  readonly onPermissionBlocked?: (
    info: SkydivePermissionBlockInfo,
  ) => void | Promise<void>;

  // Test-only dependency injection hooks (spec §1 & §16.1).
  readonly params?: Partial<LiveParams>;
  readonly useNeuralVad?: boolean;
  readonly neuralVadFactory?: NeuralVadFactory | false;
  readonly liveModel?: LiveModel;
  readonly liveModelFactory?: (resolved: {
    readonly config: ModelAdapterConfig;
    readonly settings: SkydiveSettingsState;
  }) => LiveModel;
  readonly liveExecutor?: LiveExecutor;
  readonly liveFrameStore?: LiveFrameStoreController;
  readonly liveLoop?: LiveLoopController;
  readonly liveTriggerRouter?: LiveTriggerRouterController;
  readonly voiceRouterModel?: VoiceRouterModel;
  readonly voiceRouterTimeoutMs?: number;
}
