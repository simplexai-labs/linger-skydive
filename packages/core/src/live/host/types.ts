/**
 * Host option, setting-reply, and turn-result contracts for `LiveSkydiveHost`
 * (spec §13). Self-contained inside `live/host/` so Wave 3 can delete
 * `engine/skydive-engine.ts` and `engine/planner-loop.ts` cleanly.
 */

import type { SkydiveHostEventBus } from "../../engine/host-event-bus.js";
import type { ModelAdapter, ModelAdapterConfig } from "../../models/adapters.js";
import type { ParsedCommand } from "../../parser/line-parser.js";
import type { DesktopActuatorLeaseManager } from "../../protocol/contracts.js";
import type {
  CaptureStateData,
  ComputerCommandResultsData,
  SkydiveCaptureLifecycleState,
  SkydiveControlOption,
  SkydiveLogger,
  SkydiveSafetyOutcome,
  SkydiveSettingsSection,
} from "../../protocol/types.js";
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
  XaiLiveEndpointConfig,
} from "../../voice/index.js";
import type { LiveMetricsTargetOs } from "../metrics.js";
import type { LiveParams } from "../params.js";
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

/**
 * Structurally satisfies legacy `TurnRunResult` consumers (VoiceSession
 * delegated turns, CLI demo checks, arena harness) without importing from
 * `engine/planner-loop.ts`.
 */
export interface LiveHostTurnResult {
  readonly turnId: string;
  readonly ok: boolean;
  readonly doneSummary?: string;
  readonly cancelledReason?: string;
  readonly errorCode?: string;
  readonly error?: string;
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
  submitPartial(text: string): Promise<LiveTaskCompletedEvent | undefined> | void;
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
  ): Promise<LiveIngestedFrameOutcome | undefined> | LiveIngestedFrameOutcome | undefined;
  clear?(): void;
}

export interface LiveTriggerRouterController {
  onFrameIngested(frame: LiveFrame, diffRatio?: number): Promise<void> | void;
  onPartialTranscript(text: string): Promise<void> | void;
  onFinalTranscript(text: string): Promise<LiveTaskCompletedEvent | void> | void;
  onTypedText(text: string): Promise<LiveTaskCompletedEvent | void> | void;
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
  readonly grantedWorkspaceRoots?: () => readonly string[];
  readonly connectorActionCatalog?: () => ConnectorActionCatalog;
  readonly hostEventBus?: SkydiveHostEventBus;
  readonly hostEventExtraSecrets?: () => readonly string[];
  readonly allowHardwareVerifiedSpeakerFullDuplex?: boolean;
  readonly targetOs?: LiveMetricsTargetOs;
  readonly episodicVaultPath?: string;
  readonly episodicVaultKey?: Uint8Array;
  readonly speechHoldTimeoutMs?: number;
  readonly turnTimeoutMs?: number;
  readonly nowMs?: LiveClock;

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

  // Deprecated legacy options accepted and ignored for step-1 source compatibility (spec §13).
  /** @deprecated Removed in live runtime. */
  readonly fastDecider?: unknown;
  /** @deprecated Removed in live runtime. */
  readonly enableModelFastDecider?: boolean;
  /** @deprecated Removed in live runtime. */
  readonly enableLiveTyping?: boolean;
  /** @deprecated Removed in live runtime. */
  readonly voiceRouterModel?: VoiceRouterModel;
  /** @deprecated Removed in live runtime. */
  readonly voiceRouterTimeoutMs?: number;
  /** @deprecated Removed in live runtime. */
  readonly awaitCommandResults?: boolean;
  /** @deprecated Removed in live runtime. */
  readonly commandResultTimeoutMs?: number;
  /** @deprecated Removed in live runtime. */
  readonly maxTurns?: number;
  /** @deprecated Removed in live runtime. */
  readonly settleTimeoutMs?: number;
  /** @deprecated Removed in live runtime. */
  readonly enableTwoStageRoiRefinement?: boolean;
  /** @deprecated Removed in live runtime. */
  readonly cropRoi?: unknown;
  /** @deprecated Removed in live runtime. */
  readonly dualGearDriver?: unknown;
  /** @deprecated Removed in live runtime. */
  readonly enableDualGearInMainLoop?: boolean;
  /** @deprecated Removed in live runtime. */
  readonly tuning?: unknown;
  /** @deprecated Removed in live runtime. */
  readonly unrestrictedExecution?: boolean;
  /** @deprecated Removed in live runtime. */
  readonly disableDefaultOptimizations?: boolean;
  /** @deprecated Removed in live runtime. */
  readonly connectionWarmupEnabled?: boolean;
  /** @deprecated Removed in live runtime. */
  readonly allowVerifiedRequestedRepeat?: boolean;
  /** @deprecated Removed in live runtime. */
  readonly carryProgressAcrossTaskTurns?: boolean;
  /** @deprecated Removed in live runtime. */
  readonly enforceTargetSwapPreDownGuard?: boolean;
  /** @deprecated Removed in live runtime. */
  readonly allowExtendedAnnotationAliases?: boolean;
  /** @deprecated Removed in live runtime. */
  readonly formatActionLabels?: boolean;
  /** @deprecated Removed in live runtime. */
  readonly enforceStrictInterruptionReleaseFence?: boolean;
  /** @deprecated Removed in live runtime. */
  readonly requirePostInterruptFreshFrame?: boolean;
  /** @deprecated Removed in live runtime. */
  readonly replanOnMidTurnDisplaySwitch?: boolean;
  /** @deprecated Removed in live runtime. */
  readonly axCandidateSelectorMode?: unknown;
  /** @deprecated Removed in live runtime. */
  readonly axCandidateSelectorOptions?: unknown;
  /** @deprecated Removed in live runtime. */
  readonly speculativeControlPreselectMode?: unknown;
  /** @deprecated Removed in live runtime. */
  readonly compactionPolicy?: unknown;
  /** @deprecated Removed in live runtime. */
  readonly enableIdlePersistentMotionFilter?: boolean;
  /** @deprecated Removed in live runtime. */
  readonly enable80msSettlerQuietWindow?: boolean;
  /** @deprecated Removed in live runtime. */
  readonly roiGroundingCacheMode?: unknown;
  /** @deprecated Removed in live runtime. */
  readonly roiGroundingCacheOptions?: unknown;
  /** @deprecated Removed in live runtime. */
  readonly midTurnSteerPolicy?: unknown;
  /** @deprecated Removed in live runtime. */
  readonly dualSessionArbiterMode?: unknown;
  /** @deprecated Removed in live runtime. */
  readonly secondaryLaneModel?: unknown;
}
