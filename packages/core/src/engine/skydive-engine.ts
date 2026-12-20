import { randomUUID } from "node:crypto";
import { EventEmitter } from "node:events";
import {
  DisplayFrameFence,
  FrameRing,
  MultiDisplayComposition,
  resolveEffectiveCoordinateSpace,
  type CompleteFrame,
} from "../display/composition.js";
import {
  FakeModelAdapter,
  createModelAdapter,
  createTaggedSessionHistoryEntry,
  supportsCodexCommandStream,
  type ModelAdapter,
  type ModelAdapterConfig,
  type SkydiveSessionHistoryEntry,
} from "../models/adapters.js";
import { closeAllCodexAppServers } from "../models/codex-app-server.js";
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
  type CaptureStateData,
  type CompanionToHostMessage,
  type ComputerCommandItem,
  type DesktopActuatorLease,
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
  HeuristicFastDecider,
  ModelFastDecider,
  type FastDecider,
  type SkydiveActionProvenance,
} from "../safety/fast-decider.js";
import { SafetyGate } from "../safety/safety-gate.js";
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
  normalizeTranscriptForRouteCache,
  routeDecisionToScriptedLines,
  type SkydiveVoiceRuntimeConfig,
  type SttAdapter,
  type TtsAdapter,
  type VoiceRouteDecision,
  type VoiceRouterModel,
  type VoiceSessionOwnerSnapshot,
  type VoiceTrackId,
  type XaiLiveEndpointConfig,
} from "../voice/index.js";
import {
  SkydiveHostEventBus,
  type SkydiveHostEvent,
  type SkydiveSnapshotConsentState,
} from "./host-event-bus.js";
import { InstantCommandMatcher } from "./instant-commands.js";
import { resolveTier0Command } from "./tier0-resolver.js";
import {
  PlannerLoop,
  type PlannerDispatchSink,
  type TurnRunResult,
} from "./planner-loop.js";

const DEFAULT_SPEAKER_ECHO_TAIL_MS = 450;
const PCM16_24K_BYTES_PER_MS = 48;

export interface SkydiveEngineOptions {
  readonly enabled?: boolean;
  readonly transport?: SkydiveCompanionTransport;
  readonly socketPath?: string;
  readonly baseDir?: string;
  readonly authToken?: string;
  readonly authTimeoutMs?: number;
  readonly idleCaptureHibernateMs?: number;
  readonly captureDrainTimeoutMs?: number;
  readonly logger?: SkydiveLogger;
  readonly settings?: Partial<SkydiveSettingsState>;
  readonly modelAdapter?: ModelAdapter;
  readonly modelConfigResolver?: (
    settings: SkydiveSettingsState,
  ) => ModelAdapterConfig;
  readonly fastDecider?: FastDecider;
  readonly enableModelFastDecider?: boolean;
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
  readonly getReusedVoiceKeyProvider?: () => "xai" | "openai" | undefined;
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
   * Defaults to `false` (speaker echo protection stays ON) until hardware gate
   * verification unlocks full-duplex.
   */
  readonly allowHardwareVerifiedSpeakerFullDuplex?: boolean;
  readonly nowMs?: () => number;
}

function isReleaseAllCleanupCommands(
  cmds: readonly ComputerCommandItem[],
): boolean {
  return (
    cmds.length > 0 &&
    cmds.every(
      (cmd) =>
        cmd.verb.toLowerCase() === "release" &&
        String(cmd.args[0] ?? "").toLowerCase() === "all",
    )
  );
}

export class SkydiveEngine extends EventEmitter {
  readonly #logger: SkydiveLogger;
  readonly #nowMs: () => number;
  readonly #server: SkydiveCompanionTransport;
  readonly #udsServer: SkydiveControlServer | undefined;
  readonly #idleCaptureHibernateMs: number;
  readonly #captureDrainTimeoutMs: number;
  #capturePowerState: SkydiveCaptureLifecycleState = "active";
  #capturePowerEpoch = 0;
  #capsuleVisible = false;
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
  readonly #instantMatcher = new InstantCommandMatcher();
  readonly #voiceRouter: VoiceIntentRouter;
  readonly #speechHoldTimeoutMs: number;
  readonly #voice: VoiceSessionController;
  readonly #explicitFastDecider: FastDecider | undefined;
  readonly #enableModelFastDecider: boolean;
  readonly #enableLiveTyping: boolean;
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
  #driveLeaseSeq = 0;
  #leaseHeartbeatTimer: ReturnType<typeof setInterval> | undefined;
  #excludedWindowIds: readonly number[] = [];
  #reconfigEpoch = 0;
  #reconfigInFlight = 0;
  #reconfigTail: Promise<void> = Promise.resolve();
  #voiceReconfigTail: Promise<void> = Promise.resolve();
  #safetyGate: SafetyGate;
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
    | (() => "xai" | "openai" | undefined)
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
  #sessionId = randomUUID();
  #sessionHistory: SkydiveSessionHistoryEntry[] = [];
  #launcherState: SkydiveLauncherState = "closed";
  #buddyState: SkydiveBuddyState = "idle";
  #settingsReady = true;
  #companionConnected = false;
  #companionCapabilities = new Set<string>();
  #negotiatedCapabilities: NegotiatedSkydiveCapabilities =
    negotiateSkydiveCapabilities(DEFAULT_HOST_CAPABILITIES, []);
  #companionMicState: SkydiveMicState = "off";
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
  #speechHoldTimer: ReturnType<typeof setTimeout> | undefined;
  #speculativeRoute:
    | {
        readonly gen: number;
        readonly normalizedText: string;
        readonly abort: AbortController;
        readonly promise: Promise<VoiceRouteDecision>;
      }
    | undefined;
  #lastError: string | undefined;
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
    this.#enabled = options.enabled ?? true;
    this.#settings = createSkydiveSettingsState(options.settings);
    this.#modelConfigResolver = options.modelConfigResolver;
    this.#voiceConfigResolver = options.voiceConfigResolver;
    this.#isPlannerEndpointRemote = options.isPlannerEndpointRemote;
    this.#getReusedVoiceKeyProvider = options.getReusedVoiceKeyProvider;
    this.#getReusedByokSummary = options.getReusedByokSummary;
    this.#getProviderChoices = options.getProviderChoices;
    this.#getModelChoices = options.getModelChoices;
    this.#appNotes = options.appNotesStore ?? new AppNotesStore();
    this.#explicitFastDecider = options.fastDecider;
    this.#enableModelFastDecider = options.enableModelFastDecider ?? true;
    this.#enableLiveTyping = options.enableLiveTyping ?? false;
    this.#allowHardwareVerifiedSpeakerFullDuplex =
      options.allowHardwareVerifiedSpeakerFullDuplex ?? false;
    this.#actuatorLeaseTtlMs =
      options.actuatorLeaseTtlMs ?? DEFAULT_ACTUATOR_LEASE_TTL_MS;
    this.#preemptActuatorLease = options.preemptActuatorLease ?? true;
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

    const initialModel =
      options.modelAdapter ?? this.#buildModelFromSettings(this.#settings);
    this.#safetyGate = this.#buildSafetyGateForModel(initialModel);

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
      sendSafetyStarted: (cmdId) => {
        this.#server.sendJson("computer.safety.started", {
          cmd_id: cmdId,
          outcome: "allow",
          reason: "assessing",
        });
      },
      sendSafetyFinished: (cmdId, verdict) => {
        this.#server.sendJson("computer.safety.finished", {
          cmd_id: cmdId,
          outcome: verdict.outcome,
          risk: verdict.risk,
          reason: verdict.reason,
        });
        if (verdict.outcome === "block") {
          this.#hostEvents.publish({
            kind: "safety.blocked",
            summary: `Blocked unsafe command (${cmdId}): ${verdict.reason}`,
            metadata: {
              cmdId,
              risk: verdict.risk,
              reason: verdict.reason,
            },
          });
        }
      },
      sendCommands: (data) => {
        if (data.mode === "drive" && !isReleaseAllCleanupCommands(data.cmds)) {
          const activeLease = this.#activeDriveLease;
          if (!activeLease) {
            this.#planner.cancelActiveTurn("lease_preempted");
            return false;
          }
          const validation = this.#actuatorLeaseManager.validateEpoch(
            "skydive",
            activeLease.epoch,
          );
          if (!validation.ok) {
            this.#planner.cancelActiveTurn(
              validation.code === "STALE_LEASE_EPOCH"
                ? "stale_lease_epoch"
                : "lease_preempted",
            );
            return false;
          }
          return this.#server.sendJson("computer.commands", {
            ...data,
            lease_epoch: validation.lease.epoch,
          });
        }
        return this.#server.sendJson("computer.commands", data);
      },
      sendHold: (data) => {
        if (!this.#companionCapabilities.has("hold_epoch")) return false;
        return this.#server.sendJson("computer.hold", data);
      },
      sendInspectRequest: (data) => {
        this.wakeCapture("inspect_request");
        return this.#server.sendJson("computer.inspect.request", data);
      },
      sendConfirmRequest: (confirmId, cmdId, summary, countdownS, binding) => {
        // Inject confirmation state silently as a system note (no mid-turn
        // `response.create` to avoid speaker echo-gate stop blackouts, P1.3).
        this.#voice.noteContext(
          `On-screen confirmation requested (${confirmId}): ${summary}`,
        );
        this.#server.sendJson("confirm.request", {
          confirm_id: confirmId,
          cmd_id: cmdId,
          summary,
          countdown_s: countdownS,
          ...(binding?.sessionId !== undefined
            ? { session_id: binding.sessionId }
            : {}),
          ...(binding?.turnId !== undefined ? { turn_id: binding.turnId } : {}),
          ...(binding?.actionId !== undefined
            ? { action_id: binding.actionId }
            : {}),
          ...(binding?.expiresAtMs !== undefined
            ? { expires_at_ms: binding.expiresAtMs }
            : {}),
        });
      },
      sendSay: (text, speak) => {
        this.#dispatchSay(text, speak);
      },
      sendInkDraw: (data) => {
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
      awaitCommandResults: options.awaitCommandResults ?? false,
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
            linePreview: ev.line.slice(0, 120),
          },
        });
      },
      nowMs: this.#nowMs,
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
        this.#buddyState === "thinking" ||
        this.#buddyState === "working",
      isAgentSpeaking: () => this.#companionSpeaking || this.#ttsStreaming,
      isSpeakerEchoGated: () => this.#isSpeakerEchoGated(),
      onSendAudioClear: (reason, clearedBeforeSeq) => {
        this.#clearPlaybackEchoState();
        this.#abortStreamingTts();
        this.#server.sendJson("audio.clear", {
          reason,
          cleared_before_seq: clearedBeforeSeq,
        });
      },
      onSendTtsPcmChunk: (pcm24k) => {
        this.#sendTtsBinaryChunk(pcm24k);
      },
      onTranscript: (text) => {
        this.emit("voiceTranscript", text);
        void this.#handleVoiceUtterance(text);
      },
      onRealtimeTranscript: (text, isFinal) => {
        const trimmed = text.trim();
        if (!trimmed) return;
        if (isFinal) {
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
        const trimmed = text.trim();
        if (!trimmed || !this.#server.isClientConnected) return;
        this.#server.sendJson("say", { text: trimmed, speak: false });
      },
      onSpeechOnset: (seq) => {
        this.#handleVoiceSpeechOnset(seq);
      },
      onSpeculativeTranscript: (text, gen) => {
        this.#startSpeculativeRoute(text, gen);
      },
      onSpeculativeCancelled: () => {
        this.#cancelSpeculativeRoute();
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
      onStopRequested: (reason) => {
        this.stopSession(reason);
      },
      onBargeIn: () => {
        this.#abortStreamingTts();
        this.#cancelTurnWithCompanion("user_barge_in");
      },
      onVoiceError: (code) => {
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
        (cfg) => this.reconfigureVoice(cfg),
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

  get appNotes(): AppNotesStore {
    return this.#appNotes;
  }

  clearSessionHistory(): void {
    this.#sessionHistory = [];
  }

  getSessionHistory(): readonly SkydiveSessionHistoryEntry[] {
    return this.#pruneSessionHistory();
  }

  #pruneSessionHistory(): readonly SkydiveSessionHistoryEntry[] {
    const now = this.#nowMs();
    this.#sessionHistory = this.#sessionHistory.filter(
      (entry) => now <= entry.expiresAtMs,
    );
    return this.#sessionHistory;
  }

  #recordSessionTurn(userText: string, result: TurnRunResult): void {
    const trimmed = userText.trim();
    if (!trimmed) return;
    const executedCommands = result.records
      .filter(
        (r) =>
          r.executed &&
          r.command.verb !== "done" &&
          r.command.verb !== "say" &&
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
        summary: result.doneSummary,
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
    const run = async (): Promise<void> => {
      const wasMicActive =
        this.#companionMicState === "listening" || this.#voice.isRecording;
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
      if (resolved.configError) {
        this.#lastError = resolved.configError;
      } else if (
        this.#lastError?.startsWith("xai_") ||
        this.#lastError?.startsWith("openai_") ||
        this.#lastError?.startsWith("realtime_") ||
        this.#lastError?.startsWith("local_voice_") ||
        this.#lastError === "ptt_stt_unconfigured"
      ) {
        this.#lastError = undefined;
      }
      await this.#voice.reconfigure(resolved);
      if (this.#server.isClientConnected) {
        this.#server.sendJson("settings.response", {
          request_id: randomUUID(),
          voice_stt_mode: this.#resolvedVoiceSttMode(),
        });
      }
      if (resolved.voiceMode === "off" || resolved.configError) {
        this.controlCompanionMic("stop", false);
      } else if (wasMicActive) {
        if (this.controlCompanionMic("stop", false)) {
          this.controlCompanionMic("start");
        } else {
          this.#voice.handleAudioStart(24_000);
        }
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
      (this.#voice.voiceMode !== "off" && this.#voice.hasSttAdapter)
    ) {
      return "server";
    }
    return "native";
  }

  controlCompanionMic(
    action: SkydiveMicControlAction,
    commit?: boolean,
  ): boolean {
    if (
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

  getCompanionPlaybackGeneration(): number {
    return this.#companionPlaybackGen;
  }

  isCompanionAecFullDuplexActive(): boolean {
    return this.#companionAecFullDuplex;
  }

  async start(): Promise<string> {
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
    const deadline = performance.now() + Math.max(60, timeoutMs);
    this.#clearIdleHibernateTimer();
    this.#capturePowerEpoch += 1;
    this.#flushCaptureStateWaiters(undefined);
    this.#cancelSpeculativeRoute();
    this.#releaseSpeechHold();
    this.#voiceRouter.reset();
    this.#clearPlaybackEchoState();
    this.#abortStreamingTts();
    this.#planner.cancelActiveTurn(reason);
    this.#releaseDriveLease("shutdown");
    this.#offLeaseReleased?.();
    this.#offLeaseReleased = undefined;
    if (this.#ownsLeaseManager) {
      this.#actuatorLeaseManager.dispose();
    }
    const drainBudget = Math.max(
      25,
      Math.min(120, deadline - performance.now()),
    );
    await this.#planner.waitForIdle(drainBudget);
    this.#planner.getModelAdapter().release?.();
    closeAllCodexAppServers();
    if (this.#server.isClientConnected) {
      this.#server.sendJson("turn.cancel", { reason });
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
    this.#capsuleVisible = false;
    this.#clearPlaybackEchoState();
    this.#audioOutputRoute = "speaker";
    this.#launcherState = "closed";
    this.#buddyState = "idle";
    const voiceBudget = Math.max(
      40,
      Math.min(200, deadline - performance.now()),
    );
    await this.#voice.close(voiceBudget);
    const serverBudget = Math.max(40, deadline - performance.now());
    await this.#server.close(serverBudget);
    this.#emitStatus();
    this.#hostEvents.dispose();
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
    this.#capsuleVisible = true;
    this.wakeCapture("capsule_open");
    if (this.#launcherState === "closed") {
      this.#launcherState = "visible";
    }
    if (this.#companionConnected) this.#prepareModel();
    this.#server.sendJson("ui.visibility", {
      visible: true,
      open_composer: openComposer,
      anchor,
    });
    if (
      this.#settings.opensWithVoice &&
      this.#companionCapabilities.has("mic_control") &&
      this.#companionMicState !== "listening" &&
      this.#companionMicState !== "starting"
    ) {
      this.#server.sendJson("mic.control", { action: "start" });
    }
    this.#emitStatus();
  }

  hide(): void {
    this.#capsuleVisible = false;
    this.#launcherState = "closed";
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

  wakeCapture(reason = "activity"): void {
    this.#clearIdleHibernateTimer();
    this.#capturePowerEpoch += 1;
    this.#flushCaptureStateWaiters(undefined);
    const neededCompanionWake =
      this.#capturePowerState !== "active" ||
      this.#companionCaptureState?.state === "hibernated" ||
      this.#companionCaptureState?.state === "draining";
    this.#capturePowerState = "active";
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
      !this.#capsuleVisible &&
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
      this.#capsuleVisible ||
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

    if (!this.#negotiatedCapabilities.supportsCaptureIdleHibernate) {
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

    const sent = this.#server.sendJson("capture.power", {
      state: "hibernate",
      reason,
      drain_timeout_ms: companionDrainBudget,
      request_id: requestId,
    });
    if (!sent) {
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
      this.#capsuleVisible ||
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

    if (ackState?.state !== "hibernated") {
      this.#capturePowerState = "active";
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
      this.#capsuleVisible ||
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
        !this.#capsuleVisible &&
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
    this.#cancelSpeculativeRoute();
    this.#releaseSpeechHold();
    this.#voiceRouter.reset();
    this.#clearPlaybackEchoState();
    this.#abortStreamingTts();
    this.#voice.resetSession();
    this.#cancelTurnWithCompanion(reason);
    this.#releaseDriveLease(
      reason === "escape_killswitch" ? "escape_killswitch" : "completed",
    );
    this.#planner.getModelAdapter().release?.();
    this.#frameRing.clearSensitive();
    this.#buddyState = "idle";
    this.#lastError = undefined;
    this.#launcherState =
      this.#companionConnected && this.#launcherState !== "closed"
        ? "visible"
        : "closed";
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

  getSettings(): readonly SkydiveSettingsSection[] {
    return buildSkydiveSettingsSections(this.#settings, {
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

  get negotiatedCapabilities(): NegotiatedSkydiveCapabilities {
    return this.#negotiatedCapabilities;
  }

  setEnabled(enabled: boolean): void {
    if (this.#enabled === enabled) return;
    this.#enabled = enabled;
    if (!enabled) {
      this.stopSession("user_stop");
      this.hide();
      return;
    }
    this.#emitStatus();
  }

  updateSetting(
    id: string,
    value: string,
  ): {
    readonly ok: boolean;
    readonly sections: readonly SkydiveSettingsSection[];
    readonly error?: string;
  } {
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
    const result = applySkydiveSettingUpdate(this.#settings, id, value);
    if (!result.ok) {
      return {
        ok: false,
        sections: this.getSettings(),
        error: result.error,
      };
    }
    if (id === "mode" && this.#settings.mode !== result.nextState.mode) {
      this.#planner.cancelActiveTurn("mode_changed");
      this.#frameRing.clearSensitive();
    }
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
    if (
      id === "voiceMode" ||
      id === "xaiVoice" ||
      id === "voiceSttEnabled" ||
      id === "opensWithVoice" ||
      id === "systemPrompt"
    ) {
      if (this.#voiceConfigResolver) {
        void this.reconfigureVoice();
      } else if (id === "voiceMode") {
        void this.#voice.reconfigure({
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
          "pointerQuietPeriodMs",
          "clickQuietPeriodMs",
          "keyboardQuietPeriodMs",
          "pointerSpeedMode",
          "launcherShortcut",
          "enablePrivateSPI",
        ].includes(id)
      ) {
        this.#server.sendJson("settings.response", {
          request_id: randomUUID(),
          sections: id === "launcherShortcut" ? this.getSettings() : undefined,
          mode: this.#settings.mode,
          frame_rate: this.#settings.displayFrameRate,
          shows_cursor: this.#settings.compositeVideoCursor,
          quiet_periods: this.#currentQuietPeriods(),
          pointer_speed_mode: this.#settings.pointerSpeedMode,
          enable_private_spi: this.#settings.enablePrivateSPI,
        });
      }
      if (!this.#lastError) this.#prepareModel();
    }
    this.#emitStatus();
    return {
      ok: true,
      sections: this.getSettings(),
    };
  }

  setModelAdapter(adapter: ModelAdapter): void {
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
    if (this.#companionConnected) {
      this.#server.sendJson("ui.excluded_windows", {
        window_ids: this.#excludedWindowIds,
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
    this.#safetyGate = this.#buildSafetyGateForModel(adapter);
    this.#planner.setSafetyGate(this.#safetyGate);
  }

  #sendLeaseSnapshotToCompanion(lease: DesktopActuatorLease): void {
    if (
      !this.#companionConnected ||
      !this.#negotiatedCapabilities.supportsActuatorLeaseEpoch
    ) {
      return;
    }
    this.#server.sendJson("session.lease", {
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
      readonly submittedMonotonicMs?: number;
      readonly maxTurns?: number;
      readonly settleTimeoutMs?: number;
      readonly enableLiveTyping?: boolean;
      readonly singleActionConfirmed?: boolean;
      readonly scriptedInstantLines?: readonly string[];
      readonly allowSpokenReply?: boolean;
    } = {},
  ): Promise<TurnRunResult> {
    this.wakeCapture("turn_started");
    this.#activeTurnAllowSpokenReply =
      options.allowSpokenReply ??
      (this.#voice.voiceMode !== "off" && this.#voice.voiceMode !== "xai-live");
    const effectiveMode = options.mode ?? this.#settings.mode;
    let instant:
      | ReturnType<InstantCommandMatcher["prepare"]>
      | { readonly scriptedInstantLines: readonly string[] };
    let provenance: SkydiveActionProvenance | undefined;
    let singleActionConfirmed = options.singleActionConfirmed === true;
    if (
      options.scriptedInstantLines &&
      options.scriptedInstantLines.length > 0
    ) {
      instant = { scriptedInstantLines: options.scriptedInstantLines };
      provenance = "instant_command";
    } else if (
      this.#settings.instantCommandsEnabled &&
      !(effectiveMode === "background" && options.targetPid !== undefined)
    ) {
      const effectiveSpace = resolveEffectiveCoordinateSpace(
        this.#settings.coordinateSpace,
        this.#planner.getModelAdapter().provider,
      );
      if (effectiveMode !== "guide") {
        instant = this.#instantMatcher.prepare(prompt, effectiveSpace);
        if (instant) {
          provenance = "instant_command";
        }
      }
      if (!instant && options.requiresVision !== false) {
        const tier0 = resolveTier0Command({
          userText: prompt,
          mode: effectiveMode,
          coordinateSpace: effectiveSpace,
          frameMeta: this.#frameRing.latestComplete()?.meta,
          axElements: this.#frameRing.latestAx,
          isElementRiskyInMemory: (el, bundle) =>
            this.#safetyGate.isElementRiskyInMemory(el, bundle),
        });
        if (tier0) {
          instant = { scriptedInstantLines: tier0.lines };
          provenance = "tier0_resolver";
          singleActionConfirmed = true;
        }
      }
    }

    const noCompleteFrame = this.#frameRing.latestComplete() === undefined;
    const screenPermissionDenied =
      this.#permissions.screen_recording !== "granted" && noCompleteFrame;
    const privacySuppressedReason =
      !screenPermissionDenied && noCompleteFrame
        ? this.#composition.secureInput
          ? "secure_input"
          : isProtectedBundleId(this.#composition.frontmostBundleId)
            ? "protected_app"
            : undefined
        : undefined;
    const textOnlyFallback =
      options.requiresVision === undefined &&
      (screenPermissionDenied || privacySuppressedReason !== undefined) &&
      !instant;
    const fallbackNotice = screenPermissionDenied
      ? "Screen Recording permission is currently not granted, so no screenshot is attached. Answer conversational questions naturally using say and done. If the user asks to see or control the screen, briefly ask them to grant Screen Recording in Linger Settings -> Skydive and relaunch Linger, using say and done without issuing acting commands."
      : privacySuppressedReason === "secure_input"
        ? "A password or secure text field is currently focused on screen, so screen capture and input control are paused for privacy. Answer conversational questions naturally using say and done, or briefly ask the user to click outside the password field before continuing, using say and done without issuing acting commands."
        : "A protected system window (such as System Settings or Keychain) is currently frontmost, so screen capture and input control are paused for privacy. Answer conversational questions naturally using say and done, or briefly ask the user to switch to the app they want help with, using say and done without issuing acting commands.";
    const effectiveSystemPrompt = textOnlyFallback
      ? [this.#settings.systemPrompt.trim(), fallbackNotice]
          .filter((part) => part.length > 0)
          .join("\n\n")
      : this.#settings.systemPrompt || undefined;

    if (this.#reconfigEpoch > 0) {
      await this.#reconfigTail;
    }
    let acquiredDriveLease: DesktopActuatorLease | undefined;
    if (effectiveMode === "drive") {
      const turnLeaseId = `lease-skydive-${++this.#driveLeaseSeq}`;
      const acquireRes = this.#actuatorLeaseManager.acquire({
        owner: "skydive",
        leaseId: turnLeaseId,
        ttlMs: this.#actuatorLeaseTtlMs,
        preempt: this.#preemptActuatorLease,
      });
      if (!acquireRes.ok) {
        this.#lastError = "Desktop actuator lease is currently held";
        this.#emitStatus();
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
    const sessionHistory = this.#pruneSessionHistory();
    let result: TurnRunResult;
    try {
      result = await this.#planner.runTurn({
        userText: prompt,
        mode: effectiveMode,
        coordinateSpace: this.#settings.coordinateSpace,
        requiresVision: textOnlyFallback ? false : options.requiresVision,
        systemPrompt: effectiveSystemPrompt,
        sessionHistory: sessionHistory.length > 0 ? sessionHistory : undefined,
        provenance,
        targetBundleId: textOnlyFallback ? undefined : options.targetBundleId,
        targetPid: textOnlyFallback ? undefined : options.targetPid,
        submittedMonotonicMs: textOnlyFallback
          ? undefined
          : options.submittedMonotonicMs,
        maxTurns: textOnlyFallback ? 1 : options.maxTurns,
        settleTimeoutMs: options.settleTimeoutMs,
        enableLiveTyping: options.enableLiveTyping ?? this.#enableLiveTyping,
        singleActionConfirmed,
        ...instant,
      });
    } finally {
      if (
        acquiredDriveLease &&
        this.#activeDriveLease?.leaseId === acquiredDriveLease.leaseId &&
        this.#activeDriveLease.epoch === acquiredDriveLease.epoch
      ) {
        this.#releaseDriveLease("completed");
      }
    }
    if (!result.ok && result.error) {
      this.#lastError = result.error;
    } else {
      this.#lastError = undefined;
    }
    this.#recordSessionTurn(prompt, result);
    this.#hostEvents.publish({
      kind: result.ok ? "turn.completed" : "turn.failed",
      summary: result.ok
        ? (result.doneSummary ?? "Turn completed")
        : (result.error ?? result.cancelledReason ?? "Turn cancelled"),
      metadata: {
        turnId: result.turnId,
        ok: result.ok,
        mode: effectiveMode,
        actionsExecuted: result.records.length,
        ...(result.cancelledReason
          ? { cancelledReason: result.cancelledReason }
          : {}),
      },
    });
    const stats = result.telemetry;
    this.#logger.info("skydive.turn_finished", {
      ok: result.ok,
      cancelled: result.cancelledReason !== undefined,
      turns: stats?.turnsUsed,
      first_delta_ms: stats?.firstOutputMs,
      first_action_ms: stats?.ttfaMs,
      total_ms: stats?.totalMs,
      parse_errors: stats?.parseErrorCount,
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
            queue_ms:
              receipt.started_monotonic_ms - receipt.received_monotonic_ms,
            execution_ms:
              receipt.completed_monotonic_ms - receipt.started_monotonic_ms,
          },
        ];
      }),
      steps: stats?.steps?.map((step) => ({
        source: step.source,
        follow_limit: step.followLimit,
        label_read_ms: step.labelReadMs,
        action_frame: step.actionFrameSeq,
        frame: step.frameSeq,
        ax_frame: step.axFrameSeq,
        replaced_by_frame: step.replacedByFrameSeq,
        input_ready_ms: step.inputReadyMs,
        delta_ms: step.firstDeltaMs,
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
      })),
    });
    if (result.ok && this.#launcherState !== "closed") this.#prepareModel();
    if (!this.#capsuleVisible) {
      this.#armIdleHibernateIfEligible("idle_timeout_after_turn");
    }
    this.#emitStatus();
    return result;
  }

  async runDryRunCheck(prompt = "Run dry-run diagnostic check"): Promise<{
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
    const epochBefore = this.#reconfigEpoch;
    const prevModel = this.#planner.getModelAdapter();
    this.#planner.setModelAdapter(fake);
    try {
      const result = await this.#planner.runTurn({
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
    } finally {
      if (
        this.#reconfigEpoch === epochBefore &&
        this.#planner.getModelAdapter() === fake
      ) {
        this.#applyModelAdapterNow(prevModel);
      }
    }
  }

  #formatVoiceErrorLabel(code: string): string {
    switch (code) {
      case "xai_missing_api_key":
        return "Add an xAI API key in Linger Voice settings";
      case "xai_http_401":
      case "xai_http_403":
        return "xAI voice key was rejected";
      case "xai_connect_timeout":
      case "xai_connect_failed":
      case "xai_session_timeout":
        return "Could not reach xAI Live Voice";
      case "local_voice_sidecar_unavailable":
        return "Local voice sidecar is not running";
      case "ptt_stt_unconfigured":
        return "Configure a speech provider in Voice settings";
      default:
        return "Voice connection error";
    }
  }

  #buildSafetyGateForModel(model: ModelAdapter): SafetyGate {
    if (this.#explicitFastDecider) {
      return new SafetyGate({ fastDecider: this.#explicitFastDecider });
    }
    if (this.#enableModelFastDecider && typeof model.decide === "function") {
      const boundDecide = model.decide.bind(model);
      return new SafetyGate({
        fastDecider: new ModelFastDecider({
          scorer: (req, signal) => boundDecide(req, signal),
        }),
      });
    }
    return new SafetyGate({ fastDecider: new HeuristicFastDecider() });
  }

  #prepareModel(): void {
    if (!this.#enabled || this.#planner.isRunning) return;
    const model = this.#planner.getModelAdapter();
    model.prepare?.({
      mode: this.#settings.mode,
      coordinateSpace: resolveEffectiveCoordinateSpace(
        this.#settings.coordinateSpace,
        model.provider,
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

  #buildModelFromSettings(settings: SkydiveSettingsState): ModelAdapter {
    if (this.#modelConfigResolver) {
      return createModelAdapter(this.#modelConfigResolver(settings));
    }
    if (settings.provider === "fake") {
      return new FakeModelAdapter({
        model: settings.modelName,
        supportsVision: settings.supportsVision,
      });
    }
    return createModelAdapter({
      provider: settings.provider,
      model: settings.modelName,
      baseUrl: settings.baseUrl || undefined,
      supportsVision: settings.supportsVision,
    });
  }

  #wireServerEvents(): void {
    this.#server.on("authenticated", (auth: AuthData) => {
      this.#companionConnected = true;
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
      this.#capsuleVisible = false;
      this.#clearIdleHibernateTimer();
      this.#clearPlaybackEchoState();
      this.#audioOutputRoute = "speaker";
      this.#sessionId = randomUUID();
      this.#launcherState = "closed";
      this.#lastError = undefined;
      this.#server.sendJson("session.created", {
        session_id: this.#sessionId,
        mode: this.#settings.mode,
        launcher_shortcut: this.#settings.launcherShortcut,
        protocol_version: SKYDIVE_PROTOCOL_VERSION,
        protocol_minor: SKYDIVE_PROTOCOL_MINOR_VERSION,
        visible: false,
        voice_stt_mode: this.#resolvedVoiceSttMode(),
        capabilities: [
          "vision",
          "ax",
          "ink",
          "confirm",
          "audio_pcm16_24k",
          "settings",
          "permissions",
          "mic_control",
          "turn_cancel",
          ...DEFAULT_HOST_CAPABILITIES,
        ],
        negotiated_capabilities: this.#negotiatedCapabilities.negotiated,
        protected_bundle_ids: PROTECTED_MAC_BUNDLE_IDS,
        frame_rate: this.#settings.displayFrameRate,
        shows_cursor: this.#settings.compositeVideoCursor,
        quiet_periods: this.#currentQuietPeriods(),
        pointer_speed_mode: this.#settings.pointerSpeedMode,
        enable_private_spi: this.#settings.enablePrivateSPI,
        ...(this.#excludedWindowIds.length > 0
          ? { excluded_window_ids: this.#excludedWindowIds }
          : {}),
      });
      const currentLease = this.#actuatorLeaseManager.currentSnapshot();
      if (currentLease) {
        this.#sendLeaseSnapshotToCompanion(currentLease);
      }
      this.#server.sendJson("permissions.get", {});
      if (this.#negotiatedCapabilities.supportsCaptureIdleHibernate) {
        if (
          this.#windowShareCaptureActive &&
          !this.#capsuleVisible &&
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
      if (
        this.#settings.opensWithVoice &&
        (this.#settings.voiceMode === "local-live" ||
          this.#settings.voiceMode === "xai-live") &&
        this.#companionCapabilities.has("mic_control")
      ) {
        this.#server.sendJson("mic.control", { action: "start" });
      }
      this.#prepareModel();
      this.emit("companionAuthenticated", auth);
      this.#emitStatus();
    });

    this.#server.on("disconnected", () => {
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
      this.#capsuleVisible = false;
      this.#clearIdleHibernateTimer();
      this.#capturePowerEpoch += 1;
      this.#flushCaptureStateWaiters(undefined);
      this.#clearPlaybackEchoState();
      this.#audioOutputRoute = "speaker";
      this.#launcherState = "closed";
      this.#cancelSpeculativeRoute();
      this.#releaseSpeechHold();
      this.#abortStreamingTts();
      this.#voice.resetSession();
      this.#planner.cancelActiveTurn("companion_disconnected");
      this.#releaseDriveLease("ipc_disconnected");
      this.#composition.reset();
      this.#planner.getModelAdapter().release?.();
      this.#frameRing.clearSensitive();
      this.#emitStatus();
    });

    this.#server.on("message", (msg: CompanionToHostMessage) => {
      this.#handleCompanionMessage(msg);
    });

    this.#server.on("binary", (frame: SkydiveBinaryFrame) => {
      this.#handleBinaryFrame(frame);
    });
  }

  #handleBinaryFrame(frame: SkydiveBinaryFrame): void {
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
      this.#voice.handleMicPcm16(frame.payload, frame.seq);
      this.emit("micAudio", frame);
    }
  }

  #handleCompanionMessage(msg: CompanionToHostMessage): void {
    switch (msg.type) {
      case "media.frame.meta": {
        const { displayChanged } = this.#composition.updateFromMeta(msg.data);
        if (
          isProtectedBundleId(msg.data.frontmost_bundle_id) ||
          isProtectedBundleId(msg.data.capture_bundle_id) ||
          msg.data.secure_input
        ) {
          this.#frameRing.clearSensitive();
          if (this.#planner.isRunning) {
            this.#planner.cancelActiveTurn(
              msg.data.secure_input ? "secure_input" : "protected_app",
            );
          }
          return;
        }
        this.#frameRing.pushMeta(msg.data, msg.ts);
        if (displayChanged || msg.data.frontmost_bundle_id) {
          this.#planner.onDisplayOrAppStateChanged(
            this.#composition.frameGen,
            msg.data.frontmost_bundle_id,
          );
        }
        break;
      }

      case "ax.elements": {
        if (
          (this.#composition.capturePid !== undefined &&
            msg.data.target_pid !== this.#composition.capturePid) ||
          isProtectedBundleId(msg.data.target_bundle_id) ||
          isProtectedBundleId(this.#composition.frontmostBundleId) ||
          this.#composition.secureInput
        ) {
          return;
        }
        this.#frameRing.setAxElements(msg.data);
        break;
      }

      case "confirm.response": {
        this.#planner.handleConfirmResponse(msg.data);
        break;
      }

      case "computer.command.results": {
        this.#planner.handleCommandResult(msg.data);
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
        this.#planner.recordPhysicalInterrupt(
          msg.data.interrupt_monotonic_ms,
          msg.data.interrupt_ntp_ms,
        );
        if (
          msg.data.reason === "user_takeover" &&
          !this.#planner.hasPendingConfirm
        ) {
          // Cooperative shared control: yield the in-flight physical input batch,
          // wait for user input to settle, then re-inspect the fresh screen and continue.
          this.#planner.notifyUserInteraction(msg.data.scope);
          this.#voice.noteContext(
            "User interacted with mouse or keyboard; yielding briefly and re-inspecting before continuing.",
          );
          this.#emitStatus();
        } else {
          this.#planner.cancelActiveTurn(msg.data.reason);
          if (msg.data.reason === "escape_killswitch") {
            this.#buddyState = "idle";
            this.#launcherState = this.#companionConnected
              ? "visible"
              : "closed";
            this.#emitStatus();
          }
        }
        this.emit("inputNack", msg.data);
        break;
      }

      case "launcher.state": {
        const wasVisible = this.#capsuleVisible;
        this.#capsuleVisible = msg.data.visible;
        this.#buddyState = msg.data.state;
        this.#settingsReady = msg.data.settings_ready;
        this.#launcherState = msg.data.working
          ? "working"
          : msg.data.visible
            ? "visible"
            : "closed";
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
        this.#permissions = msg.data;
        if (this.#pendingPermissionsWaiter) {
          const waiter = this.#pendingPermissionsWaiter;
          this.#pendingPermissionsWaiter = undefined;
          waiter(msg.data);
        }
        this.emit("permissions", msg.data);
        break;
      }

      case "settings.get": {
        this.#server.sendJson("settings.response", {
          request_id: msg.data.request_id,
          sections: this.getSettings(),
          quiet_periods: this.#currentQuietPeriods(),
          pointer_speed_mode: this.#settings.pointerSpeedMode,
        });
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
        const update = this.updateSetting(msg.data.id, msg.data.value);
        this.#server.sendJson("settings.response", {
          request_id: msg.data.request_id,
          sections: update.sections,
          error: update.error,
          quiet_periods: this.#currentQuietPeriods(),
          pointer_speed_mode: this.#settings.pointerSpeedMode,
        });
        break;
      }

      case "input.audio.start": {
        this.#voice.handleAudioStart(msg.data.sample_rate);
        break;
      }

      case "input.audio.end": {
        void this.#voice.handleAudioEnd(msg.data.commit);
        break;
      }

      case "voice.speech_onset": {
        this.#handleVoiceSpeechOnset(msg.data.seq);
        break;
      }

      case "voice.speculative_pause": {
        if (this.#isSpeakerEchoGated()) {
          break;
        }
        this.#voice.handleSpeculativePause(
          msg.data.seq,
          msg.data.pause_ms,
          msg.data.partial_text,
        );
        break;
      }

      case "voice.speech_resumed": {
        this.#voice.handleSpeechResumed(msg.data.seq);
        break;
      }

      case "audio.clear": {
        this.#clearPlaybackEchoState();
        this.#abortStreamingTts();
        if (msg.data.reason === "escape" || msg.data.reason === "stop") {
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
          this.#negotiatedCapabilities.supportsPlaybackGeneration &&
          this.#audioOutputRoute === "speaker" &&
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
          this.#negotiatedCapabilities.supportsPlaybackGeneration &&
          this.#audioOutputRoute === "speaker" &&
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
        this.#companionMicState = msg.data.state;
        this.emit("micState", msg.data);
        break;
      }

      case "input.text": {
        if (!this.#enabled) return;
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
          this.#voice.cancelActiveSpeech();
          this.#server.sendJson("audio.clear", { reason: "user_barge_in" });
        }
        void this.runTurn(msg.data.text, {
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
        this.emit("uiAction", msg.data);
        break;
      }

      default:
        break;
    }
  }

  #clearPlaybackEchoState(): void {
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
    if (this.#isSpeakerEchoGated()) {
      this.#logger.info("skydive.voice.echo_speech_onset_suppressed", {
        seq,
        route: this.#audioOutputRoute,
      });
      return;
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
      return;
    }
    if (this.#planner.isRunning) {
      const held = this.#planner.holdExecution("speech_onset");
      if (held) {
        this.#armSpeechHoldTimeout();
        if (this.#server.isClientConnected) {
          this.#server.sendJson("computer.label.updated", {
            state: "listening",
            label: "Listening...",
          });
        }
      }
    }
  }

  #armSpeechHoldTimeout(): void {
    this.#clearSpeechHoldTimeout();
    this.#speechHoldTimer = setTimeout(() => {
      this.#speechHoldTimer = undefined;
      if (this.#planner.isHeld) {
        this.#logger.info("skydive.voice.speech_hold_timeout", {});
        this.#planner.releaseHold();
      }
    }, this.#speechHoldTimeoutMs);
    this.#speechHoldTimer.unref?.();
  }

  #clearSpeechHoldTimeout(): void {
    if (this.#speechHoldTimer) {
      clearTimeout(this.#speechHoldTimer);
      this.#speechHoldTimer = undefined;
    }
  }

  #releaseSpeechHold(): void {
    this.#clearSpeechHoldTimeout();
    this.#planner.releaseHold();
  }

  #startSpeculativeRoute(text: string, gen: number): void {
    if (
      !this.#settings.speculativeVoicePrefetch ||
      !this.#voiceRouter.isConfigured
    ) {
      return;
    }
    const normalizedText = normalizeTranscriptForRouteCache(text);
    if (!normalizedText) return;

    this.#cancelSpeculativeRoute();
    const abort = new AbortController();
    // Strictly zero OS actions: only pre-classifies the text intent in background.
    const promise = this.#voiceRouter.classify(
      text,
      {
        activeTaskRunning: this.#planner.isRunning,
        frontmostApp: this.#composition.frontmostApp,
      },
      abort.signal,
    );
    this.#speculativeRoute = { gen, normalizedText, abort, promise };
  }

  #cancelSpeculativeRoute(): void {
    const prev = this.#speculativeRoute;
    this.#speculativeRoute = undefined;
    if (prev) {
      prev.abort.abort(new Error("speculative_route_cancelled"));
    }
  }

  async #handleVoiceUtterance(
    text: string,
    options: {
      readonly targetBundleId?: string;
      readonly targetPid?: number;
      readonly submittedMonotonicMs?: number;
    } = {},
  ): Promise<void> {
    if (!this.#enabled) {
      this.#releaseSpeechHold();
      this.#cancelSpeculativeRoute();
      return;
    }

    const trimmed = text.trim();
    if (!trimmed) {
      this.#releaseSpeechHold();
      this.#cancelSpeculativeRoute();
      return;
    }

    this.#clearSpeechHoldTimeout();

    // Stage 1: Zero-LLM InstantCommandMatcher fast path.
    if (
      this.#settings.instantCommandsEnabled &&
      this.#settings.mode !== "guide" &&
      !(this.#settings.mode === "background" && options.targetPid !== undefined)
    ) {
      const effectiveSpace = resolveEffectiveCoordinateSpace(
        this.#settings.coordinateSpace,
        this.#planner.getModelAdapter().provider,
      );
      const instant = this.#instantMatcher.prepare(trimmed, effectiveSpace);
      if (instant) {
        this.#cancelSpeculativeRoute();
        this.#voiceRouter.setDictationActive(false);
        this.#releaseSpeechHold();
        if (this.#planner.isRunning) {
          this.#cancelTurnWithCompanion("voice_correction");
        }
        const result = await this.runTurn(trimmed, options);
        this.emit("turnCompleted", result);
        return;
      }
    }

    // Stage 2: Language-agnostic text-only VoiceIntentRouter (reusing
    // generation-fenced speculative route prefetch when matching).
    if (this.#voiceRouter.isConfigured) {
      const normalized = normalizeTranscriptForRouteCache(trimmed);
      let decision: VoiceRouteDecision;
      const spec = this.#speculativeRoute;
      if (
        spec &&
        !spec.abort.signal.aborted &&
        spec.normalizedText === normalized
      ) {
        this.#speculativeRoute = undefined;
        decision = this.#voiceRouter.commitDecision(await spec.promise);
        this.#logger.info("skydive.voice.speculative_route_hit", {
          intent: decision.intent,
          gen: spec.gen,
        });
      } else {
        this.#cancelSpeculativeRoute();
        decision = await this.#voiceRouter.routeAndCommit(trimmed, {
          activeTaskRunning: this.#planner.isRunning,
          frontmostApp: this.#composition.frontmostApp,
        });
      }
      this.emit("voiceRouteDecision", decision);

      if (decision.intent === "ignore") {
        // Backchannel / off-mic chatter: release Speech Hold seamlessly so
        // any paused turn continues with zero VLM turns.
        this.#releaseSpeechHold();
        return;
      }

      if (decision.intent === "stop") {
        // Hard stop: cancel active/held turn immediately and release all keys.
        this.stopSession("user_stop");
        return;
      }

      const scriptedLines = routeDecisionToScriptedLines(decision);
      if (scriptedLines && scriptedLines.length > 0) {
        this.#releaseSpeechHold();
        if (this.#planner.isRunning) {
          this.#cancelTurnWithCompanion("voice_correction");
        }
        const result = await this.runTurn(trimmed, {
          ...options,
          requiresVision: false,
          maxTurns: 1,
          singleActionConfirmed: true,
          scriptedInstantLines: scriptedLines,
        });
        this.emit("turnCompleted", result);
        return;
      }
    } else {
      this.#cancelSpeculativeRoute();
    }

    // Stage 3: Full vision PlannerLoop (`look` or unconfigured router).
    this.#releaseSpeechHold();
    if (this.#planner.isRunning) {
      this.#cancelTurnWithCompanion("voice_correction");
    }
    const result = await this.runTurn(trimmed, options);
    this.emit("turnCompleted", result);
  }

  #cancelTurnWithCompanion(reason: string): void {
    const wasRunning = this.#planner.isRunning;
    this.#planner.cancelActiveTurn(reason);
    if (
      this.#server.isClientConnected &&
      (wasRunning || this.#companionCapabilities.has("turn_cancel"))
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
    if (state === "thinking" || state === "working" || state === "listening") {
      this.#launcherState = "working";
    } else if (this.#companionConnected && this.#launcherState !== "closed") {
      this.#launcherState = "visible";
    }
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
        ...(status.error ? { error: status.error } : {}),
      },
    });
  }
}
