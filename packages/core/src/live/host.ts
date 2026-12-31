/**
 * `LiveSkydiveHost` — streaming dual-gear live runtime host (`LiveLoop`,
 * `LiveFrameStore`, `LiveTriggerRouter`, `LiveModelClient`,
 * `CompanionExecutor`, `LiveMetrics`) (spec §13).
 */

import { randomUUID } from "node:crypto";
import {
  buildSanitizedHandoffReceipts,
  classifyStuckFallbackRoute,
  detectExplicitBackgroundDelegationIntent,
  formatHandoffPromptForForeground,
  isDelegationGoalSafe,
  isKnownBrowserSurface,
  isUncertainActionError,
  MAX_HANDOFF_DEPTH,
  type BackgroundDelegationTier,
  type GlobalBrakeReason,
  type HandoffPacketV1,
  type HandoffReason,
  type HandoffReceiptV1,
  type HostActionReceiptInput,
  type HostBackgroundNotePayload,
  type HostBackgroundStateUpdate,
  type HostDelegateBackgroundResolution,
  type HostDelegateBackgroundTaskEvent,
  type HostGlobalBrakeEvent,
  type StopSessionOrigin,
  type StuckFallbackSignal,
} from "../host-bridge/hybrid-protocol.js";
import { ObservationStore } from "./observation-store.js";
import {
  extractStaticSequenceClickPoint,
  isCompatibleStaticGroundingFrame,
  isValidStaticPostStepFrame,
  MAX_STATIC_SEQUENCE_STEPS,
  requiredStaticSequencePacingMs,
  StaticVisualSequenceState,
  verifyStaticSequenceTransition,
} from "./static-sequence.js";
import {
  refineStaticClickPoint,
  verifyStaticTargetFreshness,
} from "./visual-grounding.js";
import {
  PREFLIGHT_CAPTURE_PREFIX,
  captureVisionReason,
  type VisionCandidate,
} from "./vision-queue.js";
import { EventEmitter } from "node:events";
import {
  FrameRing,
  MultiDisplayComposition,
  resolveEffectiveCoordinateSpace,
  type CompleteFrame,
  type ResolvedCoordinateSpace,
} from "../display/composition.js";
import {
  SkydiveHostEventBus,
  type SkydiveHostEvent,
  type SkydiveSnapshotConsentState,
} from "../engine/host-event-bus.js";
import {
  createTaggedSessionHistoryEntry,
  type ModelAdapter,
  type ModelAdapterConfig,
  type SkydiveSessionHistoryEntry,
} from "../models/adapters.js";
import { closeAllCodexAppServers } from "../models/codex-app-server.js";
import { TokenBudgetGuard } from "../models/provider-matrix.js";
import type {
  ParsedCommand,
  ParsedCommandCategory,
  SkydiveVerb,
} from "../parser/line-parser.js";
import {
  BINARY_KIND_JPEG,
  BINARY_KIND_MIC_PCM16,
  BINARY_KIND_ROI_JPEG,
  BINARY_KIND_TTS_PCM16,
  createNoopLogger,
  DEFAULT_ACTUATOR_LEASE_TTL_MS,
  DEFAULT_HOST_CAPABILITIES,
  DEFAULT_VISUAL_PRIMITIVE_PROFILE,
  DesktopActuatorLeaseManager,
  isProtectedBundleId,
  negotiateSkydiveCapabilities,
  PROTECTED_MAC_BUNDLE_IDS,
  SKYDIVE_PROTOCOL_MINOR_VERSION,
  SKYDIVE_PROTOCOL_VERSION,
  type AuthData,
  type AxElementsData,
  type CaptureStateData,
  type CompanionToHostMessage,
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
import { AppNotesStore } from "../settings/app-notes.js";
import {
  buildSkydiveSettingsSections,
  createSkydiveSettingsState,
  type SkydiveSettingsState,
} from "../settings/schema.js";
import type { AccountStorageOptions } from "../storage/account-database.js";
import {
  SessionMemory,
  type HistoryTurn,
  type SessionTask,
} from "../storage/session-memory.js";
import type { SkydiveCompanionTransport } from "../transport/companion-transport.js";
import {
  followUpKind,
  interruptionNotice,
  VoiceProgress,
} from "./voice-progress.js";
import {
  activeFollowUpRouter,
  explainVoiceTask,
  voiceIntentConnection,
} from "./voice-intent-provider.js";
import { SkydiveControlServer } from "../transport/uds-server.js";
import {
  INTENT_TIMEOUT_MS,
  detectJev,
  needsTransition,
  routeIntent,
  type IntentRoute,
  isRecentAgentSayEcho,
  type UtteranceTriageContext,
  type VoiceIntentClassifier,
  hasExplicitDesktopActionIntent,
  hasScreenObservationIntent,
  isSpokenStop,
  triageUtterance,
  VoiceSessionController,
  type SkydiveVoiceRuntimeConfig,
  type SttAdapter,
  type TtsAdapter,
  type VoiceRouterModel,
  type VoiceSessionOwnerSnapshot,
  type VoiceTrackId,
} from "../voice/index.js";
import {
  classifyFormSequenceStep,
  CompanionExecutor,
  type CoalescedButtonTarget,
  type CoalescedClickBaseline,
  type CoalescedFormStage,
  type CoalescedFormTarget,
} from "./companion-executor.js";
import {
  captureMacLocalScreenFrame,
  projectRoiRect,
  localRoiRect,
  type RoiRect,
  stampPointerCapture,
  LiveFrameStore,
  readJpegDimensions,
} from "./frames.js";
import { parseLiveCommand, parseLiveLine } from "./grammar.js";
import { LiveHistory, type LiveRecallDirective } from "./history.js";
import {
  applyLiveHostSettingUpdate,
  settingTriggersCompanionSync,
  settingTriggersModelRefresh,
  settingTriggersVoiceRefresh,
} from "./host/settings-adapter.js";
import type {
  LiveCaptureHibernateResult,
  LiveCapturePowerSnapshot,
  LiveExecutedCommandRecord,
  LiveHostTurnResult,
  LiveSettingUpdateReply,
  LiveSkydiveHostOptions,
  LiveTurnParseError,
  SkydivePermissionBlockInfo,
} from "./host/types.js";
import {
  DualTrackScheduler,
  type BackgroundWorkerTaskInput,
  type DualTrackTaskResult,
} from "./dual-track-scheduler.js";
import { isProtectedOpenTarget } from "../safety/safety-gate.js";
import { isExplicitRepeatRequest } from "./cycle.js";
import { LiveLoop, formatUnverifiedLiveMicNote } from "./loop.js";
import {
  LiveMetrics,
  type FullDuplexRuntimeSnapshot,
  type LiveMetricsTargetOs,
} from "./metrics.js";
import {
  LiveModelClient,
  resolveLiveModelConfig,
  type LiveModelCallMetrics,
  type LiveModelCallOptions,
  type LiveModelStreamHandle,
  type ResolvedLiveModelConfig,
} from "./model-client.js";
import { resolveLiveParams, type LiveParams } from "./params.js";
import type { LiveTargetOs } from "./prompts.js";
import {
  LiveTriggerRouter,
  stripVoiceFillers,
  isAmbientAudioCueFiller,
  isBackgroundMusicHallucinationPartial,
} from "./triggers.js";
import type {
  ChatMessage,
  LiveActionResult,
  LiveClock,
  LiveCommand,
  LiveExecutor,
  LiveFrame,
  LiveLogger,
  LiveLoopEvent,
  LiveModel,
  LiveSlowCompletion,
  LiveTaskSource,
  Usage,
} from "./types.js";

export type {
  LiveCaptureHibernateResult,
  LiveCapturePowerSnapshot,
  LiveExecutedCommandRecord,
  LiveExecutedRecordVerdict,
  LiveHostDelegationInfo,
  LiveHostTurnResult,
  LiveHostTurnTelemetry,
  LiveSettingUpdateReply,
  LiveSkydiveHostOptions,
  LiveTurnParseError,
  SkydivePermissionBlockInfo,
} from "./host/types.js";

const DEFAULT_SPEAKER_ECHO_TAIL_MS = 450;
const ACTIVE_FOLLOW_UP_TIMEOUT_MS = 1_500;
const PCM16_24K_BYTES_PER_MS = 48;

// Only the catch-all branch of local triage needs a semantic decision.
// Preserve stop, echo, dictation, and pending answers across surface modes.
function needsFollowUpDecision(
  ctx: UtteranceTriageContext,
  reason: string,
): boolean {
  return (
    ctx.activeTaskRunning &&
    (reason === "active_task_supersede" || reason === "inactive_or_non_drive")
  );
}

interface ActiveTurnCollector {
  readonly records: LiveExecutedCommandRecord[];
  readonly parseErrors: LiveTurnParseError[];
  readonly replies: string[];
  readonly actionReceipts: HostActionReceiptInput[];
  stepCount: number;
  hasStatefulBrowserMutations: boolean;
  touchedProtectedSurface: boolean;
  sawHumanVerificationChallenge: boolean;
  lastChallengeUserReply?: string | undefined;
  lastFrontmostApp?: string;
  lastFrontmostBundleId?: string;
  doneSummary?: string;
  doneStep?: number;
  supersededDone?: boolean;
  firstActionMs?: number;
  ttftMs?: number;
  promptTokens: number;
  cachedTokens: number;
  completionTokens: number;
  usageReported: boolean;
}

// A Fast completion remains provisional until the turn succeeds. Keep the
// audit trail, but do not recover a rejected summary from it for speech.
function withdrawDone(collector: ActiveTurnCollector): void {
  if (collector.doneSummary === undefined) return;
  delete collector.doneSummary;
  delete collector.doneStep;
  collector.supersededDone = true;
}

const HUMAN_VERIFICATION_OR_CAPTCHA_RE =
  /(?:cloudflare|captcha|recaptcha|hcaptcha|turnstile|人机验证|安全校验|图形验证|滑块验证|手动验证|verify\s+you\s+are\s+human|human\s+verification|manual\s+verification|two-factor|\b2fa\b)/i;

function defaultTargetOs(): LiveMetricsTargetOs {
  if (process.platform === "win32") return "windows";
  if (process.platform === "linux") return "linux";
  return "macos";
}

function toPromptTargetOs(os: LiveMetricsTargetOs): LiveTargetOs {
  if (os === "windows") return "windows";
  if (os === "linux") return "linux";
  return "macos";
}

function validateResolvedAdapterConfigError(
  cfg: ModelAdapterConfig,
): string | undefined {
  if (cfg.provider === "openai" && !cfg.apiKey?.trim()) {
    return "OpenAIModelAdapter requires an apiKey";
  }
  if (cfg.provider === "anthropic" && !cfg.apiKey?.trim()) {
    return "AnthropicModelAdapter requires an apiKey";
  }
  if (cfg.provider === "gemini" && !cfg.apiKey?.trim()) {
    return "GeminiModelAdapter requires an apiKey";
  }
  if (cfg.provider === "openai-compatible" && !cfg.baseUrl?.trim()) {
    return "OpenAICompatibleModelAdapter requires a baseUrl";
  }
  return undefined;
}

const SAFE_CONTROL_CHUNK_KEYS = new Set<string>([
  "w",
  "a",
  "s",
  "d",
  "q",
  "e",
  "space",
  "up",
  "down",
  "left",
  "right",
  "arrowup",
  "arrowdown",
  "arrowleft",
  "arrowright",
  "pageup",
  "pagedown",
  "home",
  "end",
]);
const NON_AX_BURST_MAX_DRAGS = 3;
const CONTROL_KEY_CHUNK_MAX_ACTIONS = 6;
const CONTROL_KEY_CHUNK_MAX_HOLD_MS = 1500;
const NON_AX_DISTINCT_TARGET_MIN_DIST = 24;
const NON_AX_BURST_VISUAL_PREEMPT_RATIO = 0.12;
const CHUNK_FRESH_FRAME_WAIT_CAP_MS = 250;

interface ChunkBaselineContext {
  readonly frontmostBundleId?: string;
  readonly capturePid?: number;
  readonly displayId?: number;
}

function hasDialogAxElement(ax: AxElementsData | undefined): boolean {
  if (!ax) return false;
  return ax.elements.some(
    (e) =>
      e.in_dialog === true || e.role === "AXDialog" || e.role === "AXSheet",
  );
}

function hasFocusedEditableAxElement(ax: AxElementsData | undefined): boolean {
  if (!ax) return false;
  return ax.elements.some((e) => e.is_focused_editable === true);
}

function isSafeControlKeyChunkCommand(cmd: LiveCommand): boolean {
  if (cmd.kind !== "gui" || cmd.exactControl !== undefined) return false;
  if (cmd.verb !== "press" && cmd.verb !== "hold_key") return false;
  const rawKey =
    typeof cmd.args.key === "string" ? cmd.args.key.trim().toLowerCase() : "";
  if (!rawKey || rawKey.includes("+")) return false;
  if (!SAFE_CONTROL_CHUNK_KEYS.has(rawKey)) return false;
  if (cmd.verb === "hold_key") {
    const ms = Number(cmd.args.ms);
    if (!Number.isFinite(ms) || ms <= 0 || ms > CONTROL_KEY_CHUNK_MAX_HOLD_MS) {
      return false;
    }
  }
  return true;
}

function getNonZeroDragStartPoint(
  cmd: LiveCommand,
  frame?: LiveFrame,
  coordinateSpace?: string,
): readonly [number, number] | undefined {
  if (
    cmd.kind !== "gui" ||
    cmd.exactControl !== undefined ||
    cmd.verb !== "drag"
  ) {
    return undefined;
  }
  const rawX1 = Number(cmd.args.x1);
  const rawY1 = Number(cmd.args.y1);
  const rawX2 = Number(cmd.args.x2);
  const rawY2 = Number(cmd.args.y2);
  if (
    !Number.isFinite(rawX1) ||
    !Number.isFinite(rawY1) ||
    !Number.isFinite(rawX2) ||
    !Number.isFinite(rawY2)
  ) {
    return undefined;
  }
  const maxX =
    coordinateSpace === "norm1000"
      ? 1000
      : frame && frame.width > 0
        ? frame.width
        : Infinity;
  const maxY =
    coordinateSpace === "norm1000"
      ? 1000
      : frame && frame.height > 0
        ? frame.height
        : Infinity;
  const clamp = (v: number, hi: number): number =>
    Number.isFinite(hi) ? Math.max(0, Math.min(hi, v)) : v;
  const x1 = clamp(rawX1, maxX);
  const y1 = clamp(rawY1, maxY);
  const x2 = clamp(rawX2, maxX);
  const y2 = clamp(rawY2, maxY);
  if (Math.hypot(x2 - x1, y2 - y1) < 4) {
    return undefined;
  }
  return [x1, y1];
}

function isDistinctFromPoints(
  pt: readonly [number, number],
  existing: readonly (readonly [number, number])[],
  minDist = NON_AX_DISTINCT_TARGET_MIN_DIST,
): boolean {
  for (const prev of existing) {
    if (Math.hypot(pt[0] - prev[0], pt[1] - prev[1]) < minDist) {
      return false;
    }
  }
  return true;
}

function mapLiveCommandToParsed(cmd: LiveCommand): ParsedCommand {
  let verb: SkydiveVerb;
  let category: ParsedCommandCategory = "acting";
  let args: Array<string | number> = [];
  let text: string | undefined;

  switch (cmd.verb) {
    case "open_app":
      verb = "open";
      text = String(cmd.args.app ?? "");
      args = [text];
      break;
    case "open_url":
      verb = "open";
      text = String(cmd.args.url ?? "");
      args = [text];
      break;
    case "move":
      verb = "move";
      args = [Number(cmd.args.x ?? 0), Number(cmd.args.y ?? 0)];
      break;
    case "click":
      verb = "click";
      args = [
        Number(cmd.args.x ?? 0),
        Number(cmd.args.y ?? 0),
        String(cmd.args.button ?? "left"),
      ];
      break;
    case "right_click":
      verb = "click";
      args = [Number(cmd.args.x ?? 0), Number(cmd.args.y ?? 0), "right"];
      break;
    case "double_click":
      verb = "double";
      args = [Number(cmd.args.x ?? 0), Number(cmd.args.y ?? 0)];
      break;
    case "drag":
      verb = "drag";
      args = [
        Number(cmd.args.x1 ?? 0),
        Number(cmd.args.y1 ?? 0),
        Number(cmd.args.x2 ?? 0),
        Number(cmd.args.y2 ?? 0),
      ];
      break;
    case "mouse_down":
      verb = "hold";
      args = ["mouse", "left"];
      break;
    case "mouse_up":
      verb = "release";
      args = ["mouse", "left"];
      break;
    case "scroll":
      verb = "scroll";
      args = [
        Number(cmd.args.x ?? 0),
        Number(cmd.args.y ?? 0),
        Number(cmd.args.dx ?? 0),
        Number(cmd.args.dy ?? 0),
      ];
      break;
    case "type":
      verb = "type";
      text = String(cmd.args.text ?? "");
      args = [text];
      break;
    case "press":
      verb = "press";
      args = [String(cmd.args.key ?? "")];
      break;
    case "hotkey":
      verb = "press";
      args = [String(cmd.args.keys ?? "")];
      break;
    case "hold_key":
      verb = "hold";
      args = [String(cmd.args.key ?? ""), Number(cmd.args.ms ?? 200)];
      break;
    case "key_down":
      verb = "hold";
      args = [String(cmd.args.key ?? "")];
      break;
    case "key_up":
      verb = "release";
      args = [String(cmd.args.key ?? "")];
      break;
    case "wait":
      verb = "wait";
      args = [Number(cmd.args.ms ?? 250)];
      break;
    case "stroke":
    case "pen":
    case "marker":
      verb = "ink";
      category = "guide";
      args = Array.isArray(cmd.args.points) ? [...cmd.args.points] : [];
      break;
    case "circle":
      verb = "circle";
      category = cmd.kind === "overlay" ? "guide" : "acting";
      args = [
        Number(cmd.args.cx ?? 0),
        Number(cmd.args.cy ?? 0),
        Number(cmd.args.r ?? 16),
      ];
      break;
    case "ellipse":
      verb = "arc";
      category = cmd.kind === "overlay" ? "guide" : "acting";
      args = [
        Number(cmd.args.cx ?? 0),
        Number(cmd.args.cy ?? 0),
        Number(cmd.args.rx ?? 20),
        0,
        360,
      ];
      break;
    case "box":
      verb = "highlight";
      category = "guide";
      args = [
        Number(cmd.args.x ?? 0),
        Number(cmd.args.y ?? 0),
        Number(cmd.args.w ?? 20),
        Number(cmd.args.h ?? 20),
      ];
      break;
    case "arrow":
      verb = "arrow";
      category = "guide";
      args = [
        Number(cmd.args.x1 ?? 0),
        Number(cmd.args.y1 ?? 0),
        Number(cmd.args.x2 ?? 0),
        Number(cmd.args.y2 ?? 0),
      ];
      break;
    case "label":
    case "caption":
      verb = "label";
      category = "guide";
      text = String(cmd.args.text ?? "");
      args = [text];
      break;
    case "clear":
      verb = "clear";
      category = "guide";
      break;
    case "say":
    case "answer":
    case "ask":
    case "refuse":
      verb = "say";
      category = "meta";
      text = String(cmd.args.text ?? "");
      args = [text];
      break;
    case "done":
      verb = "done";
      category = "meta";
      text = String(cmd.args.summary ?? "Done");
      args = [text];
      break;
    default:
      verb = "note";
      category = "meta";
      text = cmd.raw;
      args = [cmd.raw];
      break;
  }

  return {
    line: cmd.raw,
    verb,
    category,
    args,
    ...(text !== undefined ? { text } : {}),
  };
}

export class LiveSkydiveHost extends EventEmitter {
  readonly #logger: SkydiveLogger;
  readonly #clock: LiveClock;
  readonly #params: LiveParams;
  readonly #targetOs: LiveMetricsTargetOs;
  readonly #server: SkydiveCompanionTransport;
  readonly #udsServer: SkydiveControlServer | undefined;
  #idleCaptureHibernateMs: number;
  readonly #captureDrainTimeoutMs: number;
  readonly #allowHardwareVerifiedSpeakerFullDuplex: boolean;

  readonly #composition = new MultiDisplayComposition();
  readonly #frameRing = new FrameRing(12);
  readonly #appNotes: AppNotesStore;
  #startupDigestBlock = "";
  readonly #storage?: AccountStorageOptions;
  #memory?: SessionMemory;

  readonly #settingsDefaults: SkydiveSettingsState;
  #settings: SkydiveSettingsState;
  #extraSettingsMetadata: Record<string, string> = {};
  #saveSettingsOnPrivacyClear = false;
  #enabled: boolean;
  #retiring = false;
  #sessionId = randomUUID();
  #sessionHistory: SkydiveSessionHistoryEntry[] = [];

  readonly #actuatorLeaseManager: DesktopActuatorLeaseManager;
  readonly #ownsLeaseManager: boolean;
  readonly #hostEvents: SkydiveHostEventBus;
  readonly #delegationAuthorizer = new DelegationAuthorizer();
  readonly #delegationHandler: SkydiveDelegationHandler | undefined;
  #beforePhysicalInputHook: LiveSkydiveHostOptions["onBeforePhysicalInput"];
  #backgroundDelegationBridge:
    | LiveSkydiveHostOptions["backgroundDelegationBridge"]
    | undefined;
  #isBackgroundDelegationReady: (() => boolean) | undefined;
  #backgroundState: HostBackgroundStateUpdate = { activeCount: 0 };
  readonly #trackedHandoffIds = new Set<string>();
  readonly #backgroundDigests: string[] = [];
  readonly #pendingEscalationPackets = new Map<string, HandoffPacketV1>();
  readonly #activeHandoffs = new Map<symbol, number>();
  #stopEpoch = 0;
  #turnEpoch = 0;
  #temporaryModeOwner: symbol | undefined;
  #temporaryModeRestoreTo: SkydiveMode | undefined;
  readonly #grantedWorkspaceRoots: (() => readonly string[]) | undefined;
  readonly #connectorActionCatalog: (() => ConnectorActionCatalog) | undefined;
  #offLeaseReleased: (() => void) | undefined;

  readonly #modelConfigResolver:
    | ((settings: SkydiveSettingsState) => ModelAdapterConfig)
    | undefined;
  readonly #fallbackModelAdapters: readonly ModelAdapter[];
  readonly #voiceInputEnabled: (() => boolean) | undefined;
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

  readonly #metrics: LiveMetrics;
  readonly #executor: CompanionExecutor;
  readonly #customExecutor: LiveExecutor | undefined;
  readonly #observations: ObservationStore;
  readonly #frameStore: LiveFrameStore;
  readonly #modelClient: LiveModelClient;
  readonly #injectedModel: LiveModel | undefined;
  readonly #liveModelFactory:
    | ((resolved: {
        readonly config: ModelAdapterConfig;
        readonly settings: SkydiveSettingsState;
      }) => LiveModel)
    | undefined;
  readonly #loop: LiveLoop;
  readonly #scheduler: DualTrackScheduler;
  readonly #triggerRouter: LiveTriggerRouter;
  readonly #voice: VoiceSessionController;
  readonly #voiceRouterShim: {
    setModel(model: VoiceRouterModel | undefined): void;
    readonly isConfigured: boolean;
  };

  #explicitAdapter: ModelAdapter | undefined;
  #proactiveWatchEnabled = false;
  #lastIngestedCompanionSeq = -1;
  #rejectedCaptureThrough = -1;
  #lastPointerLanding:
    | {
        readonly point: [number, number];
        readonly minFrameSeq?: number;
        readonly completedMonotonicMs?: number;
      }
    | undefined;
  #speechActiveStartedAtMs: number | undefined;
  #activeBudgetProfileKey = "local-vllm";

  #speechHoldEpoch = 0;
  #speechHeld = false;
  #nativeComputerHeld = false;
  #pendingSpeechSeq: number | undefined;
  #speechHoldStartedAtMs: number | undefined;
  #speechHoldWatchdogTimer: ReturnType<typeof setTimeout> | undefined;
  #speechHoldMaxCapTimer: ReturnType<typeof setTimeout> | undefined;
  readonly #speechGateWaiters = new Set<
    (resolution: "allow" | "discard") => void
  >();
  #consecutivePartialStopKey: string | undefined;
  #consecutivePartialStopCount = 0;
  #recentDroppedVoiceTimestamps: number[] = [];
  #adaptiveHoldBypassUntilMs = 0;
  readonly #autoVoiceIntent: "auto" | "strict" | false;
  #voiceIntentLifecycle?: AbortController;
  #voiceIntent?: VoiceIntentClassifier;
  #followUp?: ReturnType<typeof activeFollowUpRouter>;
  #progress?: VoiceProgress;
  #intentRequest?: AbortController;
  #answerRequest?: AbortController;
  #partialApp?: {
    command: LiveCommand;
    controller: AbortController;
    text: string;
  };
  #queuedVoice?: {
    taskId: string;
    text: string;
    mode: SkydiveMode;
    ready: boolean;
  };
  #voiceStart?: AbortController;
  #progressEcho?: { lastSayText: string; lastSayAtMs: number };
  #lastAgentSayText: string | undefined;
  #lastAgentSayAtMs: number | undefined;
  #directActionAbort: AbortController | undefined;
  #directActionCoordinateSpaceOverride: ResolvedCoordinateSpace | undefined;
  #activeDirectActionCount = 0;
  #directActionChain: Promise<void> = Promise.resolve();

  #liveSpeechEpoch = 0;
  #fastStepSpeechEpoch = 0;
  #fastStepActionCount = 0;
  #fastStepMoveCount = 0;
  #fastStepCanvasCount = 0;
  #fastStepOverlayCount = 0;
  #fastStepPreempted = false;
  #fastStepActionPreempted = false;
  #fastStepStreamPreempted = false;
  #fastStepBaselineFrame: LiveFrame | undefined;
  #fastStepCoalesceBaseline: CoalescedClickBaseline | undefined;
  #fastStepCoalesceArmed = false;
  #fastStepCoalesceWindowId: number | undefined;
  #fastStepFormArmed = false;
  #fastStepFormTarget: CoalescedFormTarget | undefined;
  #fastStepFormStage: CoalescedFormStage = "init";
  #fastStepKeyChunkArmed = false;
  #fastStepNonAxDragArmed = false;
  #fastStepNonAxDragStarts: Array<readonly [number, number]> = [];
  #fastStepVisualSequence: StaticVisualSequenceState | undefined;
  #fastStepBaselineContext: ChunkBaselineContext | undefined;
  #fastStepPrevFrameSeq = -1;
  #fastStepPrevFrameTs = -1;
  #fastStepLastActionOk = true;
  #fastStepPrevClickAx: AxElementsData | undefined;
  #fastStepPrevClickMetaSeq = -1;
  #fastStepStreamAbort: AbortController | undefined;
  #fastStepInFlightActions = 0;
  readonly #fastStepIdleWaiters = new Set<() => void>();

  #capturePowerState: SkydiveCaptureLifecycleState = "active";
  #captureFramesClosed = false;
  #needsPostWakeInspect = false;
  #capturePowerEpoch = 0;
  #companionCaptureState: CaptureStateData | undefined;
  #lastCompanionCaptureGeneration = -1;
  #minimumWakeFrameGen = 0;
  #windowShareCaptureActive = false;
  #idleHibernateTimer: ReturnType<typeof setTimeout> | undefined;
  readonly #captureStateWaiters = new Set<
    (state: CaptureStateData | undefined) => void
  >();

  #exclusionEpoch = 0;
  #excludedWindowIds: readonly number[] = [];
  #privacyHoldActive = false;
  #screenSuspended = false;

  #launcher = { visible: false, working: false, returning: false };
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
  #activeTurnAllowSpokenReply = false;
  #voiceRevision = 0;
  #voiceReconfigTail: Promise<void> = Promise.resolve();
  #reconfigTail: Promise<void> = Promise.resolve();

  #lastError: string | undefined;
  #lastVoiceWarning: string | undefined;
  #companionReportedPermissions = false;
  readonly #hostPermissionChecker:
    | (() => Partial<SkydivePermissionsStatus> | undefined)
    | undefined;
  readonly #onPermissionBlocked:
    | ((info: SkydivePermissionBlockInfo) => void | Promise<void>)
    | undefined;
  #permissions: SkydivePermissionsStatus = {
    screen_recording: "not_determined",
    accessibility: "denied",
    microphone: "not_determined",
    relaunch_required: false,
  };
  readonly #statusListeners = new Set<(status: SkydiveStatus) => void>();
  #pendingPermissionsWaiter:
    | ((status: SkydivePermissionsStatus) => void)
    | undefined;
  readonly #activeCollectors = new Map<string, ActiveTurnCollector>();
  #currentCollectorTaskId: string | undefined;
  #pendingCollector: ActiveTurnCollector | undefined;

  constructor(options: LiveSkydiveHostOptions = {}) {
    super();
    this.#logger = options.logger ?? createNoopLogger();
    this.#clock = options.nowMs ?? Date.now;
    const intent = options.voiceIntent ?? "auto";
    this.#autoVoiceIntent = typeof intent === "function" ? false : intent;
    if (typeof intent === "function") {
      this.#voiceIntent = intent;
      this.#progress = new VoiceProgress();
    }
    // Desktop browsers / Electron apps (Chrome, Feishu) can take 450-700 ms to
    // paint after a click; widen the host post-action fresh-frame deadline
    // (zero added latency when a frame lands earlier) while keeping LiveLoop's
    // standalone default at 400 ms.
    this.#params = resolveLiveParams({
      ...options.params,
      postActionFreshTimeoutMs: options.params?.postActionFreshTimeoutMs ?? 750,
    });
    this.#targetOs = options.targetOs ?? defaultTargetOs();
    this.#enabled = options.enabled ?? true;
    this.#allowHardwareVerifiedSpeakerFullDuplex =
      options.allowHardwareVerifiedSpeakerFullDuplex ?? true;
    this.#hostPermissionChecker = options.hostPermissionChecker;
    this.#onPermissionBlocked = options.onPermissionBlocked;

    if (options.storagePath !== undefined || options.dbPath !== undefined) {
      this.#storage = {
        storagePath: options.storagePath,
        dbPath: options.dbPath,
      };
      this.#memory = new SessionMemory(this.#storage);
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
    this.#fallbackModelAdapters = options.fallbackModelAdapters
      ? [...options.fallbackModelAdapters]
      : [];
    this.#voiceInputEnabled = options.voiceInputEnabled;
    this.#voiceConfigResolver = options.voiceConfigResolver;
    this.#isPlannerEndpointRemote = options.isPlannerEndpointRemote;
    this.#getReusedVoiceKeyProvider = options.getReusedVoiceKeyProvider;
    this.#getReusedByokSummary = options.getReusedByokSummary;
    this.#getProviderChoices = options.getProviderChoices;
    this.#getModelChoices = options.getModelChoices;
    this.#explicitAdapter = options.modelAdapter;
    this.#injectedModel = options.liveModel;
    this.#liveModelFactory = options.liveModelFactory;

    this.#appNotes =
      options.appNotesStore ??
      new AppNotesStore({
        readEntries: () => this.#memory?.readAppNotes() ?? [],
        saveEntries: (entries) => this.#memory?.saveAppNotes(entries),
      });

    const leaseTtlMs =
      options.actuatorLeaseTtlMs ??
      Math.max(DEFAULT_ACTUATOR_LEASE_TTL_MS, 60_000);
    this.#ownsLeaseManager = options.actuatorLeaseManager === undefined;
    this.#actuatorLeaseManager =
      options.actuatorLeaseManager ??
      new DesktopActuatorLeaseManager({
        defaultTtlMs: leaseTtlMs,
      });

    this.#excludedWindowIds = this.#normalizeExcludedWindowIds(
      options.excludedWindowIds ?? [],
    );
    this.#delegationHandler = options.delegationHandler;
    this.#beforePhysicalInputHook = options.onBeforePhysicalInput;
    this.#backgroundDelegationBridge = options.backgroundDelegationBridge;
    this.#isBackgroundDelegationReady = options.isBackgroundDelegationReady;
    this.#grantedWorkspaceRoots = options.grantedWorkspaceRoots;
    this.#connectorActionCatalog = options.connectorActionCatalog;
    this.#hostEvents =
      options.hostEventBus ??
      new SkydiveHostEventBus({
        extraSecrets: options.hostEventExtraSecrets,
      });

    this.#proactiveWatchEnabled = options.proactiveWatchEnabled === true;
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

    const vaultEnabled =
      options.episodicVaultPath !== undefined ||
      options.storagePath !== undefined;

    this.#metrics = new LiveMetrics({
      targetOs: this.#targetOs,
      vaultEnabled,
    });

    const liveLogger: LiveLogger = {
      info: (event, data) => {
        if (event === "skydive.live.task_finished") {
          this.#logger.info(event, {
            ...(data ?? {}),
            snapshot: this.getFullDuplexRuntimeSnapshot(),
          });
          return;
        }
        this.#logger.info(event, data);
      },
      warn: (event, data) => {
        this.#logger.warn(event, data);
      },
    };

    this.#modelClient = new LiveModelClient({
      onObservation: (event) => this.#metrics.recordObservation(event),
      params: this.#params,
      settings: this.#settings,
      ...(options.frameDedup !== undefined
        ? { frameDedup: options.frameDedup }
        : {}),
      ...(this.#modelConfigResolver
        ? { modelConfigResolver: this.#modelConfigResolver }
        : {}),
      ...(this.#explicitAdapter ? { adapter: this.#explicitAdapter } : {}),
      ...(this.#fallbackModelAdapters.length > 0
        ? { fallbackAdapters: this.#fallbackModelAdapters }
        : {}),
      onFailover: () => {
        this.#metrics.recordFailoverSwitch();
        this.#refreshVoiceIntent();
      },
      onContextOverflow: (info) => {
        if (
          info.sessionId !== undefined &&
          info.sessionId !== this.#sessionId
        ) {
          return undefined;
        }
        if (!this.#loop.ledger.compactForContextOverflow()) {
          return undefined;
        }
        this.#metrics.increment("evictions");
        return this.#loop.ledger.currentRequestMessages();
      },
      logger: liveLogger,
      clock: this.#clock,
    });

    const initialResolved = this.#resolveEffectiveModelConfig();
    this.#activeBudgetProfileKey = initialResolved.providerProfile.key;
    this.#metrics.setProviderProfile(initialResolved.providerProfile.key);
    const tokenBudgetGuard = TokenBudgetGuard.fromProfile(
      initialResolved.providerProfile,
      { nowMs: this.#clock },
    );

    this.#executor = new CompanionExecutor({
      onVoiceReceipt:
        this.#autoVoiceIntent || this.#progress
          ? (cmd, outcome, label) =>
              this.#progress?.observeReceipt(cmd, outcome, label)
          : undefined,
      transport: this.#server,
      targetOs: this.#targetOs === "windows" ? "windows" : "macos",
      getMode: () => this.#settings.mode,
      getSessionId: () => this.#sessionId,
      getActiveTurnId: () => this.#currentCollectorTaskId ?? "live-turn",
      getCoordinateSpace: () => this.#resolveEffectiveCoordinateSpace(),
      getVisualPrimitives: () => this.#negotiatedCapabilities.visualPrimitives,
      onDemandAx: () => this.#usesOnDemandAx(),
      onAxObservation: (event) => this.#metrics.recordObservation(event),
      supportsCompanionConfirm: () =>
        this.#companionConnected &&
        this.#companionCapabilities.has("safety_guardian_v1"),
      onConfirmRequested: (request) => {
        this.#hostEvents.publish({
          kind: "safety.confirm_requested",
          summary: request.summary,
          metadata: {
            confirmId: request.confirm_id,
            cmdId: request.cmd_id,
            checkId: request.check_id,
            countdownSeconds: request.countdown_s,
          },
        });
        this.emit("confirmRequested", request);
      },
      onConfirmResolved: (response) => {
        this.#hostEvents.publish({
          kind: "safety.confirm_resolved",
          summary: response.approved
            ? "Action confirmed by user"
            : "Action confirmation cancelled",
          metadata: {
            confirmId: response.confirm_id,
            cmdId: response.cmd_id,
            checkId: response.check_id,
            approved: response.approved,
          },
        });
        this.emit("confirmResolved", response);
      },
      leaseManager: this.#actuatorLeaseManager,
      leaseTtlMs,
      preemptLease: options.preemptActuatorLease ?? false,
      shouldSendSessionLease: () =>
        this.#companionConnected &&
        this.#negotiatedCapabilities.supportsActuatorLeaseEpoch,
      receiptTimeoutMs: this.#params.receiptTimeoutMs,
      isSecureInputActive: () =>
        this.#privacyHoldActive || this.#composition.secureInput,
      isScreenCaptureAvailable: () => {
        const eff = this.#resolveEffectivePermissions();
        if (!eff.known) return !this.#screenSuspended;
        return (
          eff.status.screen_recording === "granted" &&
          !eff.status.relaunch_required &&
          !this.#screenSuspended
        );
      },
      enableHostDirectOpen:
        options.enableHostDirectOpen ??
        (options.transport === undefined && process.platform === "darwin"),
      onRequestWakeCapture: (reason) => {
        if (this.#companionConnected && this.#server.isClientConnected) {
          this.#requestImmediateCompanionFrame(reason);
        }
      },
      onBeforePhysicalInput: async (info) => {
        if (this.#beforePhysicalInputHook) {
          return await this.#beforePhysicalInputHook(info);
        }
        return undefined;
      },
      onBeforeDispatch: (cmdId, summary) => {
        if (!this.#privacyHoldActive) {
          this.#memory?.beforeDispatch(cmdId, summary);
        }
      },
      onAbortDispatch: (cmdId) => {
        this.#memory?.acknowledge(cmdId, false);
      },
      onSay: (text) => {
        if (!this.#privacyHoldActive) {
          this.#memory?.noteReply(text);
        }
        this.#dispatchSay(
          text,
          this.#settings.spokenRepliesEnabled && !this.#privacyHoldActive,
        );
      },
      onStatusLabel: (state, label, frameSeq, axTableId) => {
        this.#buddyState = state;
        this.#updateLauncherFromBuddy(state);
        if (this.#server.isClientConnected) {
          this.#server.sendJson("computer.label.updated", {
            state,
            label,
            ...(frameSeq !== undefined ? { frame_seq: frameSeq } : {}),
            ...(axTableId !== undefined ? { ax_table_id: axTableId } : {}),
          });
        }
        this.#emitStatus();
      },
      metrics: this.#metrics,
      logger: this.#logger,
      clock: this.#clock,
    });
    this.#customExecutor = options.liveExecutor;

    const enableLocalFallback =
      options.enableLocalScreenCaptureFallback ??
      (options.transport === undefined && process.platform === "darwin");

    this.#observations = new ObservationStore(this.#clock);
    this.#frameRing.onClearSensitive(() => {
      this.#loop.clearObservations();
      this.#frameStore.reset();
      this.#executor.invalidateAx();
    });
    this.#frameStore = new LiveFrameStore({
      params: this.#params,
      metrics: this.#metrics,
      clock: this.#clock,
      captureTimeoutMs: 600,
      ...(enableLocalFallback
        ? {
            fallbackCaptureFrame: async () => {
              if (this.#screenSuspended || this.#privacyHoldActive) {
                return undefined;
              }
              return captureMacLocalScreenFrame({
                maxEdge: this.#params.frameMaxEdge,
                quality: this.#params.frameJpegQuality,
                clock: this.#clock,
              });
            },
          }
        : {}),
      requestCompanionCapture: () => {
        if (!this.#companionConnected || !this.#server.isClientConnected) {
          return false;
        }
        const latest = this.#frameStore.latest();
        const now = this.#clock();
        const needsInspect =
          latest === undefined ||
          now - latest.ts > 1_500 ||
          this.#needsPostWakeInspect ||
          this.#capturePowerState !== "active";
        if (!needsInspect) {
          return false;
        }
        this.#requestImmediateCompanionFrame("frame_capture_requested");
        return true;
      },
      requestPreflightCapture: () => {
        if (
          !this.#companionConnected ||
          !this.#server.isClientConnected ||
          this.#capturePowerState !== "active"
        ) {
          return false;
        }
        this.#requestImmediateCompanionFrame("preflight_target_check");
        return true;
      },
    });

    const unwrappedModel: LiveModel =
      this.#injectedModel ??
      (this.#liveModelFactory
        ? this.#liveModelFactory({
            config: this.#toAdapterConfig(initialResolved),
            settings: this.#settings,
          })
        : this.#modelClient);
    const activeModel: LiveModel =
      this.#wrapModelForFastStepGuard(unwrappedModel);

    const liveHistory = new LiveHistory({
      ...(options.episodicVaultPath
        ? { dbPath: options.episodicVaultPath }
        : options.storagePath && options.storagePath !== ":memory:"
          ? { storagePath: options.storagePath }
          : { dbPath: ":memory:" }),
      ...(options.episodicVaultKey ? { key: options.episodicVaultKey } : {}),
      clock: this.#clock,
    });

    const startupDigestLines: string[] = [];
    if (this.#memory) {
      try {
        const recent = this.#memory.history(6);
        for (const item of recent.slice(-6)) {
          const u = item.userText?.trim();
          const r = (
            item.summary ??
            item.replies[item.replies.length - 1] ??
            ""
          ).trim();
          if (u) {
            startupDigestLines.push(
              `- User: ${u.slice(0, 120)}${r ? ` -> Assistant: ${r.slice(0, 120)}` : ""}`,
            );
          }
        }
      } catch {
        // Ignore memory read errors on startup.
      }
    }
    if (startupDigestLines.length === 0) {
      const vaultDigest = liveHistory
        .sessionSummary({ maxTurns: 6, maxChars: 900 })
        .trim();
      if (vaultDigest.length > 0) {
        startupDigestLines.push(vaultDigest);
      }
    }
    this.#startupDigestBlock =
      startupDigestLines.length > 0
        ? `[Recent session memory from previous runs]\n${startupDigestLines.join("\n")}`
        : "";
    const mergedCustomInstructions = [
      this.#settings.systemPrompt.trim(),
      this.#startupDigestBlock,
    ]
      .filter((s) => s.length > 0)
      .join("\n\n");

    this.#loop = new LiveLoop({
      observations: this.#observations,
      onDemandAx: () => this.#usesOnDemandAx(),
      model: activeModel,
      executor: this.#wrapExecutorForFastStepGuard(
        this.#customExecutor ?? this.#executor,
      ),
      frames: this.#frameStore,
      os: toPromptTargetOs(this.#targetOs),
      sessionId: this.#sessionId,
      priority: "foreground",
      trackKind: "foreground_desktop",
      ...(mergedCustomInstructions
        ? { customInstructions: mergedCustomInstructions }
        : {}),
      history: liveHistory,
      ownsHistory: true,
      ...(options.storagePath ? { sessionDir: options.storagePath } : {}),
      ...(options.shellRunner ? { shellRunner: options.shellRunner } : {}),
      inspectRoi: (params) => this.#inspectRoiRegion(params),
      params: this.#params,
      metrics: this.#metrics,
      logger: liveLogger,
      clock: this.#clock,
      isRemoteEndpoint: () => this.#isCurrentEndpointRemote(),
      diffRatio: (prev, curr) => this.#frameStore.diffRatio(prev, curr),
      sampleMotion: (frames, max) =>
        this.#frameStore.sampleMotionAsync(frames, max),
      tokenBudgetGuard,
      isServerIdle: (signal) => this.#probeServerLoadsIdle(signal),
      // A task may finish mid-utterance, before submitTask can cancel warmup.
      isVoiceIntentPending: () =>
        !!this.#voiceIntent &&
        (this.#voice.isVadActive ||
          this.#voice.waitsForRelease ||
          this.#voice.hasInFlightStt ||
          !!this.#intentRequest),
      onOnsetAnchorLocked: () => {
        this.#metrics.recordOnsetAnchorLocked(1);
      },
      onSoftPauseAutoResume: () => {
        this.#releaseSpeechHold();
      },
      getCoordinateSpace: () => this.#resolveEffectiveCoordinateSpace(),
      getMode: () => this.#settings.mode,
      assessSpeculativeClick: (cmd, frame) => {
        if (this.#settings.mode !== "drive") return false;
        const verdict = this.#executor.assessCommandSafetySync(cmd, frame);
        return (
          verdict !== undefined &&
          verdict.outcome === "allow" &&
          verdict.risk <= 0.25
        );
      },
    });

    this.#scheduler = new DualTrackScheduler({
      model: this.#injectedModel ?? this.#modelClient,
      foregroundExecutor: this.#customExecutor ?? this.#executor,
      foregroundFrames: this.#frameStore,
      leaseManager: this.#actuatorLeaseManager,
      ...(options.allowPlaywrightPool !== undefined
        ? { allowPlaywrightPool: options.allowPlaywrightPool }
        : {}),
      os: toPromptTargetOs(this.#targetOs),
      logger: liveLogger,
      clock: this.#clock,
    });
    this.#scheduler.registerForegroundLoop(this.#sessionId, this.#loop);

    this.#metrics.bind({
      providerProfile: () =>
        this.#resolveEffectiveModelConfig().providerProfile.key,
      ledgerStats: () => this.#loop.ledger.stats(),
      vaultRecordCount: () => this.#loop.history.vault.getStats().entryCount,
      vadBackend: () => this.#voice.vadBackend,
    });

    this.#triggerRouter = new LiveTriggerRouter({
      loop: this.#loop,
      platform: this.#targetOs === "windows" ? "windows" : "macos",
      params: this.#params,
      metrics: this.#metrics,
      logger: liveLogger,
      clock: this.#clock,
      instantExecutor: async (cmd, partialText, signal) => {
        if (signal?.aborted) return;
        const exec = this.#customExecutor ?? this.#executor;
        try {
          const res = await exec.execute(
            cmd,
            this.#frameStore.latest(),
            signal ?? new AbortController().signal,
          );
          if (!signal?.aborted) {
            this.#loop.recordInstantCommand(partialText ?? cmd.raw, cmd, res);
          }
        } finally {
          // `instantExecutor` runs outside `#loop`, so `exec.execute(open_app)` sets
          // `#buddyState = "working"` / `#launcher.working = true` without a loop idle
          // transition. Reset back to idle if no real task has started so companion
          // never gets stranded in `.working` or blocks idle capture hibernation [WHI-2025].
          this.#resetOrphanWorkingStateIfIdle("instant_complete");
        }
      },
      onArchiveOnlyFrame: (frame) => {
        this.#loop.history.recordFrame(frame, "watch_archive");
      },
      isUserSpeaking: () =>
        this.#voice.isVadActive || this.#voice.waitsForRelease,
      isAsrInFlight: () => this.#voice.hasInFlightStt,
    });

    this.#wireLoopEvents();

    this.#offLeaseReleased = this.#actuatorLeaseManager.onRelease((event) => {
      const activeLease = this.#executor.activeLease;
      if (
        event.lease.owner === "skydive" &&
        activeLease?.leaseId === event.lease.leaseId &&
        activeLease.epoch === event.lease.epoch &&
        (event.reason === "preempted" ||
          event.reason === "ttl_expired" ||
          event.reason === "heartbeat_missed")
      ) {
        void this.#loop.stop("nack:lease_preempted");
      }
      const holder = this.#actuatorLeaseManager.currentSnapshot();
      if (holder && this.#companionConnected) {
        this.#sendLeaseSnapshotToCompanion(
          holder.owner,
          holder.leaseId,
          holder.epoch,
          holder.expiresAtWallMs,
        );
      }
    });

    let routerModel: VoiceRouterModel | undefined = options.voiceRouterModel;
    this.#voiceRouterShim = {
      setModel: (model: VoiceRouterModel | undefined): void => {
        routerModel = model;
      },
      get isConfigured(): boolean {
        return routerModel !== undefined;
      },
    };

    const initialVoiceCfg = this.#tryResolveInitialVoiceConfigSync();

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
      useNeuralVad: options.useNeuralVad ?? true,
      ...(initialVoiceCfg?.neuralVadFactory !== undefined
        ? { neuralVadFactory: initialVoiceCfg.neuralVadFactory }
        : options.neuralVadFactory !== undefined
          ? { neuralVadFactory: options.neuralVadFactory }
          : {}),
      logger: this.#logger,
      getUserMode: () => this.#settings.mode,
      getPlayedMs: () =>
        this.#companionCapabilities.has("playback_state")
          ? this.#companionPlayedMs
          : undefined,
      isAgentBusy: () =>
        this.isRunning ||
        this.#loop.state === "watching" ||
        this.#loop.isSoftPaused,
      isMicSuppressed: () => this.#micSuppressed(),
      isAgentSpeaking: () => this.#companionSpeaking || this.#ttsStreaming,
      isSpeakerEchoGated: () => this.#isSpeakerEchoGated(),
      onSendAudioClear: (reason, clearedBeforeSeq) => {
        const v2 = this.#companionCapabilities.has("speech_hold_v2");
        const audioActive =
          this.#companionSpeaking ||
          this.#ttsStreaming ||
          this.#voice.hasActiveXaiResponse ||
          this.#estimatedPcmPlayoutEndMs > this.#clock();
        this.#clearPlaybackEchoState();
        this.#abortStreamingTts();
        if (reason === "user_barge_in" && this.isRunning) {
          // Track U3: During an active task, never send `audio.clear(user_barge_in)`
          // because the native companion treats `user_barge_in` as
          // `cancelActiveExecutionFromHost` (killing in-flight `press Enter`
          // and wiping HUD ink). When TTS is actively playing, `watchdog_timeout`
          // clears companion audio playback without cancelling GUI commands.
          if (audioActive && this.#server.isClientConnected) {
            this.#server.sendJson("audio.clear", {
              reason: "watchdog_timeout",
            });
          }
          return;
        }
        this.#server.sendJson("audio.clear", {
          reason,
          cleared_before_seq: v2 ? undefined : clearedBeforeSeq,
        });
      },
      onSendTtsPcmChunk: (pcm24k) => {
        if (this.#privacyHoldActive || !this.#settings.spokenRepliesEnabled) {
          return;
        }
        this.#sendTtsBinaryChunk(pcm24k);
      },
      onTranscript: (text) => {
        this.#handleFinalVoiceUtterance(text);
      },
      onRealtimeTranscript: (text, isFinal) => {
        const trimmed = text.trim();
        if (!trimmed) return;
        this.#sendUserCaption(trimmed, isFinal, "voice");
        if (!isFinal) {
          this.#handleIncomingPartialTranscript(trimmed);
          return;
        }
        this.#resetPartialStopTracker();
        this.#triggerRouter.onUtteranceStart();
        this.emit("voiceTranscript", trimmed);
        if (this.#server.isClientConnected && !this.isRunning) {
          this.#server.sendJson("computer.label.updated", {
            state: "listening",
            label: "Listening...",
          });
        }
      },
      onAssistantText: (text) => {
        if (this.#privacyHoldActive) return;
        const trimmed = text.trim();
        if (!trimmed || !this.#server.isClientConnected) return;
        this.#server.sendJson("say", { text: trimmed, speak: false });
      },
      onConversation: (user, reply) => {
        if (this.#privacyHoldActive || !this.#server.isClientConnected) return;
        this.#memory?.recordConversation(user, reply);
      },
      onUtteranceStart: () => {
        this.#cancelEarlyApp();
        this.#logger.info("skydive.voice.vad_start", {
          vadBackend: this.#voice.vadBackend,
        });
        if (this.#voiceIntent) this.#loop.cancelBackgroundPrefill();
        if (this.#speechActiveStartedAtMs === undefined) {
          this.#speechActiveStartedAtMs = this.#clock();
        }
        this.#resetPartialStopTracker();
        this.#triggerRouter.onUtteranceStart();
        this.#triggerRouter.setUserSpeaking(true);
        if (this.#loop.state === "watching") {
          this.#loop.softPause(true);
        }
      },
      onSpeechOnset: () => {
        if (this.#speechActiveStartedAtMs === undefined) {
          this.#speechActiveStartedAtMs = this.#clock();
        }
        this.#holdForSpeech();
      },
      onNoSpeech: (reason) => {
        this.#cancelEarlyApp();
        this.#logger.info("skydive.voice.no_speech", { reason });
        this.#resetPartialStopTracker();
        if (
          !this.#voice.isVadActive &&
          !this.#voice.hasInFlightStt &&
          !this.#intentRequest
        ) {
          this.#speechActiveStartedAtMs = undefined;
          this.#releaseSpeechHold("allow");
        }
        this.#resetOrphanWorkingStateIfIdle("voice_no_speech");
      },
      onSpeculativeTranscript: (text) => {
        const trimmed = text.trim();
        if (trimmed) {
          this.#logger.info(
            "skydive.voice.partial",
            this.#voiceIntent || this.#followUp
              ? { chars: trimmed.length }
              : { text: trimmed },
          );
          this.#sendUserCaption(trimmed, false, "voice");
        }
        this.#handleIncomingPartialTranscript(trimmed);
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
          void this.#loop.stop("voice_teardown");
        };
        req.signal?.addEventListener("abort", onAbort, { once: true });
        try {
          return await this.runTurn(req.instruction, {
            mode: req.mode,
            fromSpeech: true,
            allowPreObservationDelegation: false,
          });
        } finally {
          req.signal?.removeEventListener("abort", onAbort);
        }
      },
      onExecuteDirectActionLine: async (rawLine, mode) => {
        await this.executeDirectActionLine(rawLine, {
          modeOverride: mode,
          coordinateSpaceOverride: "norm1000",
        });
      },
      onStopRequested: (reason, automatic) => {
        if (!automatic) {
          if (this.#speechHoldStartedAtMs !== undefined) {
            this.#metrics.recordPartialStopLatency(
              Math.max(0, this.#clock() - this.#speechHoldStartedAtMs),
            );
          }
          this.#metrics.recordVoiceTriage("stop");
          if (
            this.isRunning ||
            this.#loop.hasActiveTask ||
            this.#directActionAbort !== undefined
          ) {
            this.#speechHoldEpoch += 1;
            this.#sendComputerHold(true, this.#pendingSpeechSeq);
          }
        }
        this.#directActionAbort?.abort();
        this.#releaseSpeechHold("discard");
        this.stopSession(reason, {
          globalBrakeReason: "voice_stop",
          emitGlobalBrake: !automatic,
        });
      },
      onBargeIn: () => {
        if (this.#micSuppressed()) return;
        if (this.#speechActiveStartedAtMs === undefined) {
          this.#speechActiveStartedAtMs = this.#clock();
        }
        this.#holdForSpeech();
      },
      onVoiceError: (code) => {
        if (code === "local_voice_sidecar_unavailable") {
          this.controlCompanionMic("stop", false);
        }
        this.#logger.warn("skydive.voice.error", { code });
        this.#lastVoiceWarning = code;
        this.#lastError = code;
        this.#emitStatus();
      },
    });

    this.#logger.info("skydive.live.voice_configured", {
      voiceMode: this.#voice.voiceMode,
      activeTrack: this.#voice.activeTrack,
      vadBackend: this.#voice.vadBackend,
    });

    this.#wireServerEvents();
  }

  // ---------------------------------------------------------------------------
  // Public properties & getters (§13)
  // ---------------------------------------------------------------------------

  get transport(): SkydiveCompanionTransport {
    return this.#server;
  }

  get server(): SkydiveControlServer {
    if (!this.#udsServer) {
      throw new Error(
        "LiveSkydiveHost is using a custom SkydiveCompanionTransport; access host.transport instead of host.server",
      );
    }
    return this.#udsServer;
  }

  get socketPath(): string {
    return this.#server.endpoint;
  }

  get authToken(): string {
    return this.#server.authToken;
  }

  get sessionId(): string {
    return this.#sessionId;
  }

  get negotiatedCapabilities(): NegotiatedSkydiveCapabilities {
    return this.#negotiatedCapabilities;
  }

  get composition(): MultiDisplayComposition {
    return this.#composition;
  }

  get frameRing(): FrameRing {
    return this.#frameRing;
  }

  get frameStore(): LiveFrameStore {
    return this.#frameStore;
  }

  get loop(): LiveLoop {
    return this.#loop;
  }

  get dualTrackScheduler(): DualTrackScheduler {
    return this.#scheduler;
  }

  async runBackgroundSessionTask(
    input: BackgroundWorkerTaskInput,
  ): Promise<DualTrackTaskResult> {
    return this.#scheduler.submitBackgroundTask(input);
  }

  async triggerAotIdleMaintenance(): Promise<boolean> {
    if (this.#retiring || this.isRunning || this.#loop.state !== "idle") {
      return false;
    }
    return this.#loop.maybeRunAotIdleCompaction();
  }

  get triggerRouter(): LiveTriggerRouter {
    return this.#triggerRouter;
  }

  get executor(): CompanionExecutor {
    return this.#executor;
  }

  get metrics(): LiveMetrics {
    return this.#metrics;
  }

  get isRunning(): boolean {
    return this.#loop.state === "running" || this.#loop.state === "stopping";
  }

  get appNotes(): AppNotesStore {
    return this.#appNotes;
  }

  get memory(): SessionMemory | undefined {
    return this.#memory;
  }

  get voice(): VoiceSessionController {
    return this.#voice;
  }

  get voiceRouter(): {
    setModel(model: VoiceRouterModel | undefined): void;
    readonly isConfigured: boolean;
  } {
    return this.#voiceRouterShim;
  }

  get hostEvents(): SkydiveHostEventBus {
    return this.#hostEvents;
  }

  get #launcherState(): SkydiveLauncherState {
    if (this.#launcher.working) return "working";
    if (this.#launcher.visible) return "visible";
    return this.#launcher.returning ? "returning" : "closed";
  }

  // ---------------------------------------------------------------------------
  // Lifecycle & UI visibility (§13)
  // ---------------------------------------------------------------------------

  async start(): Promise<string> {
    this.#retiring = false;
    if (this.#storage && !this.#memory) {
      this.#memory = new SessionMemory(this.#storage);
    }
    this.#memory?.setPrivacyHold(this.#privacyHoldActive);
    const socketPath = await this.#server.start();
    this.#refreshVoiceIntent(true);
    this.#emitStatus();
    return socketPath;
  }

  async stop(
    reason: SkydiveStopReason = "shutdown",
    timeoutMs = 450,
  ): Promise<void> {
    this.#retiring = true;
    this.#voiceIntentLifecycle?.abort();
    this.#voiceIntentLifecycle = undefined;
    this.#cancelIntent(true);
    const deadline = performance.now() + Math.max(60, timeoutMs);
    this.#voiceRevision += 1;
    this.#hostMic?.finish?.(false);
    this.#clearIdleHibernateTimer();
    this.#capturePowerEpoch += 1;
    this.#flushCaptureStateWaiters(undefined);
    this.#releaseSpeechHold();
    this.#clearPlaybackEchoState();
    this.#abortStreamingTts();

    const loopStopReason = reason === "escape_killswitch" ? "user_esc" : reason;
    const drainBudget = Math.max(
      25,
      Math.min(180, deadline - performance.now()),
    );
    await Promise.race([
      this.#loop.stop(loopStopReason),
      new Promise<void>((resolve) => {
        const t = setTimeout(resolve, drainBudget);
        t.unref?.();
      }),
    ]);
    await this.#executor.endTask();
    await this.#scheduler.close();
    await this.#loop.close();

    this.#offLeaseReleased?.();
    this.#offLeaseReleased = undefined;
    this.#executor.dispose();
    if (this.#ownsLeaseManager) {
      this.#actuatorLeaseManager.dispose();
    }
    this.#explicitAdapter?.release?.();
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
    this.#companionCaptureState = undefined;
    this.#capturePowerState = "active";
    this.#needsPostWakeInspect = false;
    this.#launcher = { visible: false, working: false, returning: false };
    this.#buddyState = "idle";

    const voiceBudget = Math.max(
      40,
      Math.min(200, deadline - performance.now()),
    );
    await this.#voice.close(voiceBudget);
    const serverBudget = Math.max(40, deadline - performance.now());
    await this.#server.close(serverBudget);
    this.#frameStore.reset();
    this.#saveSettingsOnPrivacyClear = false;
    this.#memory?.close();
    this.#memory = undefined;
    this.#emitStatus();
    this.#hostEvents.dispose();
  }

  open(anchor?: SkydiveAnchor, openComposer = true): void {
    this.#launcher.visible = true;
    this.#launcher.returning = false;
    this.#triggerRouter.setEscPaused(false);
    this.wakeCapture("capsule_open");
    if (
      !this.#screenSuspended &&
      (this.#frameStore.latest() === undefined ||
        this.#clock() - (this.#frameStore.latest()?.ts ?? 0) > 1_000)
    ) {
      this.#requestImmediateCompanionFrame("capsule_open");
    }
    const inputEnabled = this.#voiceInputEnabled?.() !== false;
    if (inputEnabled) this.#voice.prewarmRealtimeSession();
    const opensWithVoice =
      inputEnabled &&
      !this.#hostMic &&
      !this.#privacyHoldActive &&
      this.#settings.opensWithVoice &&
      this.#companionCapabilities.has("mic_control");
    this.#server.sendJson("ui.visibility", {
      visible: true,
      open_composer: openComposer,
      ...(opensWithVoice ? { focus_composer: false } : {}),
      anchor,
    });
    const openBlock = this.#evaluatePermissionBlock({
      text: "",
      mode: this.#settings.mode,
      source: "open",
      checkMic: opensWithVoice,
    });
    if (openBlock) {
      this.#notifyPermissionBlocked(openBlock, { showReplyBubble: false });
    } else if (
      opensWithVoice &&
      (this.#companionMicState === "off" ||
        this.#companionMicState === "unavailable")
    ) {
      this.controlCompanionMic("start");
    } else if (!this.isRunning) {
      this.#armIdleHibernateIfEligible("idle_visible");
    }
    this.#emitStatus();
  }

  hide(): void {
    this.emit("openCancelled");
    this.#launcher.visible = false;
    this.#releaseSpeechHold();
    void this.#voice.handleAudioEnd(false);
    if (this.#settings.opensWithVoice || this.#companionMicState !== "off") {
      this.controlCompanionMic("stop", false);
    }
    this.#server.sendJson("ui.visibility", { visible: false });
    this.#emitStatus();
    if (
      this.#companionConnected &&
      this.#server.isClientConnected &&
      !this.isRunning
    ) {
      void this.drainAndHibernateCapture("capsule_hidden");
    }
  }

  setEnabled(enabled: boolean): void {
    if (this.#enabled === enabled) return;
    this.#enabled = enabled;
    if (!enabled) {
      this.stopSession("user_stop", { emitGlobalBrake: false });
      this.hide();
      return;
    }
    this.#emitStatus();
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
      ...(this.#lastError ? { error: this.#lastError } : {}),
    };
  }

  onStatus(cb: (status: SkydiveStatus) => void): () => void {
    this.#statusListeners.add(cb);
    return () => {
      this.#statusListeners.delete(cb);
    };
  }

  clearError(): void {
    if (this.#lastError === undefined && this.#lastVoiceWarning === undefined) {
      return;
    }
    this.#lastError = undefined;
    this.#lastVoiceWarning = undefined;
    this.#emitStatus();
  }

  stopSession(
    reason: SkydiveStopReason = "user_stop",
    options?: {
      readonly origin?: StopSessionOrigin;
      readonly globalBrakeReason?: GlobalBrakeReason;
      readonly emitGlobalBrake?: boolean;
    },
  ): void {
    const activeHandoffIds = this.getActiveHandoffIds();
    this.#stopEpoch += 1;
    this.#activeHandoffs.clear();
    this.#cancelVoiceWork();
    this.#cancelIntent(reason === "shutdown");
    if (reason === "shutdown") this.#retiring = true;
    this.emit("openCancelled");
    this.#resetPartialStopTracker();
    this.#speechActiveStartedAtMs = undefined;
    this.#lastPointerLanding = undefined;
    this.#recentDroppedVoiceTimestamps = [];
    this.#adaptiveHoldBypassUntilMs = 0;
    this.#directActionAbort?.abort();
    this.#releaseSpeechHold("discard");
    this.#clearPlaybackEchoState();
    this.#abortStreamingTts();
    this.#voice.resetSession();
    this.#triggerRouter.onStop();

    if (reason === "escape_killswitch") {
      this.#triggerRouter.setEscPaused(true);
    }
    const loopReason = reason === "escape_killswitch" ? "user_esc" : reason;
    void this.#loop.stop(loopReason);
    void this.#executor.endTask();

    if (
      this.#server.isClientConnected &&
      this.#companionCapabilities.has("turn_cancel")
    ) {
      this.#server.sendJson("turn.cancel", { reason });
    }
    this.#frameRing.clearSensitive();
    if (reason === "user_stop" || reason === "escape_killswitch") {
      this.#memory?.archiveUnverifiedActions();
    }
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
    } else {
      this.#server.sendJson("session.stop", { reason });
    }
    const shouldEmitGlobalBrake =
      options?.emitGlobalBrake !== false &&
      options?.origin !== "desktop_brake" &&
      (reason === "escape_killswitch" ||
        reason === "user_stop" ||
        options?.globalBrakeReason !== undefined);
    if (shouldEmitGlobalBrake) {
      const brakeEvent: HostGlobalBrakeEvent = {
        reason:
          options?.globalBrakeReason ??
          (reason === "escape_killswitch" ? "double_escape" : "user_stop"),
        origin: "skydive",
        timestampMs: this.#clock(),
        activeHandoffIds,
      };
      this.emit("globalBrake", brakeEvent);
    }
    this.#emitStatus();
  }

  setBeforePhysicalInputHook(
    hook: LiveSkydiveHostOptions["onBeforePhysicalInput"],
  ): void {
    this.#beforePhysicalInputHook = hook;
  }

  setBackgroundDelegationBridge(
    bridge: LiveSkydiveHostOptions["backgroundDelegationBridge"],
    isReady?: () => boolean,
  ): void {
    this.#backgroundDelegationBridge = bridge;
    this.#isBackgroundDelegationReady = isReady;
  }

  #currentHandoffDepth(): number {
    let maxDepth = 0;
    for (const depth of this.#activeHandoffs.values()) {
      if (depth > maxDepth) maxDepth = depth;
    }
    return maxDepth;
  }

  getPendingEscalationPacket(handoffId: string): HandoffPacketV1 | undefined {
    return this.#pendingEscalationPackets.get(handoffId);
  }

  getBackgroundState(): HostBackgroundStateUpdate {
    return this.#backgroundState;
  }

  getActiveHandoffIds(): readonly string[] {
    const ids = new Set<string>(this.#trackedHandoffIds);
    for (const task of this.#backgroundState.tasks ?? []) {
      if (
        task.handoffId &&
        (task.status === "running" || task.status === "awaiting_approval")
      ) {
        ids.add(task.handoffId);
      }
    }
    return [...ids];
  }

  getBackgroundDigests(): readonly string[] {
    return [...this.#backgroundDigests];
  }

  updateBackgroundState(state: HostBackgroundStateUpdate): void {
    this.#backgroundState = state;
    if (state.tasks) {
      for (const task of state.tasks) {
        if (!task.handoffId) continue;
        if (task.status === "running" || task.status === "awaiting_approval") {
          this.#trackedHandoffIds.add(task.handoffId);
        } else {
          this.#trackedHandoffIds.delete(task.handoffId);
        }
      }
    }
    if (state.activeCount === 0 && (state.awaitingApprovalCount ?? 0) === 0) {
      this.#trackedHandoffIds.clear();
    }
    // Surface background progress/approval summary on native capsule detail
    // when foreground Skydive is idle (MVP without requiring native rebuild).
    if (
      this.#server.isClientConnected &&
      !this.isRunning &&
      !this.#retiring &&
      this.#buddyState === "idle"
    ) {
      const approvalCount = state.awaitingApprovalCount ?? 0;
      const detail =
        approvalCount > 0
          ? `后台等待审批 (${String(approvalCount)})${state.summary ? `: ${state.summary}` : ""}`
          : state.activeCount > 0
            ? `后台运行中 (${String(state.activeCount)})${state.summary ? `: ${state.summary}` : ""}`
            : undefined;
      this.#server.sendJson("computer.label.updated", {
        state: "idle",
        label: "Ready",
        ...(detail ? { detail } : {}),
      });
    }
    this.#emitStatus();
  }

  injectBackgroundNote(note: HostBackgroundNotePayload): {
    readonly injected: boolean;
    readonly spoke: boolean;
  } {
    const now = this.#clock();
    const prefix = note.handoffId
      ? `[Background ${note.kind} handoffId=${note.handoffId}]`
      : `[Background ${note.kind}]`;
    const formatted = `${prefix} ${note.summary}`.slice(0, 400);

    this.#backgroundDigests.push(formatted);
    if (this.#backgroundDigests.length > 8) {
      this.#backgroundDigests.splice(0, this.#backgroundDigests.length - 8);
    }
    if (note.packet) {
      this.#pendingEscalationPackets.set(note.packet.handoffId, note.packet);
      if (this.#pendingEscalationPackets.size > 16) {
        const oldest = this.#pendingEscalationPackets.keys().next().value;
        if (oldest !== undefined) {
          this.#pendingEscalationPackets.delete(oldest);
        }
      }
    }
    // Persist across turns in both history vault AND user-role background note
    // queue (never Message 0 system prompt, preserving KV-cache prefixEpoch and
    // keeping untrusted background content strictly out of system instructions).
    // A failed worker's summary can contain a raw exception. Keep the
    // diagnostic in the host digest and expose only the outcome to the model.
    const context = note.kind === "failed" ? prefix : formatted;
    this.#loop.history.recordProbe("background_note", context, now);
    this.#loop.enqueueBackgroundContextNote(context);

    if (
      note.handoffId &&
      (note.kind === "completed" || note.kind === "failed")
    ) {
      this.#trackedHandoffIds.delete(note.handoffId);
      this.#pendingEscalationPackets.delete(note.handoffId);
    }

    let spoke = false;
    if (
      note.kind !== "failed" &&
      this.#server.isClientConnected &&
      !this.#privacyHoldActive
    ) {
      const allowSpeak = Boolean(
        note.speak &&
        !this.isRunning &&
        !this.#loop.hasActiveTask &&
        this.#settings.spokenRepliesEnabled &&
        this.#voice.voiceMode !== "xai-live" &&
        (this.#voice.voiceMode !== "off" || Boolean(this.#voice.ttsAdapter)),
      );
      this.#dispatchSay(note.summary, allowSpeak, true);
      spoke = allowSpeak;
    }

    this.#hostEvents.publish({
      kind: "background.note",
      summary: formatted,
      metadata: {
        kind: note.kind,
        ...(note.handoffId ? { handoffId: note.handoffId } : {}),
        spoke,
      },
    });
    return { injected: true, spoke };
  }

  async delegateBackgroundTask(input: {
    readonly goal: string;
    readonly tier: BackgroundDelegationTier;
    readonly targetAppOrUrl?: string;
    readonly rawUserUtterance?: string;
    readonly completedReceipts?: readonly HandoffReceiptV1[];
    readonly sideEffectWarning?: string;
    readonly handoffReason?: HandoffReason;
    readonly stuckSignal?: StuckFallbackSignal;
    readonly timeoutMs?: number;
  }): Promise<HostDelegateBackgroundResolution> {
    const requestId = `del_${randomUUID()}`;
    if (this.#currentHandoffDepth() >= MAX_HANDOFF_DEPTH) {
      return {
        requestId,
        ok: false,
        accepted: false,
        rejectionCode: "HANDOFF_DEPTH_EXCEEDED",
        error:
          "Cannot re-delegate a task with handoffDepth >= 1; complete in foreground.",
      };
    }
    if (!this.#backgroundDelegationBridge) {
      return {
        requestId,
        ok: false,
        accepted: false,
        rejectionCode: "HOST_BRIDGE_UNAVAILABLE",
        error: "Host background delegation bridge is not connected.",
      };
    }
    const handoffId = `ho_${randomUUID()}`;
    const stopEpochAtStart = this.#stopEpoch;
    const packet: HandoffPacketV1 = {
      schemaVersion: 1,
      handoffId,
      originEngine: "skydive",
      handoffDepth: 1,
      ...(input.handoffReason ? { handoffReason: input.handoffReason } : {}),
      ...(input.stuckSignal ? { stuckSignal: input.stuckSignal } : {}),
      goal: input.goal.trim(),
      ...(input.targetAppOrUrl ? { targetAppOrUrl: input.targetAppOrUrl } : {}),
      completedReceipts: input.completedReceipts
        ? [...input.completedReceipts]
        : [],
      ...(input.sideEffectWarning
        ? { sideEffectWarning: input.sideEffectWarning }
        : {}),
      createdAtMs: this.#clock(),
    };
    const event: HostDelegateBackgroundTaskEvent = {
      requestId,
      tier: input.tier,
      packet,
      ...(input.timeoutMs !== undefined ? { timeoutMs: input.timeoutMs } : {}),
    };
    this.#trackedHandoffIds.add(handoffId);
    const resolution = await this.#backgroundDelegationBridge(event);
    const overrideHandoffId =
      typeof resolution.handoffId === "string" &&
      resolution.handoffId.trim().length > 0
        ? resolution.handoffId.trim().slice(0, 128)
        : undefined;
    const resolvedHandoffId = overrideHandoffId ?? handoffId;
    if (
      !resolution.ok ||
      resolution.accepted === false ||
      this.#stopEpoch !== stopEpochAtStart
    ) {
      this.#trackedHandoffIds.delete(handoffId);
      if (resolvedHandoffId !== handoffId) {
        this.#trackedHandoffIds.delete(resolvedHandoffId);
      }
    } else if (resolvedHandoffId !== handoffId) {
      this.#trackedHandoffIds.delete(handoffId);
      this.#trackedHandoffIds.add(resolvedHandoffId);
    }
    return {
      ...resolution,
      requestId,
      handoffId: resolvedHandoffId,
    };
  }

  acceptHandoff(packet: HandoffPacketV1): {
    readonly accepted: boolean;
    readonly handoffId: string;
    readonly error?: string;
  } {
    if (this.#retiring) {
      return {
        accepted: false,
        handoffId: packet.handoffId,
        error: "shutdown",
      };
    }
    if (!this.#enabled) {
      return {
        accepted: false,
        handoffId: packet.handoffId,
        error: "disabled",
      };
    }
    if (packet.handoffDepth > MAX_HANDOFF_DEPTH) {
      return {
        accepted: false,
        handoffId: packet.handoffId,
        error: "HANDOFF_DEPTH_EXCEEDED",
      };
    }
    const prompt = formatHandoffPromptForForeground(packet);
    this.#trackedHandoffIds.delete(packet.handoffId);
    this.#pendingEscalationPackets.delete(packet.handoffId);
    const handoffToken = Symbol(`handoff:${packet.handoffId}`);
    this.#activeHandoffs.set(handoffToken, Math.max(1, packet.handoffDepth));
    this.#loop.history.recordProbe(
      "handoff_accepted",
      `Accepted foreground handoff ${packet.handoffId} (depth=${String(packet.handoffDepth)}, receipts=${String(packet.completedReceipts.length)})`,
      this.#clock(),
    );
    this.#wakeCaptureForActivity("handoff_accepted");
    // Launch asynchronously so host-ipc `session.accept_handoff` returns in <10ms
    // without tripping Desktop's default RPC timeout.
    void this.#runLiveTask(prompt, "text", {
      mode: "drive",
      handoffPacket: packet,
      handoffToken,
      allowPreObservationDelegation: false,
    }).catch((err) => {
      this.#activeHandoffs.delete(handoffToken);
      this.#logger.warn("skydive.handoff.run_failed", {
        handoffId: packet.handoffId,
        error: err instanceof Error ? err.message : String(err),
      });
    });
    return { accepted: true, handoffId: packet.handoffId };
  }

  // ---------------------------------------------------------------------------
  // Settings (§13 — never fail on secure_input or transient voice errors)
  // ---------------------------------------------------------------------------

  getSettings(
    dryRunCheck?: "passed" | "failed",
  ): readonly SkydiveSettingsSection[] {
    return buildSkydiveSettingsSections(this.#settings, {
      dryRunCheck,
      activeDisplayLabel: `Display ${String(this.#composition.activeDisplayId)} (${String(this.#composition.pixelWidth)}x${String(this.#composition.pixelHeight)})`,
      resolvedPlannerIsRemote:
        this.#isPlannerEndpointRemote?.(this.#settings) ??
        this.#isCurrentEndpointRemote(),
      reusedVoiceKeyProvider: this.#getReusedVoiceKeyProvider?.(),
      reusedByokSummary: this.#getReusedByokSummary?.(this.#settings),
      providerChoices: this.#getProviderChoices?.(this.#settings),
      modelChoices: this.#getModelChoices?.(this.#settings),
    });
  }

  getSettingsState(): SkydiveSettingsState {
    return this.#settings;
  }

  handleSettingRequest(
    id: string,
    value: string,
    reply: (result: LiveSettingUpdateReply) => void,
  ): void {
    if (id !== "runDryRunCheck") {
      reply(this.updateSetting(id, value));
      return;
    }
    const finish = (ok: boolean, error?: string): void => {
      const sections = this.getSettings(ok ? "passed" : "failed");
      reply({
        ok,
        sections,
        settings: sections,
        state: this.#settings,
        ...(ok ? {} : { error: error ?? "Dry-run check failed." }),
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
    _options?: { readonly fromTrustedHost?: boolean },
  ): LiveSettingUpdateReply {
    const normalized = applyLiveHostSettingUpdate(this.#settings, id, value);
    if (!normalized.ok) {
      const sections = this.getSettings();
      return {
        ok: false,
        sections,
        settings: sections,
        state: this.#settings,
        ...(normalized.error ? { error: normalized.error } : {}),
      };
    }

    if (normalized.enabledToggle !== undefined) {
      this.setEnabled(normalized.enabledToggle);
      const sections = this.getSettings();
      return {
        ok: true,
        sections,
        settings: sections,
        state: this.#settings,
      };
    }

    if (normalized.extraMetadata) {
      this.#extraSettingsMetadata = {
        ...this.#extraSettingsMetadata,
        ...normalized.extraMetadata,
      };
    }

    const prevMode = this.#settings.mode;
    this.#settings = normalized.nextState;

    if (prevMode !== this.#settings.mode) {
      this.#retireDemandAx();
      if (this.#voiceIntent || this.#followUp) {
        this.#cancelIntent(true);
        this.#releaseSpeechHold("discard");
      }
      this.#voice.supersedeRecognition();
      void this.#loop.stop("mode_changed");
      this.#frameRing.clearSensitive();
    }

    if (normalized.canonicalIds.includes("coordinateSpace")) {
      this.#loop.syncTargetPrompt();
    }

    if (normalized.canonicalIds.includes("systemPrompt")) {
      this.#syncLoopCustomInstructions();
    }

    if (
      normalized.canonicalIds.includes("spokenRepliesEnabled") &&
      !this.#settings.spokenRepliesEnabled
    ) {
      const audioActive =
        this.#companionSpeaking ||
        this.#ttsStreaming ||
        this.#isSpeakerEchoGated() ||
        this.#voice.hasActiveXaiResponse ||
        this.#estimatedPcmPlayoutEndMs > this.#clock();
      this.#clearPlaybackEchoState();
      this.#abortStreamingTts();
      if (audioActive && this.#server.isClientConnected) {
        this.#server.sendJson("audio.clear", {
          reason: "voice_reconfigure",
        });
      }
    }

    // Never fail settings writes during `secure_input` / privacy hold: apply
    // in memory immediately and persist to SQLite once privacy hold clears.
    if (this.#privacyHoldActive && this.#memory) {
      this.#saveSettingsOnPrivacyClear = true;
    } else {
      try {
        this.#memory?.saveSettings(this.#settings);
      } catch {
        this.#saveSettingsOnPrivacyClear = true;
      }
    }

    if (settingTriggersModelRefresh(normalized.canonicalIds)) {
      this.#explicitAdapter = undefined;
      this.#refreshLiveModelFromSettings();
    }

    if (normalized.canonicalIds.includes("speculativeVoicePrefetch")) {
      this.#voice.setSpeculativePrefetchEnabled(
        this.#settings.speculativeVoicePrefetch,
      );
    }

    let warning: string | undefined;
    if (settingTriggersVoiceRefresh(normalized.canonicalIds)) {
      warning = this.#triggerNonFatalVoiceRefresh();
    }

    this.emit("settingsUpdated", this.#settings);

    if (
      this.#companionConnected &&
      settingTriggersCompanionSync(normalized.canonicalIds)
    ) {
      this.#syncCompanionSettings(
        normalized.canonicalIds.includes("launcherShortcut"),
      );
    }

    this.#emitStatus();
    const sections = this.getSettings();
    return {
      ok: true,
      sections,
      settings: sections,
      state: this.#settings,
      ...(warning !== undefined ? { warning } : {}),
    };
  }

  // ---------------------------------------------------------------------------
  // Voice & Microphone (§13)
  // ---------------------------------------------------------------------------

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
    const revision = this.#prepareVoiceReconfigure();

    let resolved: SkydiveVoiceRuntimeConfig;
    try {
      resolved =
        override ??
        (this.#voiceConfigResolver
          ? await this.#voiceConfigResolver(this.#settings)
          : {
              voiceMode: this.#settings.voiceMode,
              sttAdapter: undefined,
              ttsAdapter: undefined,
            });
    } catch (err) {
      if (this.#voiceRevision !== revision) return;
      const msg = err instanceof Error ? err.message : String(err);
      this.#lastVoiceWarning = msg;
      this.#logger.warn("skydive.voice.reconfigure_error", { error: msg });
      return;
    }

    return this.#finishVoiceReconfigure(revision, resolved);
  }

  async tryReserveHostMicrophone(): Promise<(() => void) | undefined> {
    if (
      this.#hostMic ||
      [...this.#nativeMicOwners].some(
        (id) => !this.#companionConnected || id !== this.#sessionId,
      ) ||
      this.#voice.isRecording ||
      !["off", "unavailable"].includes(this.#companionMicState)
    ) {
      return undefined;
    }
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
      this.#hostMic = { id };
      return release;
    }
    if (!this.#companionCapabilities.has("voice.host_mic_reservation")) {
      return undefined;
    }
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
        ) {
          finish(false);
        }
      } catch {
        finish(false);
      }
    });
    if (!granted) {
      release();
      return undefined;
    }
    return release;
  }

  controlCompanionMic(
    action: SkydiveMicControlAction,
    commit?: boolean,
  ): boolean {
    if (
      ((this.#privacyHoldActive || !this.#launcher.visible) &&
        action === "start") ||
      ((action === "start" || action === "unmute") &&
        (this.#hostMic || this.#voiceInputEnabled?.() === false)) ||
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

  notifyCompanionExited(sessionId: string): (() => boolean) | undefined {
    this.#nativeMicOwners.delete(sessionId);
    return this.#executor.createInputRecoveryConfirm(sessionId);
  }

  // ---------------------------------------------------------------------------
  // Model hot-swap & provider profile (§7, §13, §14)
  // ---------------------------------------------------------------------------

  setModelAdapter(adapter: ModelAdapter): void {
    this.#lastError = undefined;
    this.#explicitAdapter = adapter;
    this.#refreshLiveModelFromSettings();
    this.#emitStatus();
  }

  async reconfigureModelAdapter(
    adapterOrFactory?: ModelAdapter | (() => ModelAdapter),
    drainTimeoutMs = 500,
  ): Promise<void> {
    this.#lastError = undefined;
    const run = async (): Promise<void> => {
      if (this.isRunning) {
        await Promise.race([
          this.#loop.stop("provider_reconfigured"),
          new Promise<void>((resolve) => {
            const t = setTimeout(resolve, Math.max(50, drainTimeoutMs));
            t.unref?.();
          }),
        ]);
      }
      const nextAdapter =
        typeof adapterOrFactory === "function"
          ? adapterOrFactory()
          : adapterOrFactory;
      if (nextAdapter !== undefined) {
        this.#explicitAdapter = nextAdapter;
      }
      this.#refreshLiveModelFromSettings();
      this.#emitStatus();
    };
    const next = this.#reconfigTail.then(run, run);
    this.#reconfigTail = next.then(
      () => undefined,
      () => undefined,
    );
    return next;
  }

  // ---------------------------------------------------------------------------
  // Capture power, permissions & window exclusions (§13)
  // ---------------------------------------------------------------------------

  getCapturePowerSnapshot(): LiveCapturePowerSnapshot {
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
    const neededWake =
      this.#capturePowerState !== "active" ||
      this.#companionCaptureState?.state === "hibernated" ||
      this.#companionCaptureState?.state === "draining";
    if (neededWake) {
      this.#needsPostWakeInspect = true;
    }
    this.#capturePowerState = "active";
    this.#reopenCaptureFrames();
    if (
      neededWake &&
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

  #requestImmediateCompanionFrame(reason: string): void {
    this.wakeCapture(reason);
    if (this.#server.isClientConnected && !this.#privacyHoldActive) {
      this.#server.sendJson("computer.inspect.request", {
        request_id:
          reason === "preflight_target_check"
            ? `${PREFLIGHT_CAPTURE_PREFIX}${randomUUID()}`
            : randomUUID(),
        tier: "standard",
      });
    }
  }

  notifyWindowShareCaptureState(
    active: boolean,
  ): Promise<LiveCaptureHibernateResult> | undefined {
    this.#windowShareCaptureActive = active;
    if (
      active &&
      !this.#launcher.visible &&
      !this.isRunning &&
      this.#companionConnected &&
      this.#server.isClientConnected
    ) {
      return this.drainAndHibernateCapture("window_share_active");
    }
    return undefined;
  }

  setIdleCaptureHibernateMs(ms: number): void {
    const normalized =
      Number.isFinite(ms) && ms > 0 ? Math.max(50, Math.floor(ms)) : 0;
    if (this.#idleCaptureHibernateMs === normalized) return;
    this.#idleCaptureHibernateMs = normalized;
    if (normalized <= 0) {
      this.#clearIdleHibernateTimer();
      return;
    }
    this.#armIdleHibernateIfEligible("idle_config_updated");
  }

  getIdleCaptureHibernateMs(): number {
    return this.#idleCaptureHibernateMs;
  }

  #canHibernateWhenVisible(): boolean {
    return (
      this.#negotiatedCapabilities.supportsCaptureIdleVisible &&
      !this.isRunning &&
      !this.#loop.hasActiveTask &&
      !this.#launcher.working &&
      this.#activeDirectActionCount === 0 &&
      !this.#executor.hasPendingConfirmation &&
      !this.#hostMic &&
      this.#companionMicState !== "listening" &&
      !this.#proactiveWatchEnabled
    );
  }

  #wakeCaptureForActivity(reason: string): void {
    const wasHibernated =
      this.#capturePowerState !== "active" ||
      this.#companionCaptureState?.state === "hibernated" ||
      this.#companionCaptureState?.state === "draining";
    this.wakeCapture(reason);
    if (
      !this.#screenSuspended &&
      (wasHibernated ||
        this.#frameStore.latest() === undefined ||
        this.#clock() - (this.#frameStore.latest()?.ts ?? 0) > 1_000)
    ) {
      this.#requestImmediateCompanionFrame(reason);
    }
  }

  async drainAndHibernateCapture(
    reason = "capsule_hidden",
    drainTimeoutMs = this.#captureDrainTimeoutMs,
    options?: { readonly allowWhenVisible?: boolean },
  ): Promise<LiveCaptureHibernateResult> {
    const allowWhenVisible =
      options?.allowWhenVisible === true || reason === "idle_visible";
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
    const ringDrained =
      await this.#frameRing.waitForWaitersDrained(totalBudget);
    const drainedHost =
      ringDrained && this.#executor.inFlightReceiptCount === 0;

    const blockedByActivity = allowWhenVisible
      ? !this.#canHibernateWhenVisible()
      : this.#launcher.visible || this.isRunning;

    if (
      this.#capturePowerEpoch !== myEpoch ||
      !this.#companionConnected ||
      !this.#server.isClientConnected ||
      blockedByActivity ||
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
    const requestId = `hib-${String(myEpoch)}-${randomUUID().slice(0, 8)}`;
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
        if (
          st.request_id === requestId &&
          (st.state === "hibernated" || st.reason === "hibernate_refused")
        ) {
          finish(st);
        }
      };
      cancelWaiter = () => finish(undefined);
      const timer = setTimeout(() => finish(undefined), ackWaitMs);
      timer.unref?.();
      this.#captureStateWaiters.add(onState);
    });

    this.#captureFramesClosed = true;
    this.#needsPostWakeInspect = true;
    this.#frameRing.clearSensitive();
    this.#composition.reset();
    const sent = this.#server.sendJson("capture.power", {
      state: "hibernate",
      reason,
      drain_timeout_ms: companionDrainBudget,
      request_id: requestId,
      ...(allowWhenVisible ? { allow_when_visible: true } : {}),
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
    const blockedAfterAck = allowWhenVisible
      ? !this.#canHibernateWhenVisible()
      : this.#launcher.visible || this.isRunning;
    if (
      this.#capturePowerEpoch !== myEpoch ||
      !this.#companionConnected ||
      !this.#server.isClientConnected ||
      blockedAfterAck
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

    if (
      ackState?.state !== "hibernated" ||
      ackState?.reason === "hibernate_refused"
    ) {
      if (ackState?.state === "hibernated") {
        // Companion refused this request while already hibernated from an earlier transition:
        // keep host synchronized with companion's hibernated state without waking it.
        this.#capturePowerState = "hibernated";
        return {
          hibernated: false,
          epoch: myEpoch,
          companionAcked: true,
          drainedHost,
        };
      }
      this.#capturePowerState = "active";
      this.#reopenCaptureFrames();
      if (
        ackState?.reason !== "hibernate_refused" &&
        this.#companionConnected &&
        this.#server.isClientConnected
      ) {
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
    if (this.isRunning) {
      void this.#loop.stop("window_exclusions_changed");
    }
    this.#frameRing.clearSensitive();
    this.#composition.reset();
    if (this.#companionConnected) {
      this.#server.sendJson("ui.excluded_windows", {
        window_ids: this.#excludedWindowIds,
        exclusion_epoch: this.#exclusionEpoch,
      });
    }
  }

  respondToConfirmation(confirmId: string, approved: boolean): boolean {
    return this.#executor.respondPendingConfirmationFromHost(
      confirmId,
      approved,
    );
  }

  getPermissions(): SkydivePermissionsStatus {
    return this.#permissions;
  }

  getCompanionCapabilities(): readonly string[] {
    return [...this.#companionCapabilities];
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
      timer.unref?.();
      this.#pendingPermissionsWaiter = waiter;
    });
    this.#server.sendJson(type, { permission, action });
    return wait;
  }

  // ---------------------------------------------------------------------------
  // Host Events, Snapshot Consent & Delegation (§13)
  // ---------------------------------------------------------------------------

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

  // ---------------------------------------------------------------------------
  // Runtime Metrics, Proactive Watch & Memory / Session History (§13, §14)
  // ---------------------------------------------------------------------------

  getFullDuplexRuntimeSnapshot(): FullDuplexRuntimeSnapshot {
    return this.#metrics.snapshot();
  }

  /**
   * Captures a sanitized desktop snapshot (or 4K `roi` inspect crop) for MCP / Host-Bridge callers.
   * Fail-closed when privacy hold or `secure_input` is active.
   */
  async captureSnapshot(
    options: {
      readonly roi?: readonly [number, number, number, number];
      readonly coordinateSpace?: ResolvedCoordinateSpace;
      readonly waitMs?: number;
      readonly signal?: AbortSignal;
    } = {},
  ): Promise<
    | {
        readonly ok: true;
        readonly seq: number;
        readonly width: number;
        readonly height: number;
        readonly jpegBase64: string;
        readonly source: "full_frame" | "companion_inspect" | "frame_crop";
        readonly frontmostBundleId?: string;
        readonly cursor?: { readonly x: number; readonly y: number };
        readonly axElementCount: number;
      }
    | {
        readonly ok: false;
        readonly error: string;
      }
  > {
    if (this.#privacyHoldActive || this.#screenSuspended) {
      return { ok: false, error: "privacy_suppressed" };
    }
    if (this.#capturePowerState !== "active") {
      this.wakeCapture("mcp_snapshot");
    }
    let frame = this.#frameStore.latest();
    const waitMs = Math.max(0, Math.min(10_000, options.waitMs ?? 1_500));
    if (!frame && waitMs > 0) {
      const deadline = Date.now() + waitMs;
      while (!frame && Date.now() < deadline && !options.signal?.aborted) {
        await new Promise<void>((resolve) => {
          const t = setTimeout(resolve, 25);
          t.unref?.();
        });
        frame = this.#frameStore.latest();
      }
    }
    if (this.#privacyHoldActive || this.#screenSuspended) {
      return { ok: false, error: "privacy_suppressed" };
    }
    if (!frame) {
      return { ok: false, error: "no_frame_available" };
    }
    if (frame.secureInput === true) {
      return { ok: false, error: "secure_input" };
    }

    const meta = this.#executor.latestFrameMeta;
    const axCount = this.#executor.latestAxElements?.elements.length ?? 0;

    if (options.roi) {
      const abortCtrl = new AbortController();
      const sig = options.signal ?? abortCtrl.signal;
      const roiRes = await this.#inspectRoiRegion({
        rect: options.roi,
        coordinateSpace:
          options.coordinateSpace ?? this.#resolveEffectiveCoordinateSpace(),
        frame,
        signal: sig,
      });
      if (!roiRes) {
        return { ok: false, error: "roi_inspect_unavailable" };
      }
      return {
        ok: true,
        seq: frame.seq,
        width: roiRes.width,
        height: roiRes.height,
        jpegBase64: Buffer.from(
          roiRes.jpeg.buffer,
          roiRes.jpeg.byteOffset,
          roiRes.jpeg.byteLength,
        ).toString("base64"),
        source: roiRes.source,
        ...(meta?.frontmost_bundle_id
          ? { frontmostBundleId: meta.frontmost_bundle_id }
          : {}),
        ...(meta?.cursor ? { cursor: meta.cursor } : {}),
        axElementCount: axCount,
      };
    }

    return {
      ok: true,
      seq: frame.seq,
      width: frame.width,
      height: frame.height,
      jpegBase64: Buffer.from(
        frame.jpeg.buffer,
        frame.jpeg.byteOffset,
        frame.jpeg.byteLength,
      ).toString("base64"),
      source: "full_frame",
      ...(meta?.frontmost_bundle_id
        ? { frontmostBundleId: meta.frontmost_bundle_id }
        : {}),
      ...(meta?.cursor ? { cursor: meta.cursor } : {}),
      axElementCount: axCount,
    };
  }

  /**
   * Executes a single validated Skydive DSL command line directly through
   * `CompanionExecutor` + `SafetyGate` + AX/UIA snapping without an extra VLM hop.
   */
  async executeDirectActionLine(
    rawLine: string,
    options: {
      readonly signal?: AbortSignal;
      readonly modeOverride?: SkydiveMode;
      readonly coordinateSpaceOverride?: ResolvedCoordinateSpace;
    } = {},
  ): Promise<{
    readonly ok: boolean;
    readonly verb?: string;
    readonly error?: string;
    readonly landing?: readonly [number, number];
  }> {
    if (this.#privacyHoldActive || this.#screenSuspended) {
      return { ok: false, error: "privacy_suppressed" };
    }
    const trimmed = rawLine.trim();
    const cmd = parseLiveCommand(trimmed);
    if (!cmd) {
      return { ok: false, error: "invalid_command_syntax" };
    }
    if (cmd.kind === "control") {
      if (cmd.verb === "wait") {
        const ms = Math.max(10, Math.min(10_000, Number(cmd.args.ms ?? 250)));
        await new Promise<void>((resolve) => {
          const t = setTimeout(resolve, ms);
          t.unref?.();
        });
        return { ok: true, verb: "wait" };
      }
      return { ok: true, verb: cmd.verb };
    }
    const effectiveMode = options.modeOverride ?? this.#settings.mode;
    if (
      cmd.kind === "gui" &&
      cmd.verb !== "switch_display" &&
      effectiveMode === "guide"
    ) {
      return { ok: false, verb: cmd.verb, error: "guide_mode_readonly" };
    }

    this.#activeDirectActionCount += 1;
    let releaseTurn!: () => void;
    const prevChain = this.#directActionChain;
    this.#directActionChain = new Promise<void>((resolve) => {
      releaseTurn = resolve;
    });

    try {
      await prevChain.catch(() => undefined);
      if (options.signal?.aborted) {
        return { ok: false, verb: cmd.verb, error: "aborted" };
      }
      if (this.#loop.state !== "idle") {
        await this.#loop.stop("direct_action");
      }
      const controller = new AbortController();
      const onExternalAbort = (): void => controller.abort();
      options.signal?.addEventListener("abort", onExternalAbort, {
        once: true,
      });
      this.#directActionAbort = controller;
      const exec = this.#customExecutor ?? this.#executor;
      const prevCoordOverride = this.#directActionCoordinateSpaceOverride;
      if (options.coordinateSpaceOverride !== undefined) {
        this.#directActionCoordinateSpaceOverride =
          options.coordinateSpaceOverride;
      }
      if (this.#capturePowerState !== "active") {
        this.wakeCapture("direct_action");
      }
      let frame = this.#frameStore.latest();
      if (
        !frame &&
        this.#server.isClientConnected &&
        cmd.verb !== "open_app" &&
        cmd.verb !== "open_url" &&
        cmd.kind !== "reply" &&
        cmd.verb !== "clear"
      ) {
        const deadline = Date.now() + 1_500;
        while (!frame && Date.now() < deadline && !controller.signal.aborted) {
          await new Promise<void>((resolve) => {
            const t = setTimeout(resolve, 25);
            t.unref?.();
          });
          frame = this.#frameStore.latest();
        }
      }
      exec.beginTask();
      try {
        const res = await exec.execute(cmd, frame, controller.signal);
        if (res.ok) {
          this.#loop.history.recordActionResult(0, res);
        }
        return {
          ok: res.ok,
          verb: cmd.verb,
          ...(res.error !== undefined ? { error: res.error } : {}),
          ...(res.landing !== undefined ? { landing: res.landing } : {}),
        };
      } finally {
        this.#directActionCoordinateSpaceOverride = prevCoordOverride;
        options.signal?.removeEventListener("abort", onExternalAbort);
        await exec.endTask().catch(() => undefined);
        if (this.#directActionAbort === controller) {
          this.#directActionAbort = undefined;
        }
      }
    } finally {
      this.#activeDirectActionCount = Math.max(
        0,
        this.#activeDirectActionCount - 1,
      );
      releaseTurn();
      this.#resetOrphanWorkingStateIfIdle("direct_action_complete");
    }
  }

  /**
   * Queries the AES-256-GCM `EpisodicTimelineVault` backing `LiveHistory`
   * (scanning lightweight summaries only and decrypting `<= 6` matched JPEG blobs).
   */
  recallTimeline(
    input:
      | string
      | LiveRecallDirective
      | {
          readonly mode?: undefined;
          readonly query?: string;
          readonly keyword?: string;
          readonly lastSeconds?: number;
          readonly start?: number | string;
          readonly end?: number | string;
          readonly maxFrames?: number;
          readonly maxChars?: number;
          readonly maxEntries?: number;
          readonly includeFrameBase64?: boolean;
        },
  ): {
    readonly text: string;
    readonly totalMatchedEntries: number;
    readonly totalMatchedFrames: number;
    readonly entries: ReadonlyArray<{
      readonly id: number;
      readonly timestampMs: number;
      readonly kind: string;
      readonly summary: string;
      readonly seq?: number;
      readonly redacted?: boolean;
    }>;
    readonly frames: ReadonlyArray<{
      readonly seq: number;
      readonly ts: number;
      readonly width: number;
      readonly height: number;
      readonly jpegBase64?: string;
    }>;
  } {
    if (typeof input === "string" || input.mode !== undefined) {
      const rawQuery: string | LiveRecallDirective =
        typeof input === "string"
          ? /^(?:recall_history|search_history)\b/i.test(input.trim())
            ? input.trim()
            : `recall_history ${input.trim()}`
          : input;
      const recalled = this.#loop.history.recall(rawQuery);
      return {
        text: recalled.text,
        totalMatchedEntries: recalled.totalMatchedEntries,
        totalMatchedFrames: recalled.totalMatchedFrames,
        entries: recalled.entries.map((e) => ({
          id: e.id,
          timestampMs: e.timestampMs,
          kind: e.kind,
          summary: e.summary,
          ...(e.seq !== undefined ? { seq: e.seq } : {}),
          ...(e.redacted !== undefined ? { redacted: e.redacted } : {}),
        })),
        frames: recalled.frames.map((f) => ({
          seq: f.seq,
          ts: f.ts,
          width: f.width,
          height: f.height,
        })),
      };
    }

    if (typeof input.query === "string" && input.query.trim().length > 0) {
      const q = input.query.trim();
      const directiveStr = /^(?:recall_history|search_history)\b/i.test(q)
        ? q
        : `recall_history ${q}`;
      const recalled = this.#loop.history.recall(directiveStr, {
        ...(input.maxFrames !== undefined
          ? { maxFrames: Math.min(6, input.maxFrames) }
          : {}),
        ...(input.maxChars !== undefined ? { maxChars: input.maxChars } : {}),
        ...(input.maxEntries !== undefined
          ? { maxEntries: input.maxEntries }
          : {}),
      });
      return {
        text: recalled.text,
        totalMatchedEntries: recalled.totalMatchedEntries,
        totalMatchedFrames: recalled.totalMatchedFrames,
        entries: recalled.entries.map((e) => ({
          id: e.id,
          timestampMs: e.timestampMs,
          kind: e.kind,
          summary: e.summary,
          ...(e.seq !== undefined ? { seq: e.seq } : {}),
          ...(e.redacted !== undefined ? { redacted: e.redacted } : {}),
        })),
        frames: recalled.frames.map((f) => ({
          seq: f.seq,
          ts: f.ts,
          width: f.width,
          height: f.height,
          ...(input.includeFrameBase64
            ? {
                jpegBase64: Buffer.from(
                  f.jpeg.buffer,
                  f.jpeg.byteOffset,
                  f.jpeg.byteLength,
                ).toString("base64"),
              }
            : {}),
        })),
      };
    }

    const res = this.#loop.history.vault.recallWindow({
      ...(input.start !== undefined ? { start: input.start } : {}),
      ...(input.end !== undefined ? { end: input.end } : {}),
      ...(input.lastSeconds !== undefined
        ? { lastSeconds: input.lastSeconds }
        : {}),
      ...(input.keyword !== undefined ? { keyword: input.keyword } : {}),
      maxImages: Math.min(6, input.maxFrames ?? 4),
      ...(input.maxEntries !== undefined
        ? { maxEntries: input.maxEntries }
        : {}),
      scanLimit: 500,
      nowMs: this.#clock(),
    });
    return {
      text: res.formatText(input.maxChars ?? 4000),
      totalMatchedEntries: res.totalMatchedEntries,
      totalMatchedFrames: res.totalMatchedFrames,
      entries: res.entries.map((e) => ({
        id: e.id,
        timestampMs: e.timestampMs,
        kind: e.kind,
        summary: e.summary,
        ...(e.seq !== undefined ? { seq: e.seq } : {}),
        ...(e.redacted !== undefined ? { redacted: e.redacted } : {}),
      })),
      frames: res.frames.map((f) => ({
        seq: f.seq,
        ts: f.timestampMs,
        width: f.width,
        height: f.height,
        ...(input.includeFrameBase64
          ? {
              jpegBase64: Buffer.from(
                f.bytes.buffer,
                f.bytes.byteOffset,
                f.bytes.byteLength,
              ).toString("base64"),
            }
          : {}),
      })),
    };
  }

  async #inspectRoiRegion(params: {
    readonly rect: readonly [number, number, number, number];
    readonly coordinateSpace: ResolvedCoordinateSpace;
    readonly frame?: LiveFrame;
    readonly signal: AbortSignal;
  }): Promise<
    | {
        readonly jpeg: Uint8Array;
        readonly width: number;
        readonly height: number;
        readonly source: "companion_inspect" | "frame_crop";
        readonly actualRect?: RoiRect;
      }
    | undefined
  > {
    if (this.#privacyHoldActive || this.#screenSuspended) {
      return undefined;
    }
    const refFrame = params.frame ?? this.#frameStore.latest();
    if (refFrame?.secureInput === true) {
      return undefined;
    }

    if (this.#companionConnected && this.#server.isClientConnected) {
      const latestMeta = this.#executor.latestFrameMeta;
      const displayRect =
        refFrame?.activeDisplayRect ?? latestMeta?.active_display_rect;
      if (displayRect && displayRect[2] > 0 && displayRect[3] > 0) {
        const [dx, dy, dw, dh] = displayRect;
        const [rx, ry, rw, rh] = params.rect;
        let gx: number;
        let gy: number;
        let gw: number;
        let gh: number;
        if (params.coordinateSpace === "norm1000") {
          gx = dx + (rx / 1000) * dw;
          gy = dy + (ry / 1000) * dh;
          gw = (rw / 1000) * dw;
          gh = (rh / 1000) * dh;
        } else {
          const fw = Math.max(1, refFrame?.width ?? latestMeta?.width ?? dw);
          const fh = Math.max(1, refFrame?.height ?? latestMeta?.height ?? dh);
          gx = dx + (rx / fw) * dw;
          gy = dy + (ry / fh) * dh;
          gw = (rw / fw) * dw;
          gh = (rh / fh) * dh;
        }
        const x0 = Math.max(dx, Math.min(dx + dw - 1, Math.round(gx)));
        const y0 = Math.max(dy, Math.min(dy + dh - 1, Math.round(gy)));
        const x1 = Math.max(x0 + 1, Math.min(dx + dw, Math.round(gx + gw)));
        const y1 = Math.max(y0 + 1, Math.min(dy + dh, Math.round(gy + gh)));
        const requestId = `roi-${randomUUID()}`;
        const minSeq = Math.max(
          latestMeta?.seq ?? 0,
          this.#composition.frameSeq,
          this.#frameRing.latestCompleteRoi()?.seq ?? 0,
          this.#frameRing.latestFrame?.seq ?? 0,
        );
        const waitPromise = this.#frameRing.waitForRoiFrame(
          (f) =>
            f.meta.request_id === requestId ||
            (f.meta.request_id === undefined &&
              f.seq > minSeq &&
              (f.meta.roi_rect !== undefined || f.meta.roi_native_1x === true)),
          1_200,
          params.signal,
        );
        this.#server.sendJson("computer.inspect.request", {
          request_id: requestId,
          rect: [x0, y0, x1 - x0, y1 - y0],
          tier: "inspect",
        });
        const roiFrame = await waitPromise;
        if (roiFrame && !roiFrame.meta.secure_input) {
          const {
            roi_rect: rect,
            active_display_rect: viewport,
            display_id: display,
          } = roiFrame.meta;
          // Ignore a delayed crop from a different surface or region. Older
          // companions without a measured rect keep the legacy projection.
          if (
            rect &&
            (rect[0] !== x0 ||
              rect[1] !== y0 ||
              rect[2] !== x1 - x0 ||
              rect[3] !== y1 - y0 ||
              (refFrame?.activeDisplayId !== undefined &&
                refFrame.activeDisplayId !== display) ||
              (viewport && !viewport.every((n, i) => n === displayRect[i])))
          ) {
            return undefined;
          }
          const dims = readJpegDimensions(roiFrame.roiJpeg);
          return {
            jpeg: roiFrame.roiJpeg,
            width: dims?.width ?? Math.max(1, roiFrame.meta.width),
            height: dims?.height ?? Math.max(1, roiFrame.meta.height),
            source: "companion_inspect",
            ...(rect && refFrame && roiFrame.meta.request_id === requestId
              ? {
                  actualRect: projectRoiRect(
                    rect,
                    displayRect,
                    params.coordinateSpace,
                    refFrame,
                  ),
                }
              : {}),
          };
        }
      }
    }

    const cropped = this.#frameStore.cropLatestHighResRegion(
      params.rect,
      params.coordinateSpace,
      refFrame,
    );
    if (!cropped) return undefined;
    return {
      jpeg: cropped.jpeg,
      width: cropped.width,
      height: cropped.height,
      source: "frame_crop",
      ...(refFrame
        ? {
            actualRect: localRoiRect(cropped, params.coordinateSpace, refFrame),
          }
        : {}),
    };
  }

  addProactiveWatch(watchRequest: string): void {
    this.#loop.addWatch(watchRequest);
    this.#proactiveWatchEnabled = true;
    this.#clearIdleHibernateTimer();
    if (this.#launcher.visible) {
      this.wakeCapture("proactive_watch_enabled");
    }
  }

  removeProactiveWatch(watchRequest: string): boolean {
    return this.#loop.removeWatch(watchRequest);
  }

  setProactiveWatchEnabled(enabled: boolean): void {
    this.#proactiveWatchEnabled = Boolean(enabled);
    if (this.#proactiveWatchEnabled) {
      this.#clearIdleHibernateTimer();
      if (this.#launcher.visible) {
        this.wakeCapture("proactive_watch_enabled");
      }
    } else {
      this.#armIdleHibernateIfEligible(
        this.#launcher.visible ? "idle_visible" : "idle_timeout",
      );
    }
  }

  history(limit = 100, taskId?: number): readonly HistoryTurn[] {
    return this.#memory?.history(limit, taskId) ?? [];
  }

  listTasks(): SessionTask[] {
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

  #syncLoopCustomInstructions(): void {
    const merged = [
      this.#settings.systemPrompt.trim(),
      this.#startupDigestBlock,
    ]
      .filter((s) => s.length > 0)
      .join("\n\n");
    this.#loop.setCustomInstructions(merged || undefined);
  }

  clearMemory(resetSettings = false): void {
    this.stopSession("user_stop", { emitGlobalBrake: false });
    this.#startupDigestBlock = "";
    this.#backgroundDigests.length = 0;
    this.#trackedHandoffIds.clear();
    this.#pendingEscalationPackets.clear();
    this.#activeHandoffs.clear();
    this.#loop.clearMemory();
    this.#syncLoopCustomInstructions();
    this.#sessionHistory = [];
    this.#memory?.clearMemory({ resetSettings });
    this.#syncLauncherHistory(true);
    this.#appNotes.clearAll();
  }

  resetAll(): void {
    this.clearMemory(true);
    this.#settings = this.#settingsDefaults;
    this.#syncLoopCustomInstructions();
    this.#explicitAdapter = undefined;
    this.#refreshLiveModelFromSettings();
    this.#voice.setSpeculativePrefetchEnabled(
      this.#settings.speculativeVoicePrefetch,
    );
    if (
      this.#voiceConfigResolver ||
      this.#voice.voiceMode !== this.#settings.voiceMode
    ) {
      void this.reconfigureVoice();
    }
    if (this.#companionConnected) this.#syncCompanionSettings(true);
    this.emit("settingsUpdated", this.#settings);
    this.#emitStatus();
  }

  getSessionHistory(): readonly SkydiveSessionHistoryEntry[] {
    const now = this.#clock();
    this.#sessionHistory = this.#sessionHistory.filter(
      (entry) => now <= entry.expiresAtMs,
    );
    return this.#sessionHistory.slice();
  }

  // ---------------------------------------------------------------------------
  // Task execution & dry-run diagnostic (§9, §13)
  // ---------------------------------------------------------------------------

  async runTurn(
    prompt: string,
    options: {
      readonly mode?: SkydiveMode;
      readonly fromEditor?: boolean;
      readonly fromSpeech?: boolean;
      readonly allowSpokenReply?: boolean;
      readonly taskId?: number;
      readonly targetBundleId?: string;
      readonly requiresVision?: boolean;
      readonly maxTurns?: number;
      readonly allowPreObservationDelegation?: boolean;
    } = {},
  ): Promise<LiveHostTurnResult> {
    if (this.#retiring) {
      return {
        turnId: randomUUID(),
        ok: false,
        cancelledReason: "shutdown",
        records: [],
        parseErrors: [],
      };
    }
    if (isProtectedBundleId(options.targetBundleId)) {
      return {
        turnId: randomUUID(),
        ok: false,
        cancelledReason: "protected_app",
        error: "protected_app",
        records: [],
        parseErrors: [],
      };
    }
    const trimmed = prompt.trim();
    if (!trimmed) {
      return {
        turnId: randomUUID(),
        ok: false,
        error: "empty_request",
        records: [],
        parseErrors: [],
      };
    }

    const source: LiveTaskSource = options.fromSpeech ? "voice" : "text";
    return await this.#runLiveTask(trimmed, source, options);
  }

  /**
   * Injects a live speech / system-audio cue note into `LiveLoop` without
   * triggering user killswitch matching, waking any active `wait` immediately.
   * When `options.preempt` is omitted or `true`, also preempts remaining
   * queued GUI actions in the current Fast turn; pass `{ preempt: false }` for
   * passive ambient/system audio cues so active clicks/keypresses complete.
   */
  pushLiveSpeech(
    text: string,
    options?: {
      readonly channel?: "user" | "ambient";
      readonly onConsumed?: () => void;
      readonly preempt?: boolean;
      readonly onsetMs?: number;
      readonly anchorCompanionSeq?: number;
    },
  ): boolean {
    const trimmed = text.trim();
    const cleaned = stripVoiceFillers(trimmed);
    if (
      !cleaned ||
      (options?.channel === "ambient" &&
        (isAmbientAudioCueFiller(cleaned) ||
          isBackgroundMusicHallucinationPartial(cleaned)))
    )
      return false;
    if (options?.preempt !== false) {
      this.#liveSpeechEpoch += 1;
    }
    this.#loop.pushLive({
      speech: trimmed,
      ...(options?.onConsumed ? { onSpeechConsumed: options.onConsumed } : {}),
      ...(options?.preempt !== undefined ? { preempt: options.preempt } : {}),
      ...(options?.onsetMs !== undefined ? { onsetMs: options.onsetMs } : {}),
      ...(options?.anchorCompanionSeq !== undefined
        ? { anchorCompanionSeq: options.anchorCompanionSeq }
        : {}),
    });
    return true;
  }

  #flushFastStepIdleWaiters(): void {
    if (this.#fastStepIdleWaiters.size === 0) return;
    const waiters = [...this.#fastStepIdleWaiters];
    this.#fastStepIdleWaiters.clear();
    for (const resolve of waiters) resolve();
  }

  async #waitForFastStepIdle(signal: AbortSignal): Promise<void> {
    // Allow LiveLoop's concurrent worker microtask to enter execute().
    await Promise.resolve();
    await Promise.resolve();
    while (this.#fastStepInFlightActions > 0 && !signal.aborted) {
      await new Promise<void>((resolve) => {
        const done = (): void => {
          this.#fastStepIdleWaiters.delete(done);
          signal.removeEventListener("abort", done);
          resolve();
        };
        this.#fastStepIdleWaiters.add(done);
        signal.addEventListener("abort", done, { once: true });
      });
    }
  }

  #beginFastStep(): void {
    this.#fastStepSpeechEpoch = this.#liveSpeechEpoch;
    this.#fastStepActionCount = 0;
    this.#fastStepMoveCount = 0;
    this.#fastStepCanvasCount = 0;
    this.#fastStepOverlayCount = 0;
    this.#fastStepPreempted = false;
    this.#fastStepActionPreempted = false;
    this.#fastStepStreamPreempted = false;
    this.#fastStepBaselineFrame = this.#frameStore.latest();
    this.#fastStepCoalesceBaseline =
      this.#customExecutor === undefined &&
      this.#settings.mode === "drive" &&
      !this.#usesOnDemandAx()
        ? this.#executor.captureCoalescedClickBaseline(
            this.#fastStepBaselineFrame,
          )
        : undefined;
    this.#fastStepCoalesceArmed = false;
    this.#fastStepCoalesceWindowId = undefined;
    this.#fastStepFormArmed = false;
    this.#fastStepFormTarget = undefined;
    this.#fastStepFormStage = "init";
    this.#fastStepKeyChunkArmed = false;
    this.#fastStepNonAxDragArmed = false;
    this.#fastStepNonAxDragStarts = [];
    this.#fastStepVisualSequence = undefined;
    this.#fastStepBaselineContext = undefined;
    this.#fastStepPrevFrameSeq = this.#fastStepBaselineFrame?.seq ?? -1;
    this.#fastStepPrevFrameTs =
      this.#fastStepBaselineFrame?.captureMonotonicMs ??
      this.#fastStepBaselineFrame?.ts ??
      -1;
    const meta = this.#executor.latestFrameMeta;
    if (meta) {
      this.#fastStepBaselineContext = {
        ...(meta.frontmost_bundle_id !== undefined
          ? { frontmostBundleId: meta.frontmost_bundle_id }
          : {}),
        ...(meta.capture_pid !== undefined
          ? { capturePid: meta.capture_pid }
          : {}),
        ...(meta.display_id !== undefined
          ? { displayId: meta.display_id }
          : {}),
      };
    }
    this.#fastStepLastActionOk = true;
    this.#fastStepPrevClickAx = undefined;
    this.#fastStepPrevClickMetaSeq = -1;
  }

  #isContextSafeForChunk(frame: LiveFrame | undefined): boolean {
    if (
      this.#settings.mode !== "drive" ||
      this.#privacyHoldActive ||
      this.#screenSuspended ||
      this.#composition.secureInput ||
      frame?.secureInput === true
    ) {
      return false;
    }
    const meta = this.#executor.latestFrameMeta;
    if (
      meta?.secure_input === true ||
      isProtectedBundleId(meta?.frontmost_bundle_id) ||
      isProtectedBundleId(meta?.capture_bundle_id) ||
      isProtectedBundleId(this.#executor.latestAxElements?.target_bundle_id)
    ) {
      return false;
    }
    return true;
  }

  #hasChunkContextChanged(): boolean {
    const base = this.#fastStepBaselineContext;
    const meta = this.#executor.latestFrameMeta;
    if (base && meta) {
      if (
        base.frontmostBundleId !== undefined &&
        meta.frontmost_bundle_id !== undefined &&
        meta.frontmost_bundle_id !== base.frontmostBundleId
      ) {
        return true;
      }
      if (
        base.capturePid !== undefined &&
        meta.capture_pid !== undefined &&
        meta.capture_pid !== base.capturePid
      ) {
        return true;
      }
      if (
        base.displayId !== undefined &&
        meta.display_id !== undefined &&
        meta.display_id !== base.displayId
      ) {
        return true;
      }
    }
    return false;
  }

  #isCleanControlKeyChunkContext(
    frame: LiveFrame | undefined,
    hasHeldInput: boolean,
  ): boolean {
    if (!this.#isContextSafeForChunk(frame) || hasHeldInput) {
      return false;
    }
    // Missing evidence cannot prove the keyboard target is clear.
    if (this.#usesOnDemandAx()) return false;
    const ax = this.#executor.latestAxElements;
    if (hasDialogAxElement(ax) || hasFocusedEditableAxElement(ax)) {
      return false;
    }
    return true;
  }

  #isCleanNonAxDragChunkContext(frame: LiveFrame | undefined): boolean {
    if (
      this.#customExecutor !== undefined ||
      frame === undefined ||
      !this.#isContextSafeForChunk(frame)
    ) {
      return false;
    }
    return (
      !this.#usesOnDemandAx() &&
      (this.#executor.latestAxElements?.elements.length ?? 0) === 0
    );
  }

  #isCleanVisualStaticSequenceContext(frame: LiveFrame | undefined): boolean {
    return (
      frame !== undefined &&
      this.#usesOnDemandAx() &&
      this.#fastStepCoalesceBaseline === undefined &&
      this.#isContextSafeForChunk(frame)
    );
  }

  #withAdjustedClickPoint(
    cmd: LiveCommand,
    pixelPoint: readonly [number, number],
    frame: Pick<LiveFrame, "width" | "height">,
  ): LiveCommand {
    const space = this.#resolveEffectiveCoordinateSpace();
    const x =
      space === "norm1000" && frame.width > 0
        ? Math.round((pixelPoint[0] / frame.width) * 1000)
        : Math.round(pixelPoint[0]);
    const y =
      space === "norm1000" && frame.height > 0
        ? Math.round((pixelPoint[1] / frame.height) * 1000)
        : Math.round(pixelPoint[1]);
    if (cmd.args.x === x && cmd.args.y === y) return cmd;
    return {
      ...cmd,
      args: { ...cmd.args, x, y },
    };
  }

  async *#guardedStreamFast(
    baseModel: LiveModel,
    messages: ChatMessage[],
    signal: AbortSignal,
    options?: LiveModelCallOptions,
    onBaseHandle?: (handle: LiveModelStreamHandle) => void,
    onFirstChunk?: () => void,
  ): AsyncIterable<string> {
    this.#beginFastStep();
    const stepAbort = new AbortController();
    this.#fastStepStreamAbort = stepAbort;
    const onOuterAbort = (): void => {
      stepAbort.abort();
    };
    if (signal.aborted) {
      stepAbort.abort();
    } else {
      signal.addEventListener("abort", onOuterAbort, { once: true });
    }

    const maxActions = Math.max(1, this.#params.fastTurnMaxActions);
    const maxCoalescedClicks = Math.max(
      maxActions,
      this.#params.fastMaxCoalescedClicks,
    );
    const maxFormSteps = Math.max(maxActions, 4);
    const maxKeyChunkActions = Math.max(
      maxActions,
      CONTROL_KEY_CHUNK_MAX_ACTIONS,
    );
    const maxNonAxDrags = Math.max(maxActions, NON_AX_BURST_MAX_DRAGS);
    const maxWaitActions = Math.max(maxActions, 2);
    const maxMoveActions = Math.max(maxActions, 2);
    const maxCanvasActions = Math.max(maxActions, 24);
    const maxOverlayActions = Math.max(maxActions, 48);
    let streamedGui = 0;
    let streamedCoalescedClicks = 0;
    let streamCoalesceEligible = this.#fastStepCoalesceBaseline !== undefined;
    let streamCoalesceWindowAnchor:
      | { readonly anchored: boolean; readonly id?: number }
      | undefined;
    let streamedFormSteps = 0;
    let streamFormEligible = this.#fastStepCoalesceBaseline !== undefined;
    let streamFormStage: CoalescedFormStage = "init";
    const streamExec = (this.#customExecutor ?? this.#executor) as {
      readonly hasActiveHeldInput?: boolean;
      readonly hasHeldInput?: boolean;
    };
    const streamExecutorHeld =
      (streamExec.hasActiveHeldInput ?? streamExec.hasHeldInput) === true;
    let streamedKeyChunk = 0;
    let streamKeyChunkEligible = this.#isCleanControlKeyChunkContext(
      this.#fastStepBaselineFrame,
      streamExecutorHeld,
    );
    let streamedNonAxDrags = 0;
    let streamNonAxDragEligible = this.#isCleanNonAxDragChunkContext(
      this.#fastStepBaselineFrame,
    );
    const streamNonAxDragStarts: Array<readonly [number, number]> = [];
    const maxVisualSeqClicks = Math.max(maxActions, MAX_STATIC_SEQUENCE_STEPS);
    let streamedVisualSeqClicks = 0;
    let streamVisualSeqEligible = this.#isCleanVisualStaticSequenceContext(
      this.#fastStepBaselineFrame,
    );
    let streamedWait = 0;
    let streamedMove = 0;
    let streamedCanvas = 0;
    let streamedOverlay = 0;
    let streamedGuiOrOverlay = 0;
    let buffer = "";

    const handleLine = async (
      rawLine: string,
    ): Promise<{ emit?: string; stop?: boolean }> => {
      if (this.#fastStepPreempted) {
        stepAbort.abort();
        return { stop: true };
      }
      const outcome = parseLiveLine(rawLine);
      if (outcome.type === "command") {
        const cmd = outcome.command;
        if (
          cmd.kind === "gui" ||
          cmd.kind === "overlay" ||
          cmd.verb === "wait"
        ) {
          if (
            !(cmd.verb === "wait" && streamedGuiOrOverlay === 0) &&
            this.#liveSpeechEpoch !== this.#fastStepSpeechEpoch
          ) {
            this.#fastStepPreempted = true;
            this.#fastStepActionPreempted = true;
            stepAbort.abort();
            return { stop: true };
          }
          const isOverlay = cmd.kind === "overlay";
          const isWait = cmd.verb === "wait";
          const isMove = cmd.kind === "gui" && cmd.verb === "move";
          const isCanvas =
            cmd.kind === "gui" &&
            (cmd.verb === "stroke" ||
              cmd.verb === "circle" ||
              cmd.verb === "ellipse");
          const effectiveWaitCap =
            streamedGui === 0 && streamedCanvas === 0
              ? maxOverlayActions
              : maxWaitActions;
          let allowAsCoalescedClick = false;
          let allowAsFormStep = false;
          let allowAsKeyChunk = false;
          let allowAsNonAxDrag = false;
          let allowAsVisualSeq = false;
          let candidateNonAxDragStart: readonly [number, number] | undefined;
          if (
            !isOverlay &&
            !isWait &&
            !isMove &&
            !isCanvas &&
            streamedCanvas === 0 &&
            streamedFormSteps === 0 &&
            streamCoalesceEligible &&
            this.#fastStepCoalesceBaseline !== undefined
          ) {
            const hitTarget = this.#executor.resolveCoalescedButtonInBaseline(
              this.#fastStepCoalesceBaseline,
              cmd,
              this.#fastStepBaselineFrame,
              streamCoalesceWindowAnchor,
            );
            if (hitTarget) {
              allowAsCoalescedClick = true;
              streamFormEligible = false;
              if (!streamCoalesceWindowAnchor) {
                streamCoalesceWindowAnchor = {
                  anchored: true,
                  id: hitTarget.windowId,
                };
              }
            } else {
              streamCoalesceEligible = false;
            }
          } else if (!isOverlay && !isWait && !isMove) {
            streamCoalesceEligible = false;
          }
          if (
            !allowAsCoalescedClick &&
            !isOverlay &&
            !isWait &&
            !isMove &&
            !isCanvas &&
            streamedCanvas === 0 &&
            streamedCoalescedClicks === 0 &&
            streamFormEligible &&
            this.#fastStepCoalesceBaseline !== undefined
          ) {
            if (streamFormStage === "init") {
              const formTarget =
                this.#executor.resolveCoalescedFormTargetInBaseline(
                  this.#fastStepCoalesceBaseline,
                  cmd,
                  this.#fastStepBaselineFrame,
                );
              if (formTarget) {
                allowAsFormStep = true;
                streamFormStage = "clicked";
              } else {
                streamFormEligible = false;
              }
            } else {
              const nextStage = classifyFormSequenceStep(cmd, streamFormStage);
              if (nextStage) {
                allowAsFormStep = true;
                streamFormStage = nextStage;
              } else {
                streamFormEligible = false;
              }
            }
          } else if (!isOverlay && !isWait && !isMove) {
            streamFormEligible = false;
          }
          if (
            !allowAsCoalescedClick &&
            !allowAsFormStep &&
            !isOverlay &&
            !isWait &&
            !isMove &&
            !isCanvas &&
            streamedCanvas === 0 &&
            streamedCoalescedClicks === 0 &&
            streamedFormSteps === 0 &&
            streamedNonAxDrags === 0 &&
            streamKeyChunkEligible &&
            isSafeControlKeyChunkCommand(cmd)
          ) {
            allowAsKeyChunk = true;
            streamNonAxDragEligible = false;
          } else if (!isOverlay && !isWait && !isMove) {
            streamKeyChunkEligible = false;
          }
          if (
            !allowAsCoalescedClick &&
            !allowAsFormStep &&
            !allowAsKeyChunk &&
            !isOverlay &&
            !isWait &&
            !isMove &&
            !isCanvas &&
            streamedCanvas === 0 &&
            streamedKeyChunk === 0 &&
            streamNonAxDragEligible
          ) {
            const startPt = getNonZeroDragStartPoint(
              cmd,
              this.#fastStepBaselineFrame,
              this.#resolveEffectiveCoordinateSpace(),
            );
            if (
              startPt &&
              isDistinctFromPoints(startPt, streamNonAxDragStarts)
            ) {
              allowAsNonAxDrag = true;
              candidateNonAxDragStart = startPt;
            } else {
              streamNonAxDragEligible = false;
            }
          } else if (!isOverlay && !isWait && !isMove) {
            streamNonAxDragEligible = false;
          }
          if (
            !allowAsCoalescedClick &&
            !allowAsFormStep &&
            !allowAsKeyChunk &&
            !allowAsNonAxDrag &&
            !isOverlay &&
            !isWait &&
            !isMove &&
            !isCanvas &&
            streamedCanvas === 0 &&
            streamVisualSeqEligible &&
            extractStaticSequenceClickPoint(
              cmd,
              this.#fastStepBaselineFrame,
              this.#resolveEffectiveCoordinateSpace(),
            ) !== undefined
          ) {
            allowAsVisualSeq = true;
          } else if (!isOverlay && !isWait && !isMove) {
            streamVisualSeqEligible = false;
          }
          const effectiveGuiCap =
            allowAsCoalescedClick && streamedGui === streamedCoalescedClicks
              ? maxCoalescedClicks
              : allowAsFormStep && streamedGui === streamedFormSteps
                ? maxFormSteps
                : allowAsKeyChunk && streamedGui === streamedKeyChunk
                  ? maxKeyChunkActions
                  : allowAsNonAxDrag && streamedGui === streamedNonAxDrags
                    ? maxNonAxDrags
                    : allowAsVisualSeq &&
                        streamedGui === streamedVisualSeqClicks
                      ? maxVisualSeqClicks
                      : maxActions;
          const limitReached = isOverlay
            ? streamedOverlay >= maxOverlayActions
            : isWait
              ? streamedWait >= effectiveWaitCap
              : isMove
                ? streamedMove >= maxMoveActions
                : isCanvas
                  ? streamedGui > 0 || streamedCanvas >= maxCanvasActions
                  : streamedCanvas > 0 || streamedGui >= effectiveGuiCap;
          if (limitReached) {
            this.#fastStepStreamPreempted = true;
            stepAbort.abort();
            this.#logger.warn("skydive.live.fast_burst_capped", {
              maxActions: isOverlay
                ? maxOverlayActions
                : isWait
                  ? effectiveWaitCap
                  : isCanvas
                    ? maxCanvasActions
                    : effectiveGuiCap,
              skipped: cmd.raw,
            });
            return { stop: true };
          }
          if (isOverlay) {
            streamedOverlay += 1;
          } else if (isWait) {
            streamedWait += 1;
          } else if (isMove) {
            streamedMove += 1;
          } else if (isCanvas) {
            streamedCanvas += 1;
          } else {
            streamedGui += 1;
            if (allowAsCoalescedClick) {
              streamedCoalescedClicks += 1;
            }
            if (allowAsFormStep) {
              streamedFormSteps += 1;
            }
            if (allowAsKeyChunk) {
              streamedKeyChunk += 1;
            }
            if (allowAsNonAxDrag && candidateNonAxDragStart) {
              streamedNonAxDrags += 1;
              streamNonAxDragStarts.push(candidateNonAxDragStart);
            }
            if (allowAsVisualSeq) {
              streamedVisualSeqClicks += 1;
            }
          }
          if (cmd.kind === "gui" || cmd.kind === "overlay") {
            streamedGuiOrOverlay += 1;
          }
          return { emit: `${rawLine}\n` };
        }
        if (cmd.verb === "done" && streamedGuiOrOverlay > 0) {
          await this.#waitForFastStepIdle(signal);
          if (
            this.#fastStepActionPreempted ||
            (streamedGui === 0 &&
              streamedCanvas === 0 &&
              this.#liveSpeechEpoch !== this.#fastStepSpeechEpoch)
          ) {
            this.#fastStepPreempted = true;
            stepAbort.abort();
            return { stop: true };
          }
        }
      }
      return { emit: `${rawLine}\n` };
    };

    let baseStreamHandle: LiveModelStreamHandle | undefined;
    try {
      const baseIterable = (
        baseModel as LiveModel & {
          streamFast(
            m: ChatMessage[],
            s: AbortSignal,
            opts?: LiveModelCallOptions,
          ): AsyncIterable<string> | LiveModelStreamHandle;
        }
      ).streamFast(messages, stepAbort.signal, {
        ...(options?.pointGrounding
          ? { pointGrounding: options.pointGrounding }
          : {}),
        priority: options?.priority ?? "foreground",
        sessionId: options?.sessionId ?? this.#sessionId,
        ...(options?.maxTokens !== undefined
          ? { maxTokens: options.maxTokens }
          : {}),
        ...(options?.temperature !== undefined
          ? { temperature: options.temperature }
          : {}),
        ...(options?.onMetrics ? { onMetrics: options.onMetrics } : {}),
        ...(options?.onContextOverflow
          ? { onContextOverflow: options.onContextOverflow }
          : {}),
      });
      if (
        typeof baseIterable === "object" &&
        "metrics" in baseIterable &&
        "done" in baseIterable
      ) {
        baseStreamHandle = baseIterable;
        onBaseHandle?.(baseIterable);
      }
      for await (const delta of baseIterable) {
        if (delta.trim().length > 0) {
          onFirstChunk?.();
        }
        if (this.#fastStepPreempted) {
          stepAbort.abort();
          return;
        }
        buffer += delta;
        let nl = buffer.indexOf("\n");
        while (nl !== -1) {
          const line = buffer.slice(0, nl);
          buffer = buffer.slice(nl + 1);
          const res = await handleLine(line);
          if (res.emit !== undefined) {
            yield res.emit;
          }
          if (res.stop) return;
          nl = buffer.indexOf("\n");
        }
      }
      if (buffer.trim().length > 0) {
        const effectiveFinishReason = baseStreamHandle
          ? baseStreamHandle.metrics.finishReason
          : baseModel.lastFinishReason;
        if (effectiveFinishReason === "length") {
          this.#fastStepStreamPreempted = true;
          this.#logger.warn("skydive.live.truncated_tail_dropped", {
            finishReason: effectiveFinishReason,
            dropped: buffer.trim(),
          });
        } else {
          const res = await handleLine(buffer);
          if (res.emit !== undefined) {
            yield res.emit;
          }
        }
      }
    } catch (err) {
      if (
        stepAbort.signal.aborted &&
        !signal.aborted &&
        (this.#fastStepPreempted || this.#fastStepStreamPreempted)
      ) {
        return;
      }
      throw err;
    } finally {
      signal.removeEventListener("abort", onOuterAbort);
      if (this.#fastStepStreamAbort === stepAbort) {
        this.#fastStepStreamAbort = undefined;
      }
    }
  }

  #wrapModelForFastStepGuard(baseModel: LiveModel): LiveModel {
    const isStepPreempted = (): boolean =>
      this.#fastStepPreempted ||
      this.#fastStepActionPreempted ||
      this.#fastStepStreamPreempted;
    const ext = baseModel as LiveModel & {
      streamFast(
        m: ChatMessage[],
        s: AbortSignal,
        opts?: LiveModelCallOptions,
      ): AsyncIterable<string> | LiveModelStreamHandle;
      completeSlow(
        m: ChatMessage[],
        s: AbortSignal,
        opts?: LiveModelCallOptions,
      ): Promise<LiveSlowCompletion>;
      prefill(
        m: ChatMessage[],
        s: AbortSignal,
        opts?: LiveModelCallOptions,
      ): Promise<void>;
      probeLoadsIdle?(signal?: AbortSignal): Promise<boolean | undefined>;
      offerVisionFrame?(frame: VisionCandidate): void;
      prepareActionVision?(
        sessionId: string,
        options?: { readonly promoteOrdinary?: boolean },
      ): void;
      clearVisionFrames?(): void;
      preencodeFrame?(jpegBytes: Uint8Array, opts?: unknown): Promise<unknown>;
    };
    return {
      get lastTtftMs(): number | undefined {
        return baseModel.lastTtftMs;
      },
      get lastUsage(): Usage | undefined {
        return baseModel.lastUsage;
      },
      get lastFinishReason(): string | undefined {
        return baseModel.lastFinishReason;
      },
      get lastStepPreempted(): boolean {
        return isStepPreempted();
      },
      streamFast: (
        messages: ChatMessage[],
        signal: AbortSignal,
        options?: LiveModelCallOptions,
      ): LiveModelStreamHandle => {
        const callStartedAt = this.#clock();
        const priority = options?.priority ?? "foreground";
        const sessionId = options?.sessionId ?? this.#sessionId;
        let latestMetrics: LiveModelCallMetrics = {
          elapsedMs: 0,
          priority,
          sessionId,
        };
        let firstChunkTtftMs: number | undefined;
        let capturedHandle: LiveModelStreamHandle | undefined;
        let metricsCallbackFired = false;
        let resolveDone!: (m: LiveModelCallMetrics) => void;
        const done = new Promise<LiveModelCallMetrics>((resolve) => {
          resolveDone = resolve;
        });
        const effOpts: LiveModelCallOptions = {
          priority,
          sessionId,
          ...(options?.pointGrounding
            ? { pointGrounding: options.pointGrounding }
            : {}),
          ...(options?.maxTokens !== undefined
            ? { maxTokens: options.maxTokens }
            : {}),
          ...(options?.temperature !== undefined
            ? { temperature: options.temperature }
            : {}),
          ...(options?.auxiliary !== undefined
            ? { auxiliary: options.auxiliary }
            : {}),
          ...(options?.onContextOverflow
            ? { onContextOverflow: options.onContextOverflow }
            : {}),
          onMetrics: (m) => {
            metricsCallbackFired = true;
            latestMetrics = m;
            options?.onMetrics?.(m);
          },
        };
        if (options?.auxiliary === true) {
          return ext.streamFast(
            messages,
            signal,
            effOpts,
          ) as LiveModelStreamHandle;
        }
        const iter = this.#guardedStreamFast(
          baseModel,
          messages,
          signal,
          effOpts,
          (handle) => {
            capturedHandle = handle;
          },
          () => {
            if (firstChunkTtftMs === undefined) {
              firstChunkTtftMs =
                capturedHandle?.metrics.ttftMs ??
                Math.max(0, Math.round(this.#clock() - callStartedAt));
              if (latestMetrics.ttftMs === undefined) {
                latestMetrics = {
                  ...latestMetrics,
                  ttftMs: firstChunkTtftMs,
                };
              }
            }
          },
        );
        const clock = this.#clock;
        const wrapped = (async function* (): AsyncIterable<string> {
          try {
            yield* iter;
          } finally {
            if (capturedHandle) {
              let settledHandleMetrics: LiveModelCallMetrics | undefined;
              let timer: ReturnType<typeof setTimeout> | undefined;
              await Promise.race([
                capturedHandle.done
                  .then((m) => {
                    settledHandleMetrics = m;
                  })
                  .catch(() => undefined),
                new Promise<void>((resolve) => {
                  timer = setTimeout(resolve, 15);
                  timer.unref?.();
                }),
              ]);
              if (timer !== undefined) clearTimeout(timer);
              const handleMetrics =
                settledHandleMetrics ?? capturedHandle.metrics;
              if (!metricsCallbackFired || latestMetrics.ttftMs === undefined) {
                const resolvedTtft =
                  handleMetrics.ttftMs ??
                  latestMetrics.ttftMs ??
                  firstChunkTtftMs;
                latestMetrics = {
                  ...handleMetrics,
                  ...(resolvedTtft !== undefined
                    ? { ttftMs: resolvedTtft }
                    : {}),
                };
              }
            } else if (
              latestMetrics.ttftMs === undefined &&
              firstChunkTtftMs !== undefined
            ) {
              latestMetrics = {
                ...latestMetrics,
                ttftMs: firstChunkTtftMs,
                elapsedMs: Math.max(
                  latestMetrics.elapsedMs,
                  Math.round(clock() - callStartedAt),
                ),
              };
            }
            resolveDone(latestMetrics);
          }
        })();
        return {
          get metrics(): LiveModelCallMetrics {
            return latestMetrics;
          },
          done,
          [Symbol.asyncIterator](): AsyncIterator<string> {
            return wrapped[Symbol.asyncIterator]();
          },
        };
      },
      completeSlow: (
        messages: ChatMessage[],
        signal: AbortSignal,
        options?: LiveModelCallOptions,
      ) =>
        ext.completeSlow(messages, signal, {
          priority: options?.priority ?? "foreground",
          sessionId: options?.sessionId ?? this.#sessionId,
          ...(options?.settleGeneration
            ? { settleGeneration: options.settleGeneration }
            : {}),
          ...(options?.onMetrics ? { onMetrics: options.onMetrics } : {}),
          ...(options?.onContextOverflow
            ? { onContextOverflow: options.onContextOverflow }
            : {}),
        }),
      prefill: (
        messages: ChatMessage[],
        signal: AbortSignal,
        options?: LiveModelCallOptions,
      ) =>
        ext.prefill(messages, signal, {
          priority: options?.priority ?? "background",
          sessionId: options?.sessionId ?? this.#sessionId,
          ...(options?.skipSlowPrefill !== undefined
            ? { skipSlowPrefill: options.skipSlowPrefill }
            : {}),
          ...(options?.onMetrics ? { onMetrics: options.onMetrics } : {}),
        }),
      detectMaxModelLen: () => baseModel.detectMaxModelLen(),
      ...(typeof ext.probeLoadsIdle === "function"
        ? {
            probeLoadsIdle: (signal?: AbortSignal) =>
              ext.probeLoadsIdle!(signal),
          }
        : {}),
      ...(baseModel.joinVisionFrame
        ? { joinVisionFrame: baseModel.joinVisionFrame.bind(baseModel) }
        : {}),
      ...(baseModel.isVisionFramePreencoded
        ? {
            isVisionFramePreencoded:
              baseModel.isVisionFramePreencoded.bind(baseModel),
          }
        : {}),
      ...(typeof ext.offerVisionFrame === "function"
        ? {
            offerVisionFrame: (frame: VisionCandidate) =>
              ext.offerVisionFrame!(frame),
            prepareActionVision: (
              sessionId: string,
              options?: { readonly promoteOrdinary?: boolean },
            ) => ext.prepareActionVision?.(sessionId, options),
            clearVisionFrames: () => ext.clearVisionFrames?.(),
          }
        : {}),
      ...(typeof ext.preencodeFrame === "function"
        ? {
            preencodeFrame: (jpegBytes: Uint8Array, opts?: unknown) =>
              ext.preencodeFrame!(jpegBytes, opts),
          }
        : {}),
    };
  }

  #shouldQueueForSpeechGate(
    cmd: LiveCommand,
    frame: LiveFrame | undefined,
  ): boolean {
    if (cmd.kind !== "gui") {
      // HUD overlay, say, recall, shell, and control commands never inject OS input.
      return false;
    }
    switch (cmd.verb) {
      case "type":
      case "press":
      case "hotkey":
      case "key_down":
      case "hold_key":
      case "hold_until":
      case "trigger_once":
      case "drag":
      case "mouse_down":
      case "stroke":
      case "circle":
      case "ellipse":
        return true;
      case "click":
      case "double_click":
      case "right_click": {
        if (this.#voiceIntent || this.#followUp) return true;
        const verdict = this.#executor.assessCommandSafetySync(cmd, frame);
        return (
          verdict === undefined ||
          verdict.outcome !== "allow" ||
          verdict.risk > 0.25
        );
      }
      default:
        // `move`, `scroll`, `open_app`, `open_url`, `switch_display`, `key_up`, `mouse_up`
        return false;
    }
  }

  async #waitForSpeechGate(
    signal: AbortSignal,
  ): Promise<"allow" | "discard" | "aborted"> {
    if (!this.#speechHeld) return "allow";
    if (signal.aborted) return "aborted";
    const waitStartedAt = this.#clock();
    this.#metrics.recordSpeechGateQueued();
    const resolution = await new Promise<"allow" | "discard" | "aborted">(
      (resolve) => {
        const onGate = (outcome: "allow" | "discard"): void => {
          this.#speechGateWaiters.delete(onGate);
          signal.removeEventListener("abort", onAbort);
          resolve(outcome);
        };
        const onAbort = (): void => {
          this.#speechGateWaiters.delete(onGate);
          resolve("aborted");
        };
        this.#speechGateWaiters.add(onGate);
        signal.addEventListener("abort", onAbort, { once: true });
      },
    );
    const stallMs = Math.max(0, this.#clock() - waitStartedAt);
    this.#metrics.recordSpeechGateStallDuration(stallMs);
    return resolution;
  }

  #resetPartialStopTracker(): void {
    this.#consecutivePartialStopKey = undefined;
    this.#consecutivePartialStopCount = 0;
    this.#voice?.resetPartialStopState();
  }

  #cancelEarlyApp(): void {
    this.#partialApp?.controller.abort();
    this.#partialApp = undefined;
  }

  #earlyAppAllowed(text: string): boolean {
    return (
      this.#enabled &&
      !this.#triggerRouter.isEscPaused &&
      !this.#voiceStart &&
      this.#settings.speculativeVoicePrefetch &&
      this.#settings.mode === "drive" &&
      !this.#intentRequest &&
      !this.#intentSuppressed() &&
      !this.#retiring &&
      !this.#directActionAbort &&
      !this.#executor.hasPendingConfirmation &&
      !this.#executor.hasHeldInput &&
      this.#loop.state === "idle" &&
      this.#resolveEffectivePermissions().known &&
      !this.#hasKnownPermissionBlockForMode("drive") &&
      !(
        this.#progressEcho &&
        isRecentAgentSayEcho({
          transcript: text,
          nowMs: this.#clock(),
          ...this.#progressEcho,
        })
      ) &&
      !isRecentAgentSayEcho({
        transcript: text,
        nowMs: this.#clock(),
        lastSayText: this.#lastAgentSayText,
        lastSayAtMs: this.#lastAgentSayAtMs,
      })
    );
  }

  #considerEarlyApp(text: string): void {
    const classify = this.#voiceIntent;
    const progress = this.#progress;
    const command = this.#triggerRouter.earlyApp(text);
    if (!command || !classify || !progress || !this.#earlyAppAllowed(text)) {
      this.#cancelEarlyApp();
      return;
    }
    if (this.#partialApp?.command.raw === command.raw) {
      this.#partialApp.text = text;
      return;
    }
    this.#cancelEarlyApp();
    const request = { command, controller: new AbortController(), text };
    this.#partialApp = request;
    // Let the target stabilize. An amendment, stop, final, context change
    // or new utterance invalidates both this timer and any pending score.
    const timer = setTimeout(() => {
      const candidateText = request.text;
      const signal = AbortSignal.any([
        request.controller.signal,
        AbortSignal.timeout(INTENT_TIMEOUT_MS),
      ]);
      const input = progress.input(
        candidateText,
        this.#clock(),
        [],
        this.#lastAgentSayText ?? "",
        false,
      );
      void classify(input, signal)
        .then(async (score) => {
          if (
            signal.aborted ||
            this.#partialApp !== request ||
            classify !== this.#voiceIntent ||
            score.choice !== "NEW" ||
            score.calibrated !== true ||
            (score.transition && score.transition !== "NOW") ||
            score.confidence < 0.85 ||
            score.margin < 0.5 ||
            !this.#earlyAppAllowed(candidateText)
          )
            return;
          await this.#triggerRouter.openEarlyApp(
            candidateText,
            command,
            request.controller.signal,
          );
        })
        .catch(() => {
          /* The final still takes the normal classification path. */
        })
        .finally(() => {
          if (this.#partialApp === request) {
            this.#partialApp = undefined;
          }
        });
    }, 160);
    request.controller.signal.addEventListener(
      "abort",
      () => clearTimeout(timer),
      { once: true },
    );
  }

  #handleIncomingPartialTranscript(rawText: string): boolean {
    const trimmed = rawText.trim();
    if (!trimmed) return false;
    if (isSpokenStop(trimmed, true)) this.#cancelEarlyApp();
    const activeBusy =
      this.isRunning ||
      this.#loop.hasActiveTask ||
      this.#directActionAbort !== undefined;
    if (activeBusy && isSpokenStop(trimmed, true)) {
      const key = trimmed
        .normalize("NFKC")
        .toLowerCase()
        .replace(/[\s\p{P}\p{S}]+/gu, "");
      if (key.length > 0) {
        if (this.#consecutivePartialStopKey === key) {
          this.#consecutivePartialStopCount += 1;
        } else {
          this.#consecutivePartialStopKey = key;
          this.#consecutivePartialStopCount = 1;
        }
        if (this.#consecutivePartialStopCount >= 2) {
          const now = this.#clock();
          if (this.#speechHoldStartedAtMs !== undefined) {
            this.#metrics.recordPartialStopLatency(
              Math.max(0, now - this.#speechHoldStartedAtMs),
            );
          } else {
            this.#metrics.recordPartialStopLatency(0);
          }
          this.#metrics.recordVoiceTriage("stop");
          this.#logger.info("skydive.voice.partial_stop_triggered", {
            text: trimmed,
            key,
          });
          // Track U4: Only spoken stop retains native `computer.hold(true)` cancel.
          this.#speechHoldEpoch += 1;
          this.#sendComputerHold(true, this.#pendingSpeechSeq);
          this.#resetPartialStopTracker();
          this.stopSession("user_stop", { globalBrakeReason: "voice_stop" });
          return true;
        }
      }
      // Never trigger speculative VLM prefetch on a stop candidate partial.
      return true;
    }

    this.#consecutivePartialStopKey = undefined;
    this.#consecutivePartialStopCount = 0;

    if (isSpokenStop(trimmed, false)) {
      return true;
    }
    if (this.#voiceIntent) {
      this.#considerEarlyApp(trimmed);
      return false;
    }
    // While an active task is running, keep the onset speech hold engaged
    // until final triage either drops filler or supersedes the active run,
    // without injecting untriaged partial fragments into `#liveNotes`.
    if (this.#loop.hasActiveTask) {
      return false;
    }
    if (
      this.#settings.speculativeVoicePrefetch &&
      !this.#hasKnownPermissionBlockForMode(this.#settings.mode)
    ) {
      void this.#triggerRouter.onPartialTranscript(trimmed);
    }
    return false;
  }

  #retireDemandAx(): void {
    if (!this.#negotiatedCapabilities.negotiated.includes("ax_on_demand_v1"))
      return;
    this.#executor.invalidateAx();
    this.#frameRing.invalidateAx();
  }

  #usesOnDemandAx(): boolean {
    return (
      this.#settings.mode === "drive" &&
      this.#negotiatedCapabilities.negotiated.includes("ax_on_demand_v1")
    );
  }

  #canActOnControl(): boolean {
    return (
      this.#loop.activeGoalAmendments.length === 0 && this.#hasControlAccess()
    );
  }

  #hasControlAccess(): boolean {
    if (
      this.#speechHeld ||
      this.#nativeComputerHeld ||
      this.#loop.isSoftPaused ||
      this.#privacyHoldActive ||
      this.#screenSuspended ||
      this.#pendingSpeechSeq !== undefined ||
      this.#settings.mode !== "drive"
    )
      return false;
    const { known, status } = this.#resolveEffectivePermissions();
    return (
      known &&
      !status.relaunch_required &&
      status.screen_recording === "granted" &&
      status.accessibility === "granted"
    );
  }

  #wrapExecutorForFastStepGuard(baseExecutor: LiveExecutor): LiveExecutor & {
    readonly hasActiveHeldInput: boolean;
    readonly hasHeldInput: boolean;
    readonly isMouseHeld: boolean;
    hasHighConfidenceAxHit(
      cmd: LiveCommand,
      frame: LiveFrame | undefined,
      targetGoal?: string,
    ): boolean;
  } {
    const ext = baseExecutor as LiveExecutor & {
      readonly hasActiveHeldInput?: boolean;
      readonly hasHeldInput?: boolean;
      readonly isMouseHeld?: boolean;
      hasHighConfidenceAxHit?: (
        cmd: LiveCommand,
        frame: LiveFrame | undefined,
        targetGoal?: string,
      ) => boolean;
    };
    return {
      get hasActiveHeldInput(): boolean {
        return (ext.hasActiveHeldInput ?? ext.hasHeldInput) === true;
      },
      get hasHeldInput(): boolean {
        return ext.hasHeldInput === true;
      },
      get isMouseHeld(): boolean {
        return ext.isMouseHeld === true;
      },
      hasHighConfidenceAxHit: (
        cmd: LiveCommand,
        frame: LiveFrame | undefined,
        targetGoal?: string,
      ): boolean =>
        typeof ext.hasHighConfidenceAxHit === "function"
          ? ext.hasHighConfidenceAxHit(cmd, frame, targetGoal)
          : false,
      prepareLocalTable: (goal, frame, signal) => {
        if (
          this.#customExecutor ||
          !this.#usesOnDemandAx() ||
          !this.#canActOnControl()
        )
          return;
        return this.#executor.prepareLocalTable(goal, frame, signal);
      },
      freezeActionBasis: (frame) => baseExecutor.freezeActionBasis?.(frame),
      discardLocalCommand: (command) =>
        this.#executor.discardLocalCommand(command),
      planExactControl: (goal, frame, permitted) => {
        if (this.#customExecutor || !this.#canActOnControl()) return;
        const epoch = this.#liveSpeechEpoch;
        const hold = this.#speechHoldEpoch;
        const current = () =>
          permitted?.() !== false &&
          this.#canActOnControl() &&
          this.#liveSpeechEpoch === epoch &&
          this.#speechHoldEpoch === hold;
        const plan = this.#executor.planExactControl(goal, frame, () => {
          const age = this.#clock() - frame.ts;
          return (
            current() && age >= 0 && age < this.#params.finalVoiceFrameReuseMs
          );
        });
        if (!plan) return;
        this.#beginFastStep();
        return {
          command: plan.command,
          contextCurrent: () =>
            this.#hasControlAccess() && plan.contextCurrent(),
          waitForPostAx: (latest, signal) =>
            plan.waitForPostAx(
              () => (current() ? latest() : undefined),
              signal,
            ),
          verified: (after) => current() && plan.verified(after),
        };
      },
      beginTask: () => {
        baseExecutor.beginTask();
      },
      endTask: () => baseExecutor.endTask(),
      releaseAll: () => baseExecutor.releaseAll(),
      prepareScroll: (goal, frame, permitted) => {
        if (baseExecutor !== this.#executor) return;
        const epoch = this.#liveSpeechEpoch;
        const hold = this.#speechHoldEpoch;
        const plan = this.#executor.prepareScroll(
          goal,
          frame,
          () =>
            permitted?.() !== false &&
            this.#canActOnControl() &&
            this.#liveSpeechEpoch === epoch &&
            this.#speechHoldEpoch === hold,
        );
        if (!plan) return;
        this.#beginFastStep();
        return {
          ...plan,
          contextCurrent: () =>
            this.#hasControlAccess() && plan.contextCurrent(),
        };
      },
      execute: async (cmd, frame, signal): Promise<LiveActionResult> => {
        if (cmd.kind === "gui" || cmd.kind === "overlay") {
          const isOverlay = cmd.kind === "overlay";
          const isMove = cmd.kind === "gui" && cmd.verb === "move";
          const isCanvas =
            cmd.kind === "gui" &&
            (cmd.verb === "stroke" ||
              cmd.verb === "circle" ||
              cmd.verb === "ellipse");
          const maxCap = Math.max(1, this.#params.fastTurnMaxActions);
          const maxCoalescedCap = Math.max(
            maxCap,
            this.#params.fastMaxCoalescedClicks,
          );
          const maxFormCap = Math.max(maxCap, 4);
          const maxKeyChunkCap = Math.max(
            maxCap,
            CONTROL_KEY_CHUNK_MAX_ACTIONS,
          );
          const maxNonAxDragCap = Math.max(maxCap, NON_AX_BURST_MAX_DRAGS);
          const maxVisualSeqCap = Math.max(maxCap, MAX_STATIC_SEQUENCE_STEPS);
          const maxMoveCap = Math.max(maxCap, 2);
          const maxCanvasCap = Math.max(maxCap, 24);
          const maxOverlayCap = Math.max(maxCap, 48);
          let coalescedTarget: CoalescedButtonTarget | undefined;
          let formTarget: CoalescedFormTarget | undefined;
          let nextFormStage: CoalescedFormStage | undefined;
          let allowExecKeyChunk = false;
          let execNonAxDragStart: readonly [number, number] | undefined;
          let execVisualSeqClickPt: readonly [number, number] | undefined;
          let effectiveCmd: LiveCommand = cmd;
          const activeChunkFrame = frame ?? this.#fastStepBaselineFrame;
          const contextChanged =
            this.#fastStepActionCount > 0 && this.#hasChunkContextChanged();
          const allowKeyChunkExec =
            !contextChanged &&
            this.#isCleanControlKeyChunkContext(
              activeChunkFrame,
              (ext.hasActiveHeldInput ?? ext.hasHeldInput) === true,
            );
          const allowNonAxVisualExec =
            !contextChanged &&
            this.#isCleanNonAxDragChunkContext(activeChunkFrame);
          const allowVisualSeqExec =
            !contextChanged &&
            this.#isCleanVisualStaticSequenceContext(activeChunkFrame);
          if (
            !isOverlay &&
            !isMove &&
            !isCanvas &&
            this.#fastStepCanvasCount === 0 &&
            this.#fastStepCoalesceBaseline !== undefined &&
            !this.#fastStepFormArmed &&
            (this.#fastStepActionCount === 0 || this.#fastStepCoalesceArmed)
          ) {
            coalescedTarget = this.#executor.resolveCoalescedButtonInBaseline(
              this.#fastStepCoalesceBaseline,
              cmd,
              frame ?? this.#fastStepBaselineFrame,
              this.#fastStepCoalesceArmed
                ? { anchored: true, id: this.#fastStepCoalesceWindowId }
                : undefined,
            );
            if (!coalescedTarget && this.#fastStepActionCount > 0) {
              this.#fastStepCoalesceArmed = false;
            }
          }
          if (
            !isOverlay &&
            !isMove &&
            !isCanvas &&
            this.#fastStepCanvasCount === 0 &&
            coalescedTarget === undefined &&
            !this.#fastStepCoalesceArmed &&
            this.#fastStepCoalesceBaseline !== undefined
          ) {
            if (this.#fastStepActionCount === 0) {
              formTarget = this.#executor.resolveCoalescedFormTargetInBaseline(
                this.#fastStepCoalesceBaseline,
                cmd,
                frame ?? this.#fastStepBaselineFrame,
              );
            } else if (
              this.#fastStepFormArmed &&
              this.#fastStepFormTarget !== undefined
            ) {
              nextFormStage = classifyFormSequenceStep(
                cmd,
                this.#fastStepFormStage,
              );
              if (!nextFormStage) {
                this.#fastStepFormArmed = false;
              }
            }
          }
          if (
            allowKeyChunkExec &&
            !isOverlay &&
            !isMove &&
            !isCanvas &&
            this.#fastStepCanvasCount === 0 &&
            coalescedTarget === undefined &&
            formTarget === undefined &&
            nextFormStage === undefined &&
            !this.#fastStepCoalesceArmed &&
            !this.#fastStepFormArmed &&
            (this.#fastStepActionCount === 0 || this.#fastStepKeyChunkArmed)
          ) {
            if (isSafeControlKeyChunkCommand(cmd)) {
              allowExecKeyChunk = true;
            } else if (this.#fastStepActionCount > 0) {
              this.#fastStepKeyChunkArmed = false;
            }
          } else if (this.#fastStepActionCount > 0) {
            this.#fastStepKeyChunkArmed = false;
          }
          if (
            allowNonAxVisualExec &&
            !isOverlay &&
            !isMove &&
            !isCanvas &&
            this.#fastStepCanvasCount === 0 &&
            !allowExecKeyChunk &&
            !this.#fastStepKeyChunkArmed &&
            (this.#fastStepActionCount === 0 || this.#fastStepNonAxDragArmed)
          ) {
            const startPt = getNonZeroDragStartPoint(
              cmd,
              activeChunkFrame,
              this.#resolveEffectiveCoordinateSpace(),
            );
            if (
              startPt &&
              isDistinctFromPoints(startPt, this.#fastStepNonAxDragStarts)
            ) {
              execNonAxDragStart = startPt;
            } else if (this.#fastStepActionCount > 0) {
              this.#fastStepNonAxDragArmed = false;
            }
          } else if (this.#fastStepActionCount > 0) {
            this.#fastStepNonAxDragArmed = false;
          }
          if (
            allowVisualSeqExec &&
            !isOverlay &&
            !isMove &&
            !isCanvas &&
            this.#fastStepCanvasCount === 0 &&
            coalescedTarget === undefined &&
            formTarget === undefined &&
            nextFormStage === undefined &&
            !allowExecKeyChunk &&
            execNonAxDragStart === undefined &&
            (this.#fastStepActionCount === 0 ||
              this.#fastStepVisualSequence?.armed === true)
          ) {
            const clickPt = extractStaticSequenceClickPoint(
              cmd,
              activeChunkFrame,
              this.#resolveEffectiveCoordinateSpace(),
            );
            if (clickPt) {
              execVisualSeqClickPt = clickPt;
            } else if (this.#fastStepVisualSequence) {
              this.#fastStepVisualSequence.armed = false;
            }
          } else if (this.#fastStepVisualSequence) {
            this.#fastStepVisualSequence.armed = false;
          }
          const effectiveActionCap =
            coalescedTarget !== undefined &&
            (this.#fastStepActionCount === 0 || this.#fastStepCoalesceArmed)
              ? maxCoalescedCap
              : (formTarget !== undefined && this.#fastStepActionCount === 0) ||
                  (this.#fastStepFormArmed && nextFormStage !== undefined)
                ? maxFormCap
                : allowExecKeyChunk &&
                    (this.#fastStepActionCount === 0 ||
                      this.#fastStepKeyChunkArmed)
                  ? maxKeyChunkCap
                  : execNonAxDragStart !== undefined &&
                      (this.#fastStepActionCount === 0 ||
                        this.#fastStepNonAxDragArmed)
                    ? maxNonAxDragCap
                    : execVisualSeqClickPt !== undefined &&
                        (this.#fastStepActionCount === 0 ||
                          this.#fastStepVisualSequence?.armed === true)
                      ? maxVisualSeqCap
                      : maxCap;
          let preemptReason: string | undefined;
          if (this.#fastStepPreempted) {
            preemptReason = "step_preempted";
          } else if (
            isOverlay
              ? this.#fastStepOverlayCount >= maxOverlayCap
              : isMove
                ? this.#fastStepMoveCount >= maxMoveCap
                : isCanvas
                  ? this.#fastStepActionCount > 0 ||
                    this.#fastStepCanvasCount >= maxCanvasCap
                  : this.#fastStepCanvasCount > 0 ||
                    this.#fastStepActionCount >= effectiveActionCap
          ) {
            preemptReason =
              !isOverlay &&
              !isMove &&
              !isCanvas &&
              this.#fastStepActionCount > 0 &&
              this.#fastStepCoalesceBaseline !== undefined &&
              coalescedTarget === undefined &&
              nextFormStage === undefined
                ? "ax_geometry_changed"
                : "burst_cap";
          } else if (this.#liveSpeechEpoch !== this.#fastStepSpeechEpoch) {
            preemptReason = "live_speech_interrupt";
          } else if (
            this.#fastStepActionCount > 0 &&
            !this.#fastStepLastActionOk &&
            (this.#fastStepCoalesceArmed ||
              this.#fastStepFormArmed ||
              this.#fastStepKeyChunkArmed ||
              this.#fastStepNonAxDragArmed ||
              this.#fastStepVisualSequence?.armed === true)
          ) {
            preemptReason = "prior_action_failed";
          } else if (
            this.#fastStepActionCount > 0 &&
            this.#fastStepVisualSequence?.armed === true &&
            execVisualSeqClickPt !== undefined &&
            activeChunkFrame !== undefined
          ) {
            const seq = this.#fastStepVisualSequence;
            if (seq.lastClickPoint) {
              const minSpacing = requiredStaticSequencePacingMs(
                seq.lastClickPoint,
                execVisualSeqClickPt,
              );
              const elapsed = Math.max(
                0,
                this.#clock() - seq.lastClickCompletedAtMs,
              );
              const remain = minSpacing - elapsed;
              if (remain > 0 && !signal.aborted) {
                await new Promise<void>((resolve) => {
                  const onAbort = (): void => {
                    clearTimeout(timer);
                    resolve();
                  };
                  const timer = setTimeout(() => {
                    signal.removeEventListener("abort", onAbort);
                    resolve();
                  }, remain);
                  timer.unref?.();
                  signal.addEventListener("abort", onAbort, { once: true });
                });
              }
            }
            if (this.#liveSpeechEpoch !== this.#fastStepSpeechEpoch) {
              preemptReason = "live_speech_interrupt";
            } else if (
              signal.aborted ||
              this.#hasChunkContextChanged() ||
              !this.#isCleanVisualStaticSequenceContext(
                this.#frameStore.latest(),
              )
            ) {
              preemptReason = "context_changed";
            } else {
              const acceptPostStepFrame = (candidate: LiveFrame): boolean =>
                isValidStaticPostStepFrame(
                  candidate,
                  seq.baselineFrame,
                  seq.lastStepFrame,
                  seq.lastActionBoundary,
                  seq.lastClickCompletedAtMs,
                );
              const latestNow = this.#frameStore.latest();
              let afterStepFrame: LiveFrame | undefined =
                latestNow && acceptPostStepFrame(latestNow)
                  ? latestNow
                  : undefined;
              if (!afterStepFrame) {
                const budgetMs = Math.min(
                  250,
                  Math.max(80, this.#params.postActionFreshTimeoutMs),
                );
                const freshRes = await this.#frameStore.waitFresh(
                  seq.lastClickCompletedAtMs,
                  budgetMs,
                  signal,
                  acceptPostStepFrame,
                );
                afterStepFrame =
                  freshRes.fresh &&
                  freshRes.frame &&
                  acceptPostStepFrame(freshRes.frame)
                    ? freshRes.frame
                    : undefined;
              }
              const check = verifyStaticSequenceTransition({
                baselineFrame: seq.baselineFrame,
                prevStepFrame: seq.lastStepFrame,
                afterStepFrame,
                prevClickPoint: seq.lastClickPoint ?? execVisualSeqClickPt,
                nextClickPoint: execVisualSeqClickPt,
                receiptOk: this.#fastStepLastActionOk,
              });
              if (!check.ok) {
                const abortReport = seq.buildAbortReport(
                  check.code,
                  check.reason,
                );
                this.#logger.warn("skydive.live.static_sequence_aborted", {
                  code: abortReport.code,
                  reason: abortReport.reason,
                  dispatchedCount: abortReport.dispatchedCount,
                  dispatchedCommands: abortReport.dispatchedCommands,
                  failedAtIndex: abortReport.failedAtIndex,
                  droppedCommand: cmd.raw,
                });
                preemptReason = abortReport.code;
              } else {
                let finalPt = check.adjustedNextPoint;
                const hasAx =
                  typeof ext.hasHighConfidenceAxHit === "function" &&
                  ext.hasHighConfidenceAxHit(cmd, afterStepFrame);
                if (!hasAx && afterStepFrame) {
                  const refined = refineStaticClickPoint(
                    afterStepFrame.jpeg,
                    finalPt,
                    { excludeMarker: afterStepFrame.pointerMarker },
                  );
                  if (refined.verdict === "gap_ambiguous") {
                    const abortReport = seq.buildAbortReport(
                      "stale_context",
                      refined.reason ?? "candidate_on_control_gap",
                    );
                    this.#logger.warn("skydive.live.static_sequence_aborted", {
                      code: abortReport.code,
                      reason: abortReport.reason,
                      dispatchedCount: abortReport.dispatchedCount,
                      dispatchedCommands: abortReport.dispatchedCommands,
                      failedAtIndex: abortReport.failedAtIndex,
                      droppedCommand: cmd.raw,
                    });
                    preemptReason = "gap_ambiguous";
                  } else if (refined.verdict === "refined") {
                    finalPt = refined.point;
                  }
                }
                if (preemptReason === undefined) {
                  execVisualSeqClickPt = finalPt;
                  effectiveCmd = this.#withAdjustedClickPoint(
                    cmd,
                    finalPt,
                    afterStepFrame ?? activeChunkFrame,
                  );
                }
              }
            }
          } else if (
            this.#fastStepActionCount > 0 &&
            this.#fastStepCoalesceArmed &&
            coalescedTarget !== undefined &&
            this.#fastStepCoalesceBaseline !== undefined
          ) {
            const check =
              await this.#executor.verifyLiveCoalescedClickInvariants({
                baseline: this.#fastStepCoalesceBaseline,
                firstWindowId: this.#fastStepCoalesceWindowId,
                target: coalescedTarget,
                prevAxRef: this.#fastStepPrevClickAx,
                prevMetaSeq: this.#fastStepPrevClickMetaSeq,
                frame: frame ?? this.#fastStepBaselineFrame,
                maxWaitMs: 250,
                signal,
              });
            if (!check.ok) {
              this.#logger.warn("skydive.live.coalesced_clicks_aborted", {
                executedInStep: this.#fastStepActionCount,
                failedInvariant: check.reason,
                droppedCommand: cmd.raw,
              });
              preemptReason = "ax_geometry_changed";
            }
          } else if (
            this.#fastStepActionCount > 0 &&
            this.#fastStepFormArmed &&
            nextFormStage !== undefined &&
            this.#fastStepFormTarget !== undefined &&
            this.#fastStepCoalesceBaseline !== undefined
          ) {
            const check = await this.#executor.verifyLiveFormSequenceInvariants(
              {
                baseline: this.#fastStepCoalesceBaseline,
                target: this.#fastStepFormTarget,
                prevAxRef: this.#fastStepPrevClickAx,
                prevMetaSeq: this.#fastStepPrevClickMetaSeq,
                frame: frame ?? this.#fastStepBaselineFrame,
                maxWaitMs: 250,
                signal,
              },
            );
            if (!check.ok) {
              this.#logger.warn("skydive.live.form_sequence_aborted", {
                executedInStep: this.#fastStepActionCount,
                failedInvariant: check.reason,
                droppedCommand: cmd.raw,
              });
              preemptReason = check.reason;
            }
          } else if (
            this.#fastStepActionCount > 0 &&
            cmd.kind === "gui" &&
            (this.#params.fastBurstVisualPreemptRatio > 0 ||
              this.#fastStepNonAxDragArmed ||
              (this.#fastStepKeyChunkArmed &&
                this.#fastStepBaselineFrame !== undefined))
          ) {
            const baseline = this.#fastStepBaselineFrame;
            const isChunkActive =
              this.#fastStepNonAxDragArmed || this.#fastStepKeyChunkArmed;
            const threshold =
              this.#params.fastBurstVisualPreemptRatio > 0
                ? isChunkActive
                  ? Math.min(
                      this.#params.fastBurstVisualPreemptRatio,
                      NON_AX_BURST_VISUAL_PREEMPT_RATIO,
                    )
                  : this.#params.fastBurstVisualPreemptRatio
                : NON_AX_BURST_VISUAL_PREEMPT_RATIO;
            const requiresFreshFrame =
              this.#fastStepNonAxDragArmed ||
              (this.#fastStepKeyChunkArmed &&
                this.#customExecutor === undefined &&
                baseline !== undefined);
            if (requiresFreshFrame && baseline !== undefined) {
              const budgetMs = Math.min(
                CHUNK_FRESH_FRAME_WAIT_CAP_MS,
                Math.max(80, this.#params.postActionFreshTimeoutMs),
              );
              const freshRes = await this.#frameStore.waitFresh(
                this.#fastStepPrevFrameTs >= 0
                  ? this.#fastStepPrevFrameTs
                  : (baseline.captureMonotonicMs ?? baseline.ts),
                budgetMs,
              );
              if (this.#liveSpeechEpoch !== this.#fastStepSpeechEpoch) {
                preemptReason = "live_speech_interrupt";
              } else if (
                !this.#isContextSafeForChunk(freshRes.frame) ||
                this.#hasChunkContextChanged() ||
                (this.#fastStepNonAxDragArmed &&
                  !this.#isCleanNonAxDragChunkContext(freshRes.frame)) ||
                (this.#fastStepKeyChunkArmed &&
                  !this.#isCleanControlKeyChunkContext(
                    freshRes.frame,
                    (ext.hasActiveHeldInput ?? ext.hasHeldInput) === true,
                  ))
              ) {
                preemptReason = "context_changed";
              } else if (
                !freshRes.fresh ||
                !freshRes.frame ||
                (freshRes.frame.seq <= this.#fastStepPrevFrameSeq &&
                  !(
                    this.#fastStepPrevClickMetaSeq >= 0 &&
                    (this.#executor.latestFrameMeta?.seq ?? -1) >
                      this.#fastStepPrevClickMetaSeq
                  ))
              ) {
                preemptReason = "stale_frame_timeout";
              } else {
                const diff = this.#frameStore.diffRatio(
                  baseline.jpeg,
                  freshRes.frame.jpeg,
                );
                if (diff >= threshold) {
                  preemptReason = "visual_change";
                }
              }
            } else {
              const latest = this.#frameStore.latest();
              if (latest && baseline && latest.seq !== baseline.seq) {
                const diff = this.#frameStore.diffRatio(
                  baseline.jpeg,
                  latest.jpeg,
                );
                if (diff >= threshold) {
                  preemptReason = "visual_change";
                }
              }
            }
          }

          // A one-frame control choice must not survive a speech hold.
          const local = this.#executor.isLocalCommand(cmd);
          if (local && !this.#canActOnControl()) {
            preemptReason = "control_context_changed";
          }
          if (
            preemptReason === undefined &&
            this.#speechHeld &&
            this.#shouldQueueForSpeechGate(cmd, frame)
          ) {
            const gateOutcome = await this.#waitForSpeechGate(signal);
            if (
              gateOutcome === "discard" ||
              this.#fastStepPreempted ||
              this.#liveSpeechEpoch !== this.#fastStepSpeechEpoch
            ) {
              preemptReason = "live_speech_interrupt";
            } else if (gateOutcome === "aborted" || signal.aborted) {
              const now = this.#clock();
              return {
                command: cmd,
                ok: false,
                startedAt: now,
                finishedAt: now,
                error: "aborted",
                ...(local ? { preempted: true, notDispatched: true } : {}),
              };
            }
          }

          // P1 static precision grounding for visual clicks without reliable AX hit:
          // verify F0 -> F_now patch freshness and veto ambiguous control-gap clicks.
          if (
            preemptReason === undefined &&
            !isOverlay &&
            !isMove &&
            !isCanvas &&
            this.#fastStepActionCount === 0 &&
            cmd.verb === "click" &&
            activeChunkFrame !== undefined
          ) {
            const clickPt = extractStaticSequenceClickPoint(
              effectiveCmd,
              activeChunkFrame,
              this.#resolveEffectiveCoordinateSpace(),
            );
            const hasAx =
              typeof ext.hasHighConfidenceAxHit === "function" &&
              ext.hasHighConfidenceAxHit(effectiveCmd, activeChunkFrame);
            if (clickPt && !hasAx) {
              let groundedPt: readonly [number, number] = clickPt;
              const liveNow = this.#frameStore.latest();
              let compatibleLiveNow: LiveFrame | undefined;
              if (liveNow) {
                if (!isCompatibleStaticGroundingFrame(activeChunkFrame, liveNow)) {
                  preemptReason = "context_changed";
                } else if (liveNow.seq !== activeChunkFrame.seq) {
                  compatibleLiveNow = liveNow;
                  const freshness = verifyStaticTargetFreshness(
                    activeChunkFrame.jpeg,
                    liveNow.jpeg,
                    groundedPt,
                    {
                      excludeMarker: liveNow.pointerMarker,
                      f0ExcludeMarker: activeChunkFrame.pointerMarker,
                    },
                  );
                  if (
                    freshness.status === "changed" ||
                    freshness.status === "ambiguous"
                  ) {
                    preemptReason = "stale_visual_target";
                  } else if (freshness.status === "shifted") {
                    groundedPt = freshness.adjustedPoint;
                  }
                }
              }
              if (preemptReason === undefined) {
                const refFrame = compatibleLiveNow ?? activeChunkFrame;
                const refined = refineStaticClickPoint(
                  refFrame.jpeg,
                  groundedPt,
                  { excludeMarker: refFrame.pointerMarker },
                );
                if (refined.verdict === "gap_ambiguous") {
                  preemptReason = "gap_ambiguous";
                } else if (refined.verdict === "refined") {
                  groundedPt = refined.point;
                }
              }
              if (preemptReason === undefined) {
                if (execVisualSeqClickPt !== undefined) {
                  execVisualSeqClickPt = groundedPt;
                }
                effectiveCmd = this.#withAdjustedClickPoint(
                  effectiveCmd,
                  groundedPt,
                  activeChunkFrame,
                );
              }
            }
          }

          if (preemptReason !== undefined) {
            this.#fastStepPreempted = true;
            this.#fastStepActionPreempted = true;
            this.#fastStepStreamAbort?.abort();
            this.#logger.info("skydive.live.reflex_preempted", {
              verb: cmd.verb,
              reason: preemptReason,
              executedInStep: this.#fastStepActionCount,
            });
            const now = this.#clock();
            const isVisualGateReject =
              preemptReason === "stale_visual_target" ||
              preemptReason === "gap_ambiguous" ||
              preemptReason === "effect_unknown" ||
              preemptReason === "stale_context";
            const failedOrUnsent = local || isVisualGateReject;
            return {
              command: cmd,
              ok: !failedOrUnsent,
              preempted: true,
              ...(failedOrUnsent ? { notDispatched: true } : {}),
              startedAt: now,
              finishedAt: now,
              error: `preempted:${preemptReason}`,
            };
          }

          if (isOverlay) {
            this.#fastStepOverlayCount += 1;
          } else if (isMove) {
            this.#fastStepMoveCount += 1;
          } else if (isCanvas) {
            this.#fastStepCanvasCount += 1;
          } else {
            if (
              this.#fastStepActionCount === 0 &&
              coalescedTarget !== undefined
            ) {
              this.#fastStepCoalesceArmed = true;
              this.#fastStepCoalesceWindowId = coalescedTarget.windowId;
              this.#fastStepFormArmed = false;
            } else if (coalescedTarget === undefined) {
              this.#fastStepCoalesceArmed = false;
            }
            if (
              this.#fastStepActionCount === 0 &&
              formTarget !== undefined &&
              coalescedTarget === undefined
            ) {
              this.#fastStepFormArmed = true;
              this.#fastStepFormTarget = formTarget;
              this.#fastStepFormStage = "clicked";
            } else if (this.#fastStepFormArmed && nextFormStage !== undefined) {
              this.#fastStepFormStage = nextFormStage;
            } else {
              this.#fastStepFormArmed = false;
              this.#fastStepFormTarget = undefined;
            }
            if (
              this.#fastStepActionCount === 0 &&
              allowExecKeyChunk &&
              coalescedTarget === undefined &&
              formTarget === undefined
            ) {
              this.#fastStepKeyChunkArmed = true;
            } else if (!allowExecKeyChunk) {
              this.#fastStepKeyChunkArmed = false;
            }
            if (
              this.#fastStepActionCount === 0 &&
              execNonAxDragStart !== undefined &&
              coalescedTarget === undefined &&
              formTarget === undefined &&
              !allowExecKeyChunk
            ) {
              this.#fastStepNonAxDragArmed = true;
              this.#fastStepNonAxDragStarts = [execNonAxDragStart];
            } else if (this.#fastStepNonAxDragArmed && execNonAxDragStart) {
              this.#fastStepNonAxDragStarts.push(execNonAxDragStart);
            } else {
              this.#fastStepNonAxDragArmed = false;
            }
            if (
              this.#fastStepActionCount === 0 &&
              execVisualSeqClickPt !== undefined &&
              activeChunkFrame !== undefined &&
              coalescedTarget === undefined &&
              formTarget === undefined &&
              !allowExecKeyChunk &&
              execNonAxDragStart === undefined
            ) {
              this.#fastStepVisualSequence = new StaticVisualSequenceState(
                activeChunkFrame,
              );
            } else if (execVisualSeqClickPt === undefined) {
              if (this.#fastStepVisualSequence) {
                this.#fastStepVisualSequence.armed = false;
              }
            }
            this.#fastStepPrevClickAx = this.#executor.latestAxElements;
            this.#fastStepPrevClickMetaSeq =
              this.#executor.latestFrameMeta?.seq ?? -1;
            const preExecFrame = this.#frameStore.latest();
            if (preExecFrame) {
              this.#fastStepPrevFrameSeq = preExecFrame.seq;
              this.#fastStepPrevFrameTs =
                preExecFrame.captureMonotonicMs ?? preExecFrame.ts;
            }
            this.#fastStepActionCount += 1;
          }
          const seqPreExecFrame =
            this.#frameStore.latest() ?? activeChunkFrame;
          this.#fastStepInFlightActions += 1;
          try {
            const actionResult = await baseExecutor.execute(
              effectiveCmd,
              frame,
              signal,
            );
            if (!isOverlay && !isMove && !isCanvas) {
              this.#fastStepLastActionOk = actionResult.ok;
              if (
                actionResult.ok &&
                this.#fastStepVisualSequence &&
                execVisualSeqClickPt !== undefined
              ) {
                const stepFrame =
                  seqPreExecFrame ??
                  this.#fastStepVisualSequence.lastStepFrame;
                this.#fastStepVisualSequence.recordDispatched(
                  effectiveCmd,
                  execVisualSeqClickPt,
                  stepFrame,
                  this.#clock(),
                  {
                    completedMonotonicMs: actionResult.completedMonotonicMs,
                    settledFrameSeq: actionResult.settledFrameSeq,
                  },
                );
              } else if (!actionResult.ok && this.#fastStepVisualSequence) {
                this.#fastStepVisualSequence.armed = false;
              }
            }
            return actionResult;
          } finally {
            this.#fastStepInFlightActions = Math.max(
              0,
              this.#fastStepInFlightActions - 1,
            );
            if (this.#fastStepInFlightActions === 0) {
              this.#flushFastStepIdleWaiters();
            }
          }
        }
        return await baseExecutor.execute(cmd, frame, signal);
      },
    };
  }

  async runDryRunCheck(
    prompt = "Run dry-run diagnostic check",
    options: { silent?: boolean } = {},
  ): Promise<{
    readonly ok: boolean;
    readonly commands: readonly string[];
    readonly error?: string;
  }> {
    const scriptedLines = [
      'say "Dry-run check active."',
      "move 400 300",
      "click 400 300 left",
      'done "Dry-run check complete"',
    ];
    const recorded: string[] = [];

    const diagnosticModel: LiveModel = {
      async *streamFast(
        _m: ChatMessage[],
        _s: AbortSignal,
      ): AsyncIterable<string> {
        for (const line of scriptedLines) {
          yield `${line}\n`;
        }
      },
      completeSlow(): Promise<LiveSlowCompletion> {
        return Promise.resolve({
          content: JSON.stringify({
            goal_met: true,
            keep_running: false,
            next_plan: "",
            user_reply: "",
          }),
          elapsedMs: 1,
        });
      },
      prefill(): Promise<void> {
        return Promise.resolve();
      },
      detectMaxModelLen(): Promise<number | undefined> {
        return Promise.resolve(undefined);
      },
    };

    const diagnosticExecutor: LiveExecutor = {
      beginTask() {},
      endTask(): Promise<void> {
        return Promise.resolve();
      },
      releaseAll(): Promise<void> {
        return Promise.resolve();
      },
      execute: (cmd): Promise<LiveActionResult> => {
        recorded.push(cmd.raw);
        if (
          cmd.kind === "reply" &&
          !options.silent &&
          !this.isRunning &&
          typeof cmd.args.text === "string"
        ) {
          this.#dispatchSay(cmd.args.text, false);
        }
        const now = this.#clock();
        return Promise.resolve({
          command: cmd,
          ok: true,
          startedAt: now,
          finishedAt: now,
        });
      },
    };

    const diagnosticFrames = new LiveFrameStore({ clock: this.#clock });
    const diagnosticLoop = new LiveLoop({
      model: diagnosticModel,
      executor: diagnosticExecutor,
      frames: diagnosticFrames,
      os: toPromptTargetOs(this.#targetOs),
      historyOptions: { dbPath: ":memory:", clock: this.#clock },
      clock: this.#clock,
    });

    try {
      const completed = await diagnosticLoop.submitTask(prompt, "text");
      if (recorded.every((r) => !r.startsWith("done"))) {
        recorded.push('done "Dry-run check complete"');
      }
      return {
        ok: completed.status === "completed",
        commands: recorded,
        ...(completed.status !== "completed"
          ? { error: completed.reason ?? completed.status }
          : {}),
      };
    } finally {
      await diagnosticLoop.close();
    }
  }

  // ---------------------------------------------------------------------------
  // Internal pipeline execution & event wiring
  // ---------------------------------------------------------------------------

  async #runLiveTask(
    text: string,
    source: LiveTaskSource,
    options: {
      readonly maxTurns?: number;
      readonly mode?: SkydiveMode;
      readonly fromEditor?: boolean;
      readonly fromSpeech?: boolean;
      readonly allowSpokenReply?: boolean;
      readonly taskId?: number;
      readonly requiresVision?: boolean;
      readonly handoffPacket?: HandoffPacketV1;
      readonly handoffToken?: symbol;
      readonly allowPreObservationDelegation?: boolean;
    } = {},
  ): Promise<LiveHostTurnResult> {
    const stopEpochAtStart = this.#stopEpoch;
    const turnEpochAtStart = ++this.#turnEpoch;
    const ownedHandoffToken =
      options.handoffToken ??
      (options.handoffPacket
        ? Symbol(`handoff:${options.handoffPacket.handoffId}`)
        : undefined);
    if (
      ownedHandoffToken &&
      options.handoffPacket &&
      !this.#activeHandoffs.has(ownedHandoffToken)
    ) {
      this.#activeHandoffs.set(
        ownedHandoffToken,
        Math.max(1, options.handoffPacket.handoffDepth),
      );
    }
    const releaseHandoffToken = (): void => {
      if (ownedHandoffToken) {
        this.#activeHandoffs.delete(ownedHandoffToken);
      }
    };

    try {
      this.#cancelIntent();
      this.#cancelVoiceWork();
      const taskStartedAt = this.#clock();
      this.#triggerRouter.setEscPaused(false);
      this.#triggerRouter.resetWatchBackoff();
      if (
        source === "text" &&
        !options.handoffPacket &&
        text.trim().length > 0
      ) {
        this.#voice.noteContext(text.trim());
      }
      if (
        this.#speechHeld ||
        this.#pendingSpeechSeq !== undefined ||
        this.#nativeComputerHeld
      ) {
        this.#releaseSpeechHold();
      }
      // Pre-observation trusted delegation route [D1-02]: detect explicit user
      // background requests BEFORE capturing/sending screen observations to VLM.
      // Never runs on LLM-generated tool instructions (`allowPreObservationDelegation: false`),
      // handoff turns, or when no capable v2 host peer has opted in.
      const delegationReady =
        options.allowPreObservationDelegation !== false &&
        !options.handoffPacket &&
        this.#backgroundDelegationBridge !== undefined &&
        (this.#isBackgroundDelegationReady?.() ?? true);
      if (delegationReady) {
        const explicitIntent = detectExplicitBackgroundDelegationIntent(text);
        if (explicitIntent) {
          const res = await this.delegateBackgroundTask({
            goal: explicitIntent.goal,
            tier: explicitIntent.tier,
            targetAppOrUrl: explicitIntent.targetAppOrUrl,
            rawUserUtterance: text,
            handoffReason: "explicit_background",
          });
          if (this.#stopEpoch !== stopEpochAtStart || this.#retiring) {
            return {
              turnId: randomUUID(),
              ok: false,
              cancelledReason: "user_stop",
              records: [],
              parseErrors: [],
            };
          }
          const elapsedMs = Math.max(0, this.#clock() - taskStartedAt);
          const turnId = `bg-delegated-${randomUUID()}`;
          const accepted = res.ok && res.accepted !== false;
          const replyText = accepted
            ? "已交由 Linger 后台执行，你可以继续当前操作。"
            : res.rejectionCode === "HOST_OFFLINE_OR_UNAUTHENTICATED"
              ? "请先登录并连接 Linger。"
              : undefined;
          if (
            replyText &&
            this.#turnEpoch === turnEpochAtStart &&
            this.#server.isClientConnected &&
            !this.#privacyHoldActive
          ) {
            this.#dispatchSay(
              replyText,
              this.#settings.spokenRepliesEnabled &&
                this.#voice.voiceMode !== "xai-live" &&
                (source === "voice"
                  ? this.#voice.voiceMode !== "off" ||
                    Boolean(this.#voice.ttsAdapter)
                  : Boolean(this.#voice.ttsAdapter)),
              true,
            );
          }
          return {
            turnId,
            ok: accepted,
            status: accepted ? "completed" : "failed",
            ...(replyText ? { doneSummary: replyText } : {}),
            ...(accepted && res.handoffId
              ? {
                  delegated: {
                    handoffId: res.handoffId,
                    tier: explicitIntent.tier,
                    reason: "explicit_background" as const,
                    receiptCount: 0,
                  },
                }
              : {}),
            ...(res.rejectionCode ? { errorCode: res.rejectionCode } : {}),
            ...(res.error ? { error: res.error } : {}),
            records: [],
            parseErrors: [],
            telemetry: {
              turnsUsed: 0,
              totalMs: elapsedMs,
              inputTokens: 0,
              outputTokens: 0,
              parseErrorCount: 0,
              emptyActionCount: 0,
              validationRetryCount: 0,
            },
          };
        }
      }
      const targetMode = options.mode ?? this.#settings.mode;
      const permBlock = this.#evaluatePermissionBlock({
        text,
        mode: targetMode,
        source,
        requiresVision: options.requiresVision,
        checkMic: source === "voice",
      });
      if (permBlock) {
        const turnId = `perm-blocked-${randomUUID()}`;
        const primaryError = permBlock.relaunchRequired
          ? "screen_recording_relaunch_required"
          : permBlock.missing.includes("screen_recording")
            ? "screen_recording_denied"
            : permBlock.missing.includes("accessibility")
              ? "accessibility_denied"
              : "microphone_denied";
        this.#lastError = primaryError;
        const doneSummary = this.#notifyPermissionBlocked(permBlock, {
          showReplyBubble: true,
          language: /[\u4e00-\u9fff]/.test(text) ? "zh" : "en",
        });
        const elapsedMs = Math.max(0, this.#clock() - taskStartedAt);
        this.#logger.warn("skydive.live.permission_blocked", {
          turnId,
          mode: targetMode,
          source,
          missing: permBlock.missing,
          relaunchRequired: permBlock.relaunchRequired,
          elapsedMs,
        });
        this.#hostEvents.publish({
          kind: "turn.failed",
          summary: `Turn blocked by missing permission (${primaryError})`,
          metadata: {
            turnId,
            ok: false,
            mode: targetMode,
            actionsExecuted: 0,
            errorCode: "permission_denied",
          },
        });
        this.#logger.info("skydive.turn_finished", {
          ok: false,
          cancelled: false,
          turns: 0,
          total_ms: elapsedMs,
          error: primaryError,
          full_duplex: this.getFullDuplexRuntimeSnapshot(),
        });
        this.#emitStatus();
        return {
          turnId,
          ok: false,
          status: "paused",
          errorCode: "permission_denied",
          error: primaryError,
          doneSummary,
          records: [],
          parseErrors: [],
          telemetry: {
            turnsUsed: 0,
            totalMs: elapsedMs,
            inputTokens: 0,
            outputTokens: 0,
            parseErrorCount: 0,
            emptyActionCount: 0,
            validationRetryCount: 0,
          },
        };
      }

      const voiceStart = source === "voice" ? new AbortController() : undefined;
      this.#voiceStart = voiceStart;
      this.wakeCapture("turn_started");
      if (!this.#screenSuspended) {
        const prevFrame = this.#frameStore.latest();
        const alignAc = new AbortController();
        const alignTimer = setTimeout(() => alignAc.abort(), 800);
        alignTimer.unref?.();
        try {
          const switched =
            await this.#executor.alignToFrontmostAppDisplayIfNeeded(
              prevFrame,
              alignAc.signal,
            );
          if (switched && !alignAc.signal.aborted) {
            const afterFrameTs =
              prevFrame?.captureMonotonicMs ?? prevFrame?.ts ?? this.#clock();
            await this.#frameStore.waitFresh(afterFrameTs, 450);
          }
        } catch {
          // Non-fatal pre-turn display alignment.
        } finally {
          clearTimeout(alignTimer);
        }
      }

      // Recheck after asynchronous display alignment, before dispatch.
      if (this.#voiceStart === voiceStart) this.#voiceStart = undefined;
      if (this.#stopEpoch !== stopEpochAtStart || this.#retiring) {
        return {
          turnId: randomUUID(),
          ok: false,
          cancelledReason: "user_stop",
          records: [],
          parseErrors: [],
        };
      }
      const voiceStartSuppressed =
        this.#voiceIntent || this.#followUp
          ? this.#intentSuppressed("entry")
          : this.#privacyHoldActive ||
            this.#composition.secureInput ||
            this.#retiring;
      if (
        voiceStart &&
        (voiceStart.signal.aborted ||
          voiceStartSuppressed ||
          (this.#settings.mode !== targetMode && !options.mode))
      ) {
        return {
          turnId: randomUUID(),
          ok: false,
          cancelledReason: "voice_cancelled",
          records: [],
          parseErrors: [],
        };
      }
      const modeOwnerToken = Symbol("temporaryMode");
      const inheritedTemporaryMode =
        options.mode !== undefined &&
        this.#temporaryModeOwner !== undefined &&
        options.mode === this.#settings.mode;
      const temporaryMode =
        options.mode !== undefined &&
        (options.mode !== this.#settings.mode || inheritedTemporaryMode)
          ? options.mode
          : undefined;
      // A turn override is host-local. Crossing the drive boundary would
      // change who initiates AX requests without changing the native peer.
      if (
        temporaryMode &&
        this.#negotiatedCapabilities.negotiated.includes("ax_on_demand_v1") &&
        (temporaryMode === "drive") !== (this.#settings.mode === "drive")
      ) {
        return {
          turnId: randomUUID(),
          ok: false,
          cancelledReason: "mode_changed",
          records: [],
          parseErrors: [],
        };
      }
      if (temporaryMode) {
        if (this.#temporaryModeOwner === undefined) {
          this.#temporaryModeRestoreTo = this.#settings.mode;
        }
        this.#temporaryModeOwner = modeOwnerToken;
        if (temporaryMode !== this.#settings.mode) this.#retireDemandAx();
        this.#settings = { ...this.#settings, mode: temporaryMode };
      }

      this.#activeTurnAllowSpokenReply =
        options.allowSpokenReply ??
        (this.#voice.voiceMode !== "xai-live" &&
          (source === "voice"
            ? this.#voice.voiceMode !== "off" || Boolean(this.#voice.ttsAdapter)
            : Boolean(
                this.#settings.spokenRepliesEnabled && this.#voice.ttsAdapter,
              )));

      const effectiveMode = this.#settings.mode;
      this.#hostEvents.publish({
        kind: "turn.started",
        summary: `Started ${effectiveMode} turn`,
        metadata: {
          mode: effectiveMode,
          provenance: "live_loop",
        },
      });

      let memoryTurn: ReturnType<SessionMemory["beginTurn"]> | undefined;
      if (!this.#privacyHoldActive && this.#memory) {
        try {
          memoryTurn = this.#memory.beginTurn(
            text,
            options.taskId,
            options.fromEditor === true,
            false,
          );
        } catch {
          memoryTurn = undefined;
        }
      }

      const collector: ActiveTurnCollector = {
        records: [],
        parseErrors: [],
        replies: [],
        actionReceipts: [],
        stepCount: 0,
        hasStatefulBrowserMutations: false,
        touchedProtectedSurface: false,
        sawHumanVerificationChallenge: false,
        promptTokens: 0,
        cachedTokens: 0,
        completionTokens: 0,
        usageReported: false,
      };
      this.#pendingCollector = collector;

      let completedEvent;
      try {
        const limits: [] | [number] =
          options.maxTurns === undefined ? [] : [options.maxTurns];
        const maybeCompleted =
          source === "voice"
            ? await this.#triggerRouter.onFinalTranscript(text, ...limits)
            : await this.#triggerRouter.onTypedText(text, ...limits);
        completedEvent =
          maybeCompleted ??
          (await this.#loop.submitTask(text, source, ...limits));
      } finally {
        if (this.#pendingCollector === collector) {
          this.#pendingCollector = undefined;
        }
        if (temporaryMode && this.#temporaryModeOwner === modeOwnerToken) {
          const restoreTo = this.#temporaryModeRestoreTo;
          this.#temporaryModeOwner = undefined;
          this.#temporaryModeRestoreTo = undefined;
          if (
            restoreTo !== undefined &&
            this.#settings.mode === temporaryMode
          ) {
            if (restoreTo !== temporaryMode) this.#retireDemandAx();
            this.#settings = { ...this.#settings, mode: restoreTo };
          }
        }
      }

      const turnId = completedEvent.taskId;
      this.#activeCollectors.delete(turnId);

      // Stuck-triggered automatic fallback to Linger CUA / Browser Use.
      // Runs strictly AFTER `LiveLoop` has exited to `idle` (releasing physical
      // input and flushing `event.status_changed(idle)` over Host IPC) and
      // enforces every `[D1-02]`, mode, privacy, depth, motion, and brake gate
      // using O(1) host metadata (zero full-AX dependency).
      const latestMeta = this.#executor.latestFrameMeta;
      const latestFrame = this.#frameStore.latest();
      const observedFrontmostBundleId =
        latestMeta?.frontmost_bundle_id ??
        this.#composition.frontmostBundleId ??
        collector.lastFrontmostBundleId;
      const observedFrontmostApp =
        latestMeta?.frontmost_app ??
        latestFrame?.frontmostApp ??
        collector.lastFrontmostApp;
      const onProtectedSurface =
        collector.touchedProtectedSurface ||
        isProtectedBundleId(observedFrontmostBundleId) ||
        isProtectedBundleId(latestMeta?.capture_bundle_id) ||
        isProtectedBundleId(collector.lastFrontmostBundleId) ||
        (observedFrontmostApp !== undefined &&
          isProtectedOpenTarget(observedFrontmostApp)) ||
        (collector.lastFrontmostApp !== undefined &&
          isProtectedOpenTarget(collector.lastFrontmostApp));
      const trustedFallbackGoal = completedEvent.effectiveGoal ?? text;
      const hadAnyGuiAttempt =
        collector.actionReceipts.length > 0 ||
        completedEvent.hadGuiAttempt === true;
      const canAttemptStuckFallback =
        completedEvent.status === "stuck" &&
        hadAnyGuiAttempt &&
        effectiveMode === "drive" &&
        options.allowPreObservationDelegation !== false &&
        !options.handoffPacket &&
        this.#currentHandoffDepth() === 0 &&
        this.#stopEpoch === stopEpochAtStart &&
        this.#turnEpoch === turnEpochAtStart &&
        !this.#retiring &&
        !this.#privacyHoldActive &&
        !this.#screenSuspended &&
        !this.#composition.secureInput &&
        latestFrame?.secureInput !== true &&
        latestMeta?.secure_input !== true &&
        !onProtectedSurface &&
        !collector.sawHumanVerificationChallenge &&
        !completedEvent.hadActiveMotion &&
        !isExplicitRepeatRequest(trustedFallbackGoal) &&
        isDelegationGoalSafe(trustedFallbackGoal) &&
        this.#backgroundDelegationBridge !== undefined &&
        (this.#isBackgroundDelegationReady?.() ?? true);

      const stoppedAfterStall = () => {
        withdrawDone(collector);
        if (memoryTurn && this.#memory) {
          this.#memory.endTurn(memoryTurn, "stopped");
        }
        return {
          turnId,
          ok: false,
          status: "cancelled" as const,
          cancelledReason: "user_stop",
          ...(collector.supersededDone ? { supersededDone: true } : {}),
          records: collector.records,
          parseErrors: collector.parseErrors,
        };
      };

      if (canAttemptStuckFallback) {
        const sanitized = buildSanitizedHandoffReceipts(
          collector.actionReceipts,
        );
        const route = classifyStuckFallbackRoute({
          trustedGoal: trustedFallbackGoal,
          ...(observedFrontmostBundleId
            ? { frontmostBundleId: observedFrontmostBundleId }
            : {}),
          ...(observedFrontmostApp
            ? { frontmostApp: observedFrontmostApp }
            : {}),
          hasStatefulBrowserMutations:
            collector.hasStatefulBrowserMutations || sanitized.hasIrreversible,
        });
        const stuckSignal = completedEvent.stuckSignal;
        const res = await this.delegateBackgroundTask({
          goal: trustedFallbackGoal,
          tier: route.tier,
          ...(route.targetAppOrUrl
            ? { targetAppOrUrl: route.targetAppOrUrl }
            : {}),
          rawUserUtterance: text,
          completedReceipts: sanitized.receipts,
          ...(sanitized.sideEffectWarning
            ? { sideEffectWarning: sanitized.sideEffectWarning }
            : {}),
          handoffReason: "stuck_fallback",
          ...(stuckSignal ? { stuckSignal } : {}),
        });
        const supersededByNewerTurn = this.#turnEpoch !== turnEpochAtStart;
        if (this.#queuedVoice?.taskId === turnId) {
          this.#queuedVoice = undefined;
        }
        if (!supersededByNewerTurn && this.#progress?.taskId === turnId) {
          this.#progress.clear();
        }
        if (this.#stopEpoch !== stopEpochAtStart || this.#retiring) {
          return {
            ...stoppedAfterStall(),
            telemetry: {
              turnsUsed: Math.max(1, completedEvent.steps),
              ...(completedEvent.ttftMs !== undefined
                ? { firstOutputMs: completedEvent.ttftMs }
                : {}),
              ...(completedEvent.firstActionMs !== undefined
                ? { ttfaMs: completedEvent.firstActionMs }
                : {}),
              totalMs: completedEvent.totalMs,
              inputTokens: collector.promptTokens,
              inputTokensReported: collector.usageReported,
              ...(collector.usageReported
                ? { cachedInputTokens: collector.cachedTokens }
                : {}),
              outputTokens: collector.completionTokens,
              parseErrorCount: collector.parseErrors.length,
              emptyActionCount: 0,
              validationRetryCount: 0,
            },
          };
        }

        const accepted = Boolean(res.ok && res.accepted !== false);
        const isZhGoal = /[\u4e00-\u9fff]/.test(text);
        const replyText = accepted
          ? isZhGoal
            ? sanitized.receipts.length > 0
              ? `这一步前台遇到卡点，已自动转交 Linger 后台继续执行（已完成 ${String(sanitized.receipts.length)} 步）。`
              : "这一步前台遇到卡点，已自动转交 Linger 后台继续执行。"
            : sanitized.receipts.length > 0
              ? `Foreground hit a snag; handed off to Linger to continue (${String(sanitized.receipts.length)} completed step(s) forwarded).`
              : "Foreground hit a snag; handed off to Linger to continue."
          : res.rejectionCode === "HOST_OFFLINE_OR_UNAUTHENTICATED"
            ? isZhGoal
              ? "请先登录并连接 Linger。"
              : "Please sign in and connect Linger."
            : undefined;

        if (!supersededByNewerTurn) {
          if (
            replyText &&
            this.#server.isClientConnected &&
            !this.#privacyHoldActive
          ) {
            this.#dispatchSay(
              replyText,
              this.#settings.spokenRepliesEnabled &&
                this.#voice.voiceMode !== "xai-live" &&
                (source === "voice"
                  ? this.#voice.voiceMode !== "off" ||
                    Boolean(this.#voice.ttsAdapter)
                  : Boolean(this.#voice.ttsAdapter)),
              true,
            );
          }
          if (accepted) {
            this.#lastError = undefined;
          } else {
            this.#lastError =
              res.error ??
              res.rejectionCode ??
              completedEvent.reason ??
              "stuck";
          }
        }
        if (memoryTurn && this.#memory) {
          this.#memory.endTurn(
            memoryTurn,
            accepted ? "completed" : "incomplete",
            replyText,
          );
        } else if (!this.#privacyHoldActive && !this.#storage) {
          this.#recordInMemorySessionHistory(
            turnId,
            text,
            { ...collector, doneSummary: replyText },
            accepted,
            undefined,
          );
        }
        this.#hostEvents.publish({
          kind: accepted ? "turn.completed" : "turn.failed",
          summary: accepted
            ? "Stuck foreground turn handed off to Linger"
            : "Stuck foreground handoff rejected",
          metadata: {
            turnId,
            ok: accepted,
            mode: effectiveMode,
            handoffReason: "stuck_fallback",
            tier: route.tier,
            ...(stuckSignal ? { stuckSignal } : {}),
            ...(res.handoffId ? { handoffId: res.handoffId } : {}),
            receiptCount: sanitized.receipts.length,
            ...(res.rejectionCode ? { rejectionCode: res.rejectionCode } : {}),
          },
        });
        this.#logger.info("skydive.live.stuck_fallback_delegated", {
          turnId,
          accepted,
          tier: route.tier,
          target: route.targetAppOrUrl,
          stuckSignal,
          receiptCount: sanitized.receipts.length,
          hasIrreversible: sanitized.hasIrreversible,
          handoffId: res.handoffId,
          rejectionCode: res.rejectionCode,
        });
        if (!supersededByNewerTurn) {
          this.#armIdleHibernateIfEligible(
            this.#launcher.visible ? "idle_visible" : "idle_timeout_after_turn",
          );
          this.#emitStatus();
        }
        return {
          turnId,
          ok: accepted,
          status: accepted ? "completed" : "stuck",
          ...(replyText ? { doneSummary: replyText } : {}),
          ...(accepted && res.handoffId
            ? {
                delegated: {
                  handoffId: res.handoffId,
                  tier: route.tier,
                  reason: "stuck_fallback" as const,
                  ...(stuckSignal ? { stuckSignal } : {}),
                  receiptCount: sanitized.receipts.length,
                },
              }
            : {}),
          ...(!accepted
            ? {
                errorCode: res.rejectionCode ?? "stuck_fallback_rejected",
                error:
                  res.error ?? completedEvent.reason ?? "stuck_fallback_failed",
              }
            : {}),
          records: collector.records,
          parseErrors: collector.parseErrors,
          telemetry: {
            turnsUsed: Math.max(1, completedEvent.steps),
            ...(completedEvent.ttftMs !== undefined
              ? { firstOutputMs: completedEvent.ttftMs }
              : {}),
            ...(completedEvent.firstActionMs !== undefined
              ? { ttfaMs: completedEvent.firstActionMs }
              : {}),
            totalMs: completedEvent.totalMs,
            inputTokens: collector.promptTokens,
            inputTokensReported: collector.usageReported,
            ...(collector.usageReported
              ? { cachedInputTokens: collector.cachedTokens }
              : {}),
            outputTokens: collector.completionTokens,
            parseErrorCount: collector.parseErrors.length,
            emptyActionCount: 0,
            validationRetryCount: 0,
          },
        };
      }
      if (
        completedEvent.status === "stuck" &&
        (this.#stopEpoch !== stopEpochAtStart || this.#retiring)
      ) {
        if (this.#queuedVoice?.taskId === turnId) {
          this.#queuedVoice = undefined;
        }
        return stoppedAfterStall();
      }

      let lastBlockedIndex = -1;
      let lastSucceededActionIndex = -1;
      for (let i = 0; i < collector.records.length; i += 1) {
        const r = collector.records[i]!;
        // A preflight NOCA stale-target abort (`target_changed_since_observation`)
        // or an uncertain readback (`effect_unknown`) followed by a clean
        // `completed` turn (where SlowGear visually verified the fresh frame)
        // is already recovered, not an unrecovered command failure.
        if (
          !r.executed &&
          r.verdict.outcome === "block" &&
          r.verdict.reason !== "user_input_superseded_frame" &&
          !(
            completedEvent.status === "completed" &&
            (r.verdict.reason === "target_changed_since_observation" ||
              (r.verdict.reason === "effect_unknown" &&
                r.command.verb === "type"))
          )
        ) {
          lastBlockedIndex = i;
        } else if (r.executed && r.verdict.rule !== "non_acting") {
          lastSucceededActionIndex = i;
        }
      }
      const hasUnrecoveredCommandFailure =
        lastBlockedIndex >= 0 &&
        (completedEvent.status !== "completed" ||
          lastSucceededActionIndex < lastBlockedIndex);
      const ok =
        (completedEvent.status === "completed" ||
          completedEvent.status === "noop") &&
        !hasUnrecoveredCommandFailure;
      const cancelledReason =
        completedEvent.status === "cancelled" ||
        completedEvent.status === "superseded"
          ? (completedEvent.reason ?? completedEvent.status)
          : undefined;
      if (!ok) withdrawDone(collector);
      const humanVerificationPaused =
        completedEvent.status === "stuck" &&
        collector.sawHumanVerificationChallenge &&
        !cancelledReason;
      const effectiveStatus = humanVerificationPaused
        ? "paused"
        : completedEvent.status;
      const errorCode =
        !ok && !humanVerificationPaused && hasUnrecoveredCommandFailure
          ? "command_failed"
          : undefined;
      const error =
        !ok && !humanVerificationPaused
          ? (completedEvent.reason ??
            (hasUnrecoveredCommandFailure
              ? "command_failed"
              : completedEvent.status))
          : undefined;

      if (!ok && error && !cancelledReason && effectiveStatus !== "paused") {
        // The loop already returned the companion to idle. An error label
        // would replace the user's last reply with a runtime diagnostic.
        this.#lastError = error;
      } else if (ok || effectiveStatus === "paused") {
        this.#lastError = undefined;
      }

      if (
        ok &&
        !cancelledReason &&
        collector.replies.length === 0 &&
        collector.doneSummary &&
        collector.doneSummary.trim().length > 0 &&
        collector.doneSummary !== "Done"
      ) {
        if (!this.#privacyHoldActive) {
          this.#memory?.noteReply(collector.doneSummary);
        }
        if (this.#activeTurnAllowSpokenReply) {
          this.#dispatchSay(
            collector.doneSummary,
            this.#settings.spokenRepliesEnabled && !this.#privacyHoldActive,
          );
        }
      } else if (
        cancelledReason === "nack:user_takeover" &&
        !this.#privacyHoldActive &&
        this.#server.isClientConnected &&
        !this.#retiring
      ) {
        // Never silently vanish when user mouse/keyboard input cancels an active turn [WHI-2025].
        const takeoverNotice = /[\u4e00-\u9fff]/.test(text)
          ? "已暂停（检测到键鼠操作），需要继续请随时告诉我。"
          : "Paused — you took control of the mouse/keyboard.";
        this.#server.sendJson("say", {
          text: takeoverNotice,
          speak: false,
        });
      } else if (
        humanVerificationPaused &&
        collector.replies.length === 0 &&
        !this.#privacyHoldActive &&
        this.#server.isClientConnected &&
        !this.#retiring
      ) {
        const challengeNotice =
          collector.lastChallengeUserReply &&
          collector.lastChallengeUserReply.length > 0
            ? collector.lastChallengeUserReply
            : /[\u4e00-\u9fff]/.test(text)
              ? "检测到页面人机验证，请你在当前屏幕上手动完成验证。"
              : "Human verification detected on screen. Please complete it manually.";
        this.#dispatchSay(
          challengeNotice,
          this.#settings.spokenRepliesEnabled &&
            this.#voice.voiceMode !== "xai-live" &&
            (source === "voice"
              ? this.#voice.voiceMode !== "off" ||
                Boolean(this.#voice.ttsAdapter)
              : Boolean(this.#voice.ttsAdapter)),
          true,
        );
      } else if (
        !ok &&
        !cancelledReason &&
        !humanVerificationPaused &&
        collector.replies.length === 0 &&
        this.#stopEpoch === stopEpochAtStart &&
        !this.#privacyHoldActive &&
        this.#server.isClientConnected &&
        !this.#retiring
      ) {
        const isZh = /[\u4e00-\u9fff]/.test(text);
        let terminalNotice: string | undefined;
        if (effectiveStatus === "stuck") {
          terminalNotice = isZh
            ? "刚刚这一步没能准确定位或完成，请确认目标位置后再试。"
            : "I couldn't complete that step. Please check the target and try again.";
        } else if (
          effectiveStatus === "failed" &&
          completedEvent.reason === "type_effect_unknown"
        ) {
          terminalNotice = isZh
            ? "未能确认文字已成功输入，请检查当前输入框后再试。"
            : "I couldn't confirm the text was entered. Please check the input field and try again.";
        } else if (
          effectiveStatus === "paused" &&
          (completedEvent.reason === "stale_context" ||
            completedEvent.reason === "repeated_roi")
        ) {
          terminalNotice = isZh
            ? "画面状态发生了变化，已暂停本次操作，需要继续请告诉我。"
            : "The screen changed before I could verify that step, so I paused. Let me know if you want me to try again.";
        } else if (effectiveStatus === "max_steps") {
          terminalNotice = isZh
            ? "已达到单次操作步数上限，需要继续请告诉我。"
            : "Reached the step limit for this turn. Let me know if you want me to continue.";
        }
        if (terminalNotice) {
          this.#dispatchSay(
            terminalNotice,
            this.#settings.spokenRepliesEnabled &&
              this.#voice.voiceMode !== "xai-live" &&
              (source === "voice"
                ? this.#voice.voiceMode !== "off" ||
                  Boolean(this.#voice.ttsAdapter)
                : Boolean(this.#voice.ttsAdapter)),
            true,
          );
        }
      }

      if (
        !ok &&
        !cancelledReason &&
        !humanVerificationPaused &&
        this.#stopEpoch === stopEpochAtStart &&
        this.#turnEpoch === turnEpochAtStart &&
        !this.#privacyHoldActive &&
        !this.#screenSuspended &&
        !this.#composition.secureInput &&
        !this.#retiring &&
        this.#server.isClientConnected
      ) {
        const notice = interruptionNotice(completedEvent, text);
        if (notice)
          this.#dispatchSay(notice, this.#activeTurnAllowSpokenReply, true);
      }

      if (memoryTurn && this.#memory) {
        const outcome =
          cancelledReason === "nack:user_takeover"
            ? "paused_by_user"
            : cancelledReason === "shutdown"
              ? "appQuit"
              : cancelledReason
                ? "stopped"
                : ok
                  ? "completed"
                  : "incomplete";
        this.#memory.endTurn(memoryTurn, outcome, collector.doneSummary);
      } else if (!this.#privacyHoldActive && !this.#storage) {
        this.#recordInMemorySessionHistory(
          turnId,
          text,
          collector,
          ok,
          cancelledReason,
        );
      }

      this.#hostEvents.publish({
        kind: ok ? "turn.completed" : "turn.failed",
        summary: ok ? "Turn completed" : "Turn failed",
        metadata: {
          turnId,
          ok,
          mode: effectiveMode,
          actionsExecuted: collector.records.filter((r) => r.executed).length,
          ...(cancelledReason ? { cancelledReason } : {}),
        },
      });

      const result: LiveHostTurnResult = {
        turnId,
        ok,
        status: effectiveStatus,
        ...(collector.supersededDone ? { supersededDone: true } : {}),
        ...(collector.doneSummary !== undefined
          ? { doneSummary: collector.doneSummary }
          : {}),
        ...(cancelledReason !== undefined ? { cancelledReason } : {}),
        ...(errorCode !== undefined ? { errorCode } : {}),
        ...(error !== undefined ? { error } : {}),
        records: collector.records,
        parseErrors: collector.parseErrors,
        telemetry: {
          turnsUsed: Math.max(1, completedEvent.steps),
          ...(completedEvent.ttftMs !== undefined
            ? { firstOutputMs: completedEvent.ttftMs }
            : {}),
          ...(completedEvent.firstActionMs !== undefined
            ? { ttfaMs: completedEvent.firstActionMs }
            : {}),
          totalMs: completedEvent.totalMs,
          inputTokens: collector.promptTokens,
          inputTokensReported: collector.usageReported,
          ...(collector.usageReported
            ? { cachedInputTokens: collector.cachedTokens }
            : {}),
          outputTokens: collector.completionTokens,
          parseErrorCount: collector.parseErrors.length,
          emptyActionCount: 0,
          validationRetryCount: 0,
        },
      };

      this.#logger.info("skydive.turn_finished", {
        ok,
        cancelled: cancelledReason !== undefined,
        turns: completedEvent.steps,
        first_delta_ms: completedEvent.ttftMs,
        first_action_ms: completedEvent.firstActionMs,
        total_ms: completedEvent.totalMs,
        cache_hit_ratio: completedEvent.cacheHitRatio,
        full_duplex: this.getFullDuplexRuntimeSnapshot(),
      });

      this.#armIdleHibernateIfEligible(
        this.#launcher.visible ? "idle_visible" : "idle_timeout_after_turn",
      );
      this.#emitStatus();
      const queued = this.#queuedVoice;
      if (queued && queued.taskId === turnId) {
        if (
          ok &&
          result.status === "completed" &&
          this.#progress?.status === "completed"
        ) {
          queued.ready = true;
          this.#drainQueuedVoice();
        } else {
          this.#queuedVoice = undefined;
        }
      }
      return result;
    } finally {
      releaseHandoffToken();
    }
  }

  #wireLoopEvents(): void {
    this.#loop.on((event: LiveLoopEvent) => {
      if (
        this.#progress &&
        !this.#privacyHoldActive &&
        !this.#screenSuspended &&
        !this.#composition.secureInput
      ) {
        this.#progress.observe(event, this.#clock());
      }
      switch (event.type) {
        case "state": {
          this.#frameStore.setIdleMode(event.state === "idle");
          if (event.state === "running") {
            this.#buddyState = "working";
            this.#launcher.working = true;
          } else if (event.state === "idle") {
            this.#buddyState = "idle";
            this.#launcher.working = false;
            if (this.#server.isClientConnected && !this.#retiring) {
              this.#server.sendJson("computer.label.updated", {
                state: "idle",
                label: "Ready",
              });
            }
          }
          this.#emitStatus();
          break;
        }

        case "task.started": {
          if (event.kind === "task" && this.#pendingCollector) {
            this.#activeCollectors.set(event.taskId, this.#pendingCollector);
            this.#currentCollectorTaskId = event.taskId;
            this.#pendingCollector = undefined;
          }
          if (event.kind === "task" && this.#server.isClientConnected) {
            const pinnedSeq = this.#frameStore.latest()?.companionSeq;
            this.#server.sendJson("computer.label.updated", {
              state: "thinking",
              label: "Thinking...",
              ...(pinnedSeq !== undefined && pinnedSeq > 0
                ? { frame_seq: pinnedSeq }
                : {}),
            });
          }
          break;
        }

        case "fast_step": {
          const col = this.#activeCollectors.get(event.taskId);
          if (col) {
            // A later step can supersede a completion without a Slow rejection
            // (for example, when new speech interrupts review). Commands for
            // this step have already been dispatched, including any new done.
            if (col.doneStep !== undefined && event.step > col.doneStep)
              withdrawDone(col);
            col.stepCount = Math.max(col.stepCount, event.step);
            if (col.ttftMs === undefined && event.ttftMs !== undefined) {
              col.ttftMs = event.ttftMs;
            }
            if (event.usage) {
              col.usageReported = true;
              col.promptTokens += event.usage.promptTokens;
              col.completionTokens += event.usage.completionTokens;
              col.cachedTokens += event.usage.cachedTokens ?? 0;
            }
          }
          break;
        }

        case "slow_decision": {
          const col = this.#activeCollectors.get(event.taskId);
          if (col) {
            if (!event.decision.taskCompleted) withdrawDone(col);
            const reply = event.decision.userReply?.trim();
            const combined = `${event.decision.nextActionPlan ?? ""} ${reply ?? ""}`;
            const mentionsChallenge =
              HUMAN_VERIFICATION_OR_CAPTCHA_RE.test(combined);
            if (mentionsChallenge) {
              col.sawHumanVerificationChallenge = true;
              col.lastChallengeUserReply =
                reply && reply.length > 0 ? reply : undefined;
            } else if (
              event.decision.progressMade === true &&
              event.decision.stuck !== true
            ) {
              col.sawHumanVerificationChallenge = false;
              col.lastChallengeUserReply = undefined;
            }
          }
          break;
        }

        case "command.dispatched": {
          const col = this.#activeCollectors.get(event.taskId);
          if (col && event.command.verb === "done") {
            const summary =
              typeof event.command.args.summary === "string"
                ? event.command.args.summary
                : "Done";
            if (summary.trim()) {
              col.doneSummary = summary;
              col.doneStep = event.step;
              delete col.supersededDone;
            } else {
              withdrawDone(col);
            }
            col.records.push({
              cmdId: randomUUID(),
              command: mapLiveCommandToParsed(event.command),
              verdict: {
                outcome: "allow",
                risk: 0,
                rule: "non_acting",
                reason: "done",
              },
              executed: true,
            });
          }
          break;
        }

        case "command.result": {
          if (event.result.notDispatched) break;
          if (event.result.landing) {
            const settledSeq = event.result.settledFrameSeq;
            const minFrameSeq =
              settledSeq !== undefined && settledSeq > 0
                ? settledSeq
                : this.#lastIngestedCompanionSeq >= 0
                  ? this.#lastIngestedCompanionSeq + 1
                  : undefined;
            this.#lastPointerLanding = {
              point: [event.result.landing[0], event.result.landing[1]],
              ...(minFrameSeq !== undefined ? { minFrameSeq } : {}),
              ...(event.result.completedMonotonicMs !== undefined
                ? { completedMonotonicMs: event.result.completedMonotonicMs }
                : {}),
            };
          }
          const col = this.#activeCollectors.get(event.taskId);
          if (col) {
            const cmd = event.result.command;
            if (cmd.kind === "reply" && typeof cmd.args.text === "string") {
              col.replies.push(cmd.args.text);
              if (
                event.result.ok &&
                (cmd.verb === "answer" ||
                  cmd.verb === "ask" ||
                  cmd.verb === "refuse") &&
                cmd.args.text.trim().length > 0
              ) {
                col.doneSummary = cmd.args.text.trim();
                col.doneStep = col.stepCount + 1;
                delete col.supersededDone;
              }
            }
            const isPreempted =
              typeof event.result.error === "string" &&
              event.result.error.startsWith("preempted:");
            const gateVerdict = event.result.verdict;
            const latestMeta = this.#executor.latestFrameMeta;
            const frontmostBundleId =
              latestMeta?.frontmost_bundle_id ??
              this.#composition.frontmostBundleId;
            const frontmostApp =
              latestMeta?.frontmost_app ??
              this.#frameStore.latest()?.frontmostApp;
            if (frontmostBundleId) {
              col.lastFrontmostBundleId = frontmostBundleId;
            }
            if (frontmostApp) {
              col.lastFrontmostApp = frontmostApp;
            }
            if (
              latestMeta?.secure_input === true ||
              this.#composition.secureInput ||
              isProtectedBundleId(frontmostBundleId) ||
              isProtectedBundleId(latestMeta?.capture_bundle_id) ||
              (frontmostApp !== undefined &&
                isProtectedOpenTarget(frontmostApp))
            ) {
              col.touchedProtectedSurface = true;
            }
            if (cmd.kind === "gui" && !isPreempted) {
              col.actionReceipts.push({
                step: Math.max(1, col.stepCount),
                verb: cmd.verb,
                kind: cmd.kind,
                args: cmd.args,
                ok: event.result.ok,
                ...(event.result.preempted ? { preempted: true } : {}),
                ...(event.result.error ? { error: event.result.error } : {}),
                timestampMs: event.result.finishedAt,
                ...(frontmostApp ? { frontmostApp } : {}),
                ...(gateVerdict?.outcome
                  ? { verdictOutcome: gateVerdict.outcome }
                  : {}),
                ...(gateVerdict?.rule ? { verdictRule: gateVerdict.rule } : {}),
              });
              if (
                (event.result.ok ||
                  isUncertainActionError(event.result.error)) &&
                isKnownBrowserSurface({
                  ...(frontmostBundleId ? { frontmostBundleId } : {}),
                  ...(frontmostApp ? { frontmostApp } : {}),
                }) &&
                cmd.verb !== "open_url" &&
                cmd.verb !== "open_app" &&
                cmd.verb !== "move" &&
                cmd.verb !== "scroll"
              ) {
                col.hasStatefulBrowserMutations = true;
              }
            }
            const isDryRunPreview =
              gateVerdict === undefined &&
              this.#settings.mode === "dry-run" &&
              cmd.kind === "gui" &&
              (cmd.verb === "press" || cmd.verb === "hotkey") &&
              String(cmd.args.keys ?? cmd.args.key ?? "")
                .toLowerCase()
                .includes("delete");
            col.records.push({
              cmdId: randomUUID(),
              command: mapLiveCommandToParsed(cmd),
              verdict:
                gateVerdict && !isPreempted
                  ? {
                      ...gateVerdict,
                      outcome: !event.result.ok
                        ? "block"
                        : gateVerdict.outcome === "confirm"
                          ? "allow"
                          : gateVerdict.outcome,
                      reason: event.result.ok
                        ? gateVerdict.reason
                        : (event.result.error ?? gateVerdict.reason),
                    }
                  : {
                      outcome: !event.result.ok
                        ? "block"
                        : isDryRunPreview
                          ? "would_confirm"
                          : "allow",
                      risk: 0,
                      rule:
                        cmd.kind === "gui"
                          ? "rule4_fast_decider"
                          : "non_acting",
                      reason: isPreempted
                        ? event.result.error!
                        : event.result.ok
                          ? "executed"
                          : (event.result.error ?? "failed"),
                    },
              executed: event.result.ok && !isPreempted,
            });
          }
          break;
        }

        case "parse_error": {
          const col = this.#activeCollectors.get(event.taskId);
          if (col) {
            col.parseErrors.push({
              line: event.error.raw,
              code: event.error.reason,
              error: event.error.reason,
            });
          }
          break;
        }

        case "task.completed": {
          if (this.#currentCollectorTaskId === event.taskId) {
            this.#currentCollectorTaskId = undefined;
          }
          break;
        }

        default:
          break;
      }
    });
  }

  #wireServerEvents(): void {
    this.#server.on("authenticated", (auth: AuthData) => {
      if (this.#retiring) {
        this.#server.sendJson("session.stop", { reason: "shutdown" });
        return;
      }
      this.#companionConnected = true;
      this.#captureFramesClosed = false;
      this.#lastIngestedCompanionSeq = -1;
      this.#rejectedCaptureThrough = -1;
      this.#lastPointerLanding = undefined;
      this.#frameStore.resetPreflightProbe();
      this.#companionCapabilities = new Set(auth.capabilities ?? []);
      const capabilities = [...DEFAULT_HOST_CAPABILITIES];
      if (
        this.#targetOs === "macos" &&
        this.#params.macosAxOnDemand &&
        this.#companionCapabilities.has("ax_revision_v1") &&
        this.#companionCapabilities.has("ax_on_demand_v1")
      ) {
        capabilities.push("ax_on_demand_v1");
      }
      if (
        this.#targetOs === "macos" &&
        this.#companionCapabilities.has("visual_primitive_v1")
      ) {
        capabilities.push("visual_primitive_v1");
      }
      this.#negotiatedCapabilities = negotiateSkydiveCapabilities(
        capabilities,
        auth.capabilities,
        capabilities.includes("visual_primitive_v1")
          ? DEFAULT_VISUAL_PRIMITIVE_PROFILE
          : undefined,
        auth.visual_primitives,
      );
      this.#loop.setVisualPrimitives(
        this.#negotiatedCapabilities.visualPrimitives,
      );
      this.#companionMicState = "off";
      this.#companionPlaybackGen = 0;
      this.#companionAecFullDuplex = false;
      this.#capturePowerEpoch += 1;
      this.#lastCompanionCaptureGeneration = -1;
      this.#minimumWakeFrameGen = 0;
      this.#flushCaptureStateWaiters(undefined);
      this.#companionCaptureState = undefined;
      this.#capturePowerState = "active";
      this.#clearIdleHibernateTimer();
      this.#clearPlaybackEchoState();
      this.#audioOutputRoute = "speaker";
      this.#cancelIntent(true);
      this.#sessionId = randomUUID();
      this.#loop.setSessionId(this.#sessionId);
      this.#scheduler.registerForegroundLoop(this.#sessionId, this.#loop);
      if (
        this.#companionCapabilities.has("mic_control") ||
        this.#companionCapabilities.has("voice.host_mic_reservation")
      ) {
        this.#nativeMicOwners.add(this.#sessionId);
      }
      this.#launcher = { visible: false, working: false, returning: false };
      this.#lastError = undefined;
      this.#speechHoldEpoch = 0;
      this.#speechHeld = false;
      this.#nativeComputerHeld = false;
      this.#pendingSpeechSeq = undefined;
      this.#frameStore.setNativeSelfExcluded(
        this.#targetOs === "macos" ||
          this.#companionCapabilities.has("hud.capture_excluded"),
      );

      this.#server.sendJson("session.created", {
        session_id: this.#sessionId,
        host_mic_reservation_id: this.#hostMic?.id,
        exclusion_epoch: this.#exclusionEpoch,
        mode: this.#settings.mode,
        launcher_shortcut: this.#settings.launcherShortcut,
        protocol_version: SKYDIVE_PROTOCOL_VERSION,
        protocol_minor: SKYDIVE_PROTOCOL_MINOR_VERSION,
        visible: false,
        voice_input_enabled: this.#voiceInputEnabled?.(),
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
            ...capabilities,
          ]),
        ],
        negotiated_capabilities: this.#negotiatedCapabilities.negotiated,
        ...(this.#negotiatedCapabilities.visualPrimitives
          ? { visual_primitives: this.#negotiatedCapabilities.visualPrimitives }
          : {}),
        protected_bundle_ids: PROTECTED_MAC_BUNDLE_IDS,
        frame_rate: this.#settings.displayFrameRate,
        shows_cursor: this.#settings.compositeVideoCursor,
        single_display: true,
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
        this.#sendLeaseSnapshotToCompanion(
          currentLease.owner,
          currentLease.leaseId,
          currentLease.epoch,
          currentLease.expiresAtWallMs,
        );
      }
      this.#server.sendJson("permissions.get", {});

      if (this.#negotiatedCapabilities.supportsCaptureIdleHibernate) {
        if (
          this.#windowShareCaptureActive &&
          !this.#launcher.visible &&
          !this.isRunning
        ) {
          void this.drainAndHibernateCapture("window_share_active");
        } else if (
          this.#idleCaptureHibernateMs > 0 &&
          !this.#launcher.visible &&
          !this.isRunning
        ) {
          void this.drainAndHibernateCapture("idle_boot");
        } else {
          this.#server.sendJson("capture.power", {
            state: "active",
            reason: "session_authenticated",
          });
          if (this.#launcher.visible && !this.isRunning) {
            this.#armIdleHibernateIfEligible("idle_visible");
          }
        }
      }

      this.emit("companionAuthenticated", auth);
      this.#emitStatus();
    });

    this.#server.on("disconnected", () => {
      this.#hostMic?.finish?.(false);
      this.#companionConnected = false;
      this.#companionReportedPermissions = false;
      this.#companionCapabilities.clear();
      this.#negotiatedCapabilities = negotiateSkydiveCapabilities(
        DEFAULT_HOST_CAPABILITIES,
        [],
      );
      this.#loop.setVisualPrimitives(undefined);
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
      this.#speechHoldEpoch = 0;
      this.#speechHeld = false;
      this.#nativeComputerHeld = false;
      this.#pendingSpeechSeq = undefined;
      this.#cancelIntent(true);
      this.#releaseSpeechHold("discard");
      this.#abortStreamingTts();
      this.#voice.resetSession();
      void this.#loop.stop("companion_disconnected");
      this.#executor.onDisconnected();
      this.#composition.reset();
      this.#frameRing.clearSensitive();
      this.#emitStatus();
    });

    this.#server.on("message", (msg: CompanionToHostMessage) => {
      if (this.#retiring && msg.type !== "computer.command.results") return;
      this.#handleCompanionMessage(msg);
    });

    this.#server.on("binary", (frame: SkydiveBinaryFrame) => {
      if (!this.#retiring) this.#handleBinaryFrame(frame);
    });
  }

  #handleBinaryFrame(frame: SkydiveBinaryFrame): void {
    if (
      frame.kind !== BINARY_KIND_MIC_PCM16 &&
      !this.#acceptsCapturePart(frame.seq)
    ) {
      return;
    }
    if (this.#screenSuspended && frame.kind !== BINARY_KIND_MIC_PCM16) return;

    if (frame.kind === BINARY_KIND_JPEG) {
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
        this.#ingestCompleteCompanionFrame(completed);
      }
      this.emit("frame", frame);
    } else if (frame.kind === BINARY_KIND_ROI_JPEG) {
      if (this.#privacyHoldActive) return;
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
      if (
        this.#companionMicState === "listening" &&
        this.#voice.isHandsFree &&
        !this.#voice.isRecording &&
        this.#resolvedVoiceSttMode() === "server"
      ) {
        this.#voice.handleAudioStart(24_000);
      }
      this.#voice.handleMicPcm16(frame.payload, frame.seq);
      this.emit("micAudio", frame);
    }
  }

  #handleCompanionMessage(msg: CompanionToHostMessage): void {
    switch (msg.type) {
      case "media.frame.meta": {
        if (this.#screenSuspended || this.#captureFramesClosed) return;
        if (msg.data.frame_gen < this.#minimumWakeFrameGen) {
          this.#rejectCapture(msg.data.seq);
          return;
        }
        if (
          (this.#exclusionEpoch ||
            this.#excludedWindowIds.length ||
            msg.data.exclusion_epoch !== undefined) &&
          msg.data.exclusion_epoch !== this.#exclusionEpoch
        ) {
          this.#rejectCapture(msg.data.seq);
          return;
        }

        if (msg.data.peek_static === true) {
          this.#executor.onFrameMeta(msg.data);
          this.#frameRing.pushMeta(msg.data, msg.ts);

          const completed = this.#frameRing.latestComplete(
            (f) => f.seq === msg.data.seq,
          );
          if (completed) {
            this.#ingestCompleteCompanionFrame(completed);
          }
          break;
        }

        const isPrivacyProtected =
          Boolean(msg.data.secure_input) ||
          isProtectedBundleId(msg.data.frontmost_bundle_id) ||
          isProtectedBundleId(msg.data.capture_bundle_id);

        // A cached image can get a new sequence but keep its original
        // timestamp. It must not advance the input target or lift a hold.
        if (isPrivacyProtected)
          this.#updatePrivacyState(true, Boolean(msg.data.secure_input));
        // A crop only answers an inspect request. It cannot clear a privacy hold.
        const crop =
          msg.data.roi_native_1x === true || msg.data.roi_rect !== undefined;
        if (
          (crop && this.#privacyHoldActive) ||
          this.#isStaleCapture(msg.data)
        ) {
          this.#rejectCapture(msg.data.seq);
          this.#frameRing.recordDrop("seq_stale");
          this.#executor.invalidateAx();
          this.#frameRing.invalidateAx();
          break;
        }
        const { ignoredStaleGeneration } = this.#composition.updateFromMeta(
          msg.data,
        );
        if (ignoredStaleGeneration) {
          this.#rejectCapture(msg.data.seq);
          break;
        }
        if (!isPrivacyProtected) this.#updatePrivacyState(false, false);

        this.#executor.onFrameMeta(msg.data);
        this.#frameRing.pushMeta(msg.data, msg.ts);

        const completed = this.#frameRing.latestComplete(
          (f) => f.seq === msg.data.seq,
        );
        if (completed) {
          this.#ingestCompleteCompanionFrame(completed);
        }
        break;
      }

      case "ax.verified":
      case "ax.invalidated":
      case "ax.unchanged":
      case "ax.elements": {
        if (
          this.#privacyHoldActive ||
          this.#screenSuspended ||
          this.#captureFramesClosed ||
          (msg.type !== "ax.invalidated" &&
            !this.#acceptsCapturePart(msg.data.frame_seq, true))
        ) {
          if (msg.type === "ax.elements") this.#executor.rejectTable(msg.data);
          return;
        }
        if (
          (this.#composition.capturePid !== undefined &&
            msg.data.target_pid !== this.#composition.capturePid) ||
          isProtectedBundleId(msg.data.target_bundle_id) ||
          isProtectedBundleId(this.#composition.frontmostBundleId) ||
          this.#composition.secureInput
        ) {
          if (msg.type === "ax.elements") this.#executor.rejectTable(msg.data);
          return;
        }
        const revisions =
          this.#negotiatedCapabilities.negotiated.includes("ax_revision_v1");
        if (msg.type === "ax.verified") {
          if (this.#usesOnDemandAx()) break;
          if (revisions && this.#observations.verify(msg.data)) {
            this.#metrics.recordObservation("axVerified");
            this.#executor.onAxVerified(msg.data);
          }
          break;
        }
        if (msg.type === "ax.invalidated") {
          if (
            revisions &&
            this.#observations.invalidate(
              msg.data,
              this.#executor.latestAxElements ?? this.#frameRing.latestAx,
            )
          ) {
            this.#metrics.recordObservation("axInvalidated");
            this.#frameRing.invalidateAx();
            this.#executor.invalidateAx();
          }
          break;
        }
        if (msg.type === "ax.unchanged") {
          if (this.#usesOnDemandAx()) break;
          if (
            this.#negotiatedCapabilities.negotiated.includes("ax.unchanged_v1")
          ) {
            this.#executor.onAxUnchanged(msg.data);
          }
          break;
        }
        if (this.#usesOnDemandAx() && !this.#executor.expectsTable(msg.data)) {
          this.#metrics.recordObservation("axLateTables");
          break;
        }
        if (
          msg.data.frame_seq < (this.#frameRing.latestAx?.frame_seq ?? 0) ||
          (revisions && !this.#observations.recordAx(msg.data))
        ) {
          this.#executor.rejectTable(msg.data);
          break;
        }
        this.#metrics.recordObservation("axScans");
        const sanitizedAx = this.#frameRing.setAxElements(msg.data);
        this.#executor.onAxElements(sanitizedAx);
        break;
      }

      case "computer.command.results": {
        const code = msg.data.code ?? msg.data.error;
        if (code !== "effect_unknown" && code !== "command_result_timeout") {
          this.#memory?.acknowledge(
            msg.data.cmd_id,
            msg.data.ok &&
              msg.data.status !== "error" &&
              msg.data.status !== "skipped",
          );
        }
        this.#executor.onCommandResult(msg.data);
        if (code === "secure_input") {
          this.#updatePrivacyState(true, true);
        } else if (code === "protected_app") {
          this.#updatePrivacyState(true, false);
          void this.#loop.stop("nack:protected_app");
        }
        this.emit("commandResult", msg.data);
        break;
      }

      case "computer.input.nack": {
        this.#logger.warn("skydive.live.input_nack", {
          reason: msg.data.reason,
          scope: msg.data.scope,
          held_count: msg.data.held_released.length,
        });
        if (msg.data.cmd_id) {
          this.#memory?.acknowledge(msg.data.cmd_id, false);
        }
        this.#executor.onInputNack(msg.data);

        if (
          msg.data.reason === "stale_lease_epoch" &&
          msg.data.cmd_id !== undefined
        ) {
          // CompanionExecutor handles single lease re-acquire + resend when in flight (§12);
          // late per-command NACKs arriving after receipt timeout must not kill the active task
          // or abort a newly starting voice turn.
          this.emit("inputNack", msg.data);
          break;
        }

        if (msg.data.reason === "stale_display_frame") {
          // CompanionExecutor refreshes via computer.inspect.request and retries once (§20.3).
          this.emit("inputNack", msg.data);
          break;
        }

        this.#cancelVoiceWork();
        this.#cancelEarlyApp();
        this.#answerRequest?.abort();
        this.#answerRequest = undefined;
        if (this.#intentRequest) {
          this.#cancelIntent();
          this.#releaseSpeechHold("discard");
        }

        if (msg.data.reason === "secure_input") {
          this.#updatePrivacyState(true, true);
        } else if (msg.data.reason === "protected_app") {
          this.#updatePrivacyState(true, false);
          void this.#loop.stop("nack:protected_app");
        } else if (msg.data.reason === "tcc_denied") {
          this.#notifyPermissionBlocked(
            {
              missing: ["accessibility"],
              relaunchRequired: false,
              mode: this.#settings.mode,
              source: "voice",
              permissions: this.#permissions,
            },
            { showReplyBubble: true },
          );
          void this.#loop.stop("nack:tcc_denied");
        } else if (msg.data.reason === "user_stop") {
          // Single-Escape task-level interrupt: stops active turn, cloud realtime
          // speech/actions, prefetches & TTS while preserving hands-free voice
          // listening (`escPaused` stays false).
          this.#directActionAbort?.abort();
          this.#releaseSpeechHold();
          this.#clearPlaybackEchoState();
          this.#abortStreamingTts();
          this.#voice.cancelActiveSpeech();
          this.#triggerRouter.onStop();
          void this.#loop.stop("user_esc");
        } else if (msg.data.reason === "escape_killswitch") {
          this.stopSession("escape_killswitch", {
            globalBrakeReason: "double_escape",
          });
        } else {
          const wasIdle =
            !this.isRunning &&
            !this.#loop.hasActiveTask &&
            this.#loop.state === "idle" &&
            this.#activeDirectActionCount === 0;
          void this.#loop.stop(`nack:${msg.data.reason}`);
          if (msg.data.reason === "user_takeover" && wasIdle) {
            // Break any Companion/Host state desync where Companion is stranded in `.working`
            // while Host is already idle (prevents repeated `user_takeover` NACK storms) [WHI-2025].
            this.#resetOrphanWorkingStateIfIdle("nack_idle_resync", true);
          }
        }
        this.emit("inputNack", msg.data);
        break;
      }

      case "launcher.state": {
        const wasVisible = this.#launcher.visible;
        if (this.#launcher.visible && !msg.data.visible) {
          this.emit("openCancelled");
          this.#releaseSpeechHold();
          void this.#voice.handleAudioEnd(false);
        }
        this.#buddyState = msg.data.state;
        this.#settingsReady = msg.data.settings_ready;
        this.#launcher = {
          working: msg.data.working,
          visible: msg.data.visible,
          returning: msg.data.returning === true && !msg.data.visible,
        };
        if ((!wasVisible && msg.data.visible) || msg.data.working) {
          this.wakeCapture("companion_capsule_visible");
          if (
            !wasVisible &&
            msg.data.visible &&
            !this.#screenSuspended &&
            (this.#frameStore.latest() === undefined ||
              this.#clock() - (this.#frameStore.latest()?.ts ?? 0) > 1_000)
          ) {
            this.#requestImmediateCompanionFrame("companion_capsule_visible");
          }
          if (!wasVisible && msg.data.visible) {
            this.#voice.prewarmRealtimeSession();
          }
        } else if (wasVisible && !msg.data.visible && !this.isRunning) {
          void this.drainAndHibernateCapture("companion_capsule_hidden");
        }
        if (!msg.data.working && !this.isRunning) {
          this.#armIdleHibernateIfEligible(
            msg.data.visible ? "idle_visible" : "idle_timeout",
          );
        }
        this.#emitStatus();
        break;
      }

      case "capture.state": {
        if (msg.data.generation < this.#lastCompanionCaptureGeneration) {
          break;
        }
        const refresh =
          msg.data.state === "active" && msg.data.reason === "wake_refresh";
        // A duplicate refresh within one power generation must not fence
        // out the first valid frame. A new power transition always invalidates.
        if (
          refresh &&
          msg.data.generation === this.#lastCompanionCaptureGeneration &&
          msg.data.frame_gen !== undefined &&
          this.#minimumWakeFrameGen > 0 &&
          msg.data.frame_gen <= this.#minimumWakeFrameGen
        )
          break;
        this.#lastCompanionCaptureGeneration = msg.data.generation;
        this.#companionCaptureState = msg.data;
        if (refresh) {
          // The native stream may still exist, but its pre-sleep observations
          // cannot authorize an action, even if the next JPEG is identical.
          // Native bumps frame_gen before sending this control message. An
          // older video unit can still be in flight on the socket.
          this.#minimumWakeFrameGen = Math.max(
            this.#minimumWakeFrameGen,
            (this.#executor.latestFrameMeta?.frame_gen ?? 0) + 1,
            msg.data.frame_gen ?? 0,
          );
          this.#needsPostWakeInspect = true;
          this.#directActionAbort?.abort();
          this.#loop.invalidateCapture();
          this.#executor.invalidateCapture();
          this.#frameRing.clearSensitive();
          this.#frameStore.reset();
          this.#composition.reset();
          this.#lastPointerLanding = undefined;
        }
        if (msg.data.state === "hibernated" || msg.data.state === "draining") {
          this.#needsPostWakeInspect = true;
        }
        if (
          msg.data.state === "hibernated" ||
          (msg.data.state === "active" &&
            msg.data.reason === "hibernate_refused")
        ) {
          this.#flushCaptureStateWaiters(msg.data);
        }
        this.emit("captureState", msg.data);
        break;
      }

      case "privacy.suppressed": {
        this.#updatePrivacyState(msg.data.active, msg.data.active);
        this.emit("privacySuppressed", msg.data);
        break;
      }

      case "permissions.status":
      case "permissions.request": {
        const { text_only_safe: _textOnlySafe, ...status } = msg.data;
        const lostScreen =
          status.screen_recording !== "granted" &&
          (this.#permissions.screen_recording === "granted" ||
            this.#frameRing.latestComplete() !== undefined);
        this.#companionReportedPermissions = true;
        this.#permissions = status;
        this.#screenSuspended = status.screen_recording !== "granted";
        if (this.#screenSuspended) this.#frameRing.clearSensitive();
        if (!this.#screenSuspended && this.#lastError?.endsWith("_denied")) {
          const remaining = this.#evaluatePermissionBlock({
            text: "",
            mode: this.#settings.mode,
            source: "open",
          });
          if (!remaining) {
            this.#lastError = undefined;
          }
        }
        if (lostScreen) {
          this.#cancelIntent(true);
          this.#releaseSpeechHold("discard");
          void this.#loop.stop("screen_permission_revoked");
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
          if (session === this.#sessionId && this.#companionConnected) {
            this.#sendSettings(msg.data.request_id, result);
          }
        });
        break;
      }

      case "input.audio.start": {
        if (this.#micSuppressed()) break;
        if (msg.data.until_release === true) {
          this.#triggerRouter.setUserSpeaking(true);
        }
        this.#voice.handleAudioStart(
          msg.data.sample_rate,
          msg.data.until_release,
        );
        break;
      }

      case "input.audio.end": {
        if (!msg.data.commit) {
          this.#cancelEarlyApp();
          this.#releaseSpeechHold();
          void this.#voice.handleAudioEnd(false);
          break;
        }
        if (this.#micSuppressed()) break;
        if (!this.#voice.isVadActive) {
          this.#speechActiveStartedAtMs = undefined;
        }
        this.#triggerRouter.setUserSpeaking(false);
        this.#triggerRouter.setAsrInFlight(true);
        void this.#voice.handleAudioEnd(msg.data.commit).finally(() => {
          this.#triggerRouter.setAsrInFlight(false);
          this.#loop.softPause(false);
          if (!this.#voice.isVadActive && !this.#voice.hasInFlightStt) {
            this.#releaseSpeechHold();
          }
        });
        break;
      }

      case "voice.speech_onset": {
        if (this.#micSuppressed() || this.#isSpeakerEchoGated()) {
          if (this.#speechHeld) {
            this.#pendingSpeechSeq = msg.data.seq;
            this.#releaseSpeechHold();
          } else {
            this.#acknowledgeCompanionHoldRelease(msg.data.seq);
          }
          break;
        }
        if (
          this.#resolvedVoiceSttMode() === "server" &&
          this.#voice.isHandsFree
        ) {
          // In server hands-free mode, host-side Silero VAD is the sole speech
          // authority; acknowledge & release any legacy companion speech_hold_v2
          // lock without desyncing an active TS-side #speechHoldEpoch / capEpoch.
          this.#acknowledgeCompanionHoldRelease(msg.data.seq);
          break;
        }
        this.#wakeCaptureForActivity("voice_speech_onset");
        this.#holdForSpeech(msg.data.seq);
        break;
      }

      case "voice.partial_transcript": {
        if (!this.#enabled || this.#micSuppressed() || this.#isSpeakerEchoGated())
          break;
        const partialTrimmed = msg.data.partial_text.trim();
        if (partialTrimmed) {
          this.#sendUserCaption(partialTrimmed, false, "voice");
        }
        this.#handleIncomingPartialTranscript(msg.data.partial_text);
        break;
      }

      case "voice.speculative_pause": {
        if (this.#micSuppressed() || this.#isSpeakerEchoGated()) break;
        if (
          this.#resolvedVoiceSttMode() === "server" &&
          this.#voice.isHandsFree &&
          !msg.data.partial_text?.trim()
        ) {
          break;
        }
        this.#wakeCaptureForActivity("voice_speculative_pause");
        if (msg.data.partial_text?.trim()) {
          if (this.#handleIncomingPartialTranscript(msg.data.partial_text)) {
            break;
          }
        }
        this.#loop.softPause(true);
        this.#voice.handleSpeculativePause(
          msg.data.seq,
          msg.data.pause_ms,
          msg.data.partial_text,
        );
        break;
      }

      case "voice.speech_resumed": {
        if (this.#micSuppressed()) break;
        if (
          this.#resolvedVoiceSttMode() === "server" &&
          this.#voice.isHandsFree
        ) {
          break;
        }
        this.#loop.softPause(false);
        this.#voice.handleSpeechResumed(msg.data.seq);
        break;
      }

      case "audio.clear": {
        if (msg.data.reason === "escape" || msg.data.reason === "stop") {
          this.#cancelVoiceWork();
          this.#cancelIntent();
        }
        this.#clearPlaybackEchoState();
        this.#abortStreamingTts();
        if (msg.data.reason === "escape") {
          this.#directActionAbort?.abort();
          this.#releaseSpeechHold();
          if (
            !(
              this.#resolvedVoiceSttMode() === "server" &&
              this.#voice.isHandsFree
            )
          ) {
            this.#voice.resetSession();
            this.#triggerRouter.onStop();
            this.#triggerRouter.setEscPaused(true);
          } else {
            this.#voice.cancelActiveSpeech();
            this.#triggerRouter.onStop();
          }
          void this.#loop.stop("user_esc");
          if (
            this.#resolvedVoiceSttMode() === "server" &&
            this.#voice.isHandsFree
          ) {
            this.emit("audioClear", msg.data);
            break;
          }
        } else if (msg.data.reason === "stop") {
          this.#releaseSpeechHold();
          this.#voice.resetSession();
          this.#triggerRouter.onStop();
          void this.#loop.stop("user_stop");
        }
        this.#voice.handleAudioClear(msg.data.reason);
        this.emit("audioClear", msg.data);
        break;
      }

      case "audio.playback_state": {
        const route = msg.data.route;
        if (route === "speaker" || route === "headphones") {
          this.#audioOutputRoute = route;
        }
        if (typeof msg.data.playback_gen === "number") {
          if (msg.data.playback_gen < this.#companionPlaybackGen) break;
          this.#companionPlaybackGen = msg.data.playback_gen;
        } else if (
          this.#negotiatedCapabilities.supportsPlaybackGeneration ||
          this.#companionPlaybackGen > 0
        ) {
          // Route-only notification without `playback_gen`: update audio route
          // above without clobbering active `companionSpeaking` state.
          this.emit("playbackState", msg.data);
          break;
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
            tailMs > 0 ? this.#clock() + tailMs : 0;
        }
        this.emit("playbackState", msg.data);
        break;
      }

      case "audio.playback.state": {
        if (msg.data.playback_gen < this.#companionPlaybackGen) break;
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
            tailMs > 0 ? this.#clock() + tailMs : 0;
        }
        this.emit("playbackState", msg.data);
        break;
      }

      case "mic.state": {
        if (msg.data.reservation_id !== undefined) {
          const reservation = this.#hostMic;
          if (reservation?.id === msg.data.reservation_id) {
            reservation.finish?.(
              msg.data.reserved_for_host === true && msg.data.state === "off",
            );
          }
          break;
        }
        // A late listening acknowledgement cannot reopen a disabled input.
        if (
          msg.data.state === "listening" &&
          this.#voiceInputEnabled?.() === false
        ) {
          this.controlCompanionMic("stop", false);
          break;
        }
        const prevMicState = this.#companionMicState;
        const wasSuppressed = this.#micSuppressed();
        this.#companionMicState = msg.data.state;
        if (msg.data.state === "listening") {
          this.#wakeCaptureForActivity("mic_listening");
        } else if (msg.data.state === "off" || msg.data.state === "muted") {
          this.#armIdleHibernateIfEligible(
            this.#launcher.visible ? "idle_visible" : "idle_timeout",
          );
        }
        if (this.#micSuppressed()) this.#cancelIntent(true);
        const userClosedMic =
          this.#voiceInputEnabled?.() !== false &&
          prevMicState === "listening" &&
          (msg.data.state === "off" || msg.data.state === "muted") &&
          !this.#privacyHoldActive &&
          !this.#retiring &&
          !this.#hostMic;
        if (userClosedMic) {
          this.#releaseSpeechHold();
          void this.#voice.handleAudioEnd(true);
        } else if (!wasSuppressed && this.#micSuppressed()) {
          this.#releaseSpeechHold();
          if (this.#privacyHoldActive) {
            this.#voice.handleAudioClear("voice_reconfigure");
          } else {
            void this.#voice.flushActiveUtteranceOnPause();
          }
        } else if (
          msg.data.state === "listening" &&
          !this.#privacyHoldActive &&
          this.#resolvedVoiceSttMode() === "server" &&
          (wasSuppressed || !this.#voice.isRecording)
        ) {
          this.#voice.handleAudioStart(24_000);
        }
        this.emit("micState", msg.data);
        break;
      }

      case "input.text": {
        if (!this.#enabled) return;
        this.#wakeCaptureForActivity("input_text");
        if (
          msg.data.source === "voice" &&
          (this.#micSuppressed() || this.#voice.localSpeechUnavailable)
        ) {
          return;
        }
        if (isProtectedBundleId(msg.data.target_bundle_id)) {
          this.emit("turnCompleted", {
            turnId: randomUUID(),
            ok: false,
            cancelledReason: "protected_app",
            records: [],
            parseErrors: [],
          } satisfies LiveHostTurnResult);
          return;
        }
        const requestedMode = msg.data.mode ?? this.#settings.mode;
        if (requestedMode !== this.#settings.mode) {
          this.#server.sendJson("settings.response", {
            request_id: randomUUID(),
            mode: this.#settings.mode,
          });
          if (!this.isRunning) {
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
          } satisfies LiveHostTurnResult);
          break;
        }

        if (msg.data.source === "voice") {
          this.#handleFinalVoiceUtterance(msg.data.text);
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
        void this.#runLiveTask(msg.data.text, "text", {
          fromEditor: true,
          allowSpokenReply: false,
        }).then((res) => {
          this.emit("turnCompleted", res);
        });
        break;
      }

      case "confirm.response": {
        this.#executor.onConfirmResponse(msg.data);
        this.emit("confirmResponse", msg.data);
        break;
      }

      case "ui.action": {
        if (msg.data.action === "stop") {
          this.stopSession("user_stop", { globalBrakeReason: "user_stop" });
        } else if (msg.data.action === "toggle_mode") {
          const order = ["drive", "guide"] as const;
          const idx = order.indexOf(
            this.#settings.mode === "guide" ? "guide" : "drive",
          );
          const next = order[(idx + 1) % order.length] ?? "drive";
          this.updateSetting("mode", next);
        }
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

  #isStaleCapture(meta: MediaFrameMetaData): boolean {
    // The previous JPEG may still be in flight or cleared for privacy.
    const previousCapture = Math.max(
      this.#frameStore.latest()?.captureMonotonicMs ?? -Infinity,
      this.#executor.latestFrameMeta?.capture_monotonic_ms ?? -Infinity,
    );
    return (
      meta.seq <= this.#lastIngestedCompanionSeq ||
      (meta.capture_monotonic_ms !== undefined &&
        meta.capture_monotonic_ms < previousCapture)
    );
  }

  #ingestCompleteCompanionFrame(completed: CompleteFrame): void {
    if (this.#retiring) return;
    if (completed.meta.peek_static === true) {
      this.emit("peekFrame", completed);
      return;
    }
    // JPEG and metadata may arrive separately. Recheck at completion.
    if (this.#isStaleCapture(completed.meta)) return;
    this.#lastIngestedCompanionSeq = completed.seq;
    if (this.#capturePowerState === "active") {
      this.#needsPostWakeInspect = false;
    }

    let meta: MediaFrameMetaData = completed.meta;
    let jpegBytes = completed.jpeg;

    if (
      isProtectedBundleId(meta.frontmost_bundle_id) ||
      isProtectedBundleId(meta.capture_bundle_id)
    ) {
      meta = { ...meta, secure_input: true };
    }

    // Spec §9.5: When the companion did not draw `last_pointer_marker`, stamp
    // a local red crosshair at the last pointer landing point on post-action frames,
    // verifying frame seq / monotonic timestamp so pre-action in-flight frames
    // are never stamped.
    if (this.#lastPointerLanding !== undefined) {
      const pending = this.#lastPointerLanding;
      const seqTooOld =
        pending.minFrameSeq !== undefined &&
        completed.seq < pending.minFrameSeq;
      const monoTooOld =
        pending.completedMonotonicMs !== undefined &&
        meta.capture_monotonic_ms !== undefined &&
        meta.capture_monotonic_ms < pending.completedMonotonicMs;
      if (!seqTooOld && !monoTooOld) {
        this.#lastPointerLanding = undefined;
        if (!meta.secure_input && meta.last_pointer_marker === undefined) {
          const [lx, ly] = pending.point;
          const latestStored = this.#frameStore.latest();
          const scaleX =
            latestStored && latestStored.width > 0
              ? meta.width / latestStored.width
              : 1;
          const scaleY =
            latestStored && latestStored.height > 0
              ? meta.height / latestStored.height
              : 1;
          const cx = Math.round(lx * scaleX);
          const cy = Math.round(ly * scaleY);
          ({ jpeg: jpegBytes, meta } = stampPointerCapture(
            meta,
            jpegBytes,
            cx,
            cy,
          ));
        }
      }
    }

    const ingested = this.#frameStore.ingestCompanionFrame(meta, jpegBytes);
    if (meta.native_capture_fps !== undefined) {
      this.#metrics.recordVisualPipelineFrame(
        "nativeCapture",
        meta.native_capture_fps,
      );
    }
    if (meta.local_control_fps !== undefined) {
      this.#metrics.recordVisualPipelineFrame(
        "localControl",
        meta.local_control_fps,
      );
    }
    if (!ingested.deduplicated) {
      this.#metrics.recordVisualPipelineFrame("jpegPublish");
    }
    if (
      !meta.secure_input &&
      !this.#privacyHoldActive &&
      !this.#screenSuspended
    ) {
      const admission = this.#observations.record(ingested.frame, meta);
      if (admission === "stale" || admission === "blocked") return;
      // Inter-turn speech can refer to a frame before any task is active.
      this.#loop.recordFrameForOnsetAnchor(ingested.frame);
      this.#metrics.recordObservation("framesObserved");
      if (admission === "changed") {
        this.#loop.clearVisionFrames();
        this.#executor.invalidateAx();
        this.#frameRing.invalidateAx();
      }
      this.#voice.sendVideoFrame(ingested.frame.jpeg, {
        lumaDiffRatio: ingested.diffRatio,
      });
      if (
        this.#loop.state === "running" ||
        this.#loop.state === "watching" ||
        this.#loop.state === "speculative"
      ) {
        const reason = captureVisionReason(meta, ingested);
        if (reason) {
          this.#loop.offerVisionFrame(ingested.frame, reason);
          this.#metrics.recordVisualPipelineFrame("modelVisionOffer");
        }
      } else if (
        this.#speechActiveStartedAtMs !== undefined &&
        this.#voice.isVadActive
      ) {
        const continuousSpeechMs = Math.max(
          0,
          this.#clock() - this.#speechActiveStartedAtMs,
        );
        if (continuousSpeechMs >= 450 && ingested.diffRatio < 0.005) {
          void this.#loop.maybePreencodeIdleFrame(ingested.frame, {
            continuousSpeechMs,
            diffRatio: ingested.diffRatio,
          });
        }
      } else if (
        !this.#loop.streamsVision &&
        this.#loop.state === "idle" &&
        !this.#voice.isVadActive &&
        !this.#voice.hasInFlightStt &&
        this.#loop.lastActionFinishedAt > 0
      ) {
        void this.#loop.maybePreencodeIdleFrame(ingested.frame, {
          idlePostSettle: true,
        });
      }
    } else {
      this.#loop.clearObservations();
    }
    if (ingested.deduplicated) {
      this.#metrics.recordFrameDeduped();
      return;
    }

    if (
      this.#loop.state === "idle" &&
      (!this.#proactiveWatchEnabled || this.#activeDirectActionCount > 0)
    ) {
      return;
    }
    this.#triggerRouter.onIngestedFrame(ingested);
  }

  #updatePrivacyState(
    isPrivacyProtected: boolean,
    isSecureInput: boolean,
  ): void {
    if (isSecureInput || isPrivacyProtected) this.#cancelIntent(true);
    this.#executor.setSecureInput(isSecureInput || isPrivacyProtected);
    if (isPrivacyProtected) {
      const enteringHold = !this.#privacyHoldActive;
      this.#privacyHoldActive = true;
      this.#memory?.setPrivacyHold(true);
      if (enteringHold) {
        this.#loop.clearObservations();
        this.#releaseSpeechHold("discard");
        this.#voice.handleAudioClear("voice_reconfigure");
      }
      if (!isSecureInput) {
        this.#frameRing.clearSensitive();
      }
      return;
    }
    if (this.#privacyHoldActive) {
      this.#privacyHoldActive = false;
      this.#memory?.setPrivacyHold(false);
      if (this.#saveSettingsOnPrivacyClear) {
        this.#saveSettingsOnPrivacyClear = false;
        try {
          this.#memory?.saveSettings(this.#settings);
        } catch {
          // Best-effort deferred settings persistence.
        }
      }
    }
  }

  #sendUserCaption(
    text: string,
    isFinal: boolean,
    source: "voice" | "text",
  ): void {
    const trimmed = text.trim();
    if (
      !trimmed ||
      !this.#server.isClientConnected ||
      this.#privacyHoldActive
    ) {
      return;
    }
    this.#server.sendJson("user.caption", {
      text: trimmed,
      is_final: isFinal,
      source,
    });
  }

  #sendComputerHold(held: boolean, speechSeq?: number): void {
    if (!this.#server.isClientConnected) {
      this.#nativeComputerHeld = false;
      return;
    }
    this.#nativeComputerHeld = held;
    const v2 = this.#companionCapabilities.has("speech_hold_v2");
    this.#server.sendJson("computer.hold", {
      hold_epoch: this.#speechHoldEpoch,
      held,
      ...(v2 && speechSeq !== undefined ? { speech_seq: speechSeq } : {}),
    });
  }

  #clearSpeechHoldWatchdog(): void {
    if (this.#speechHoldWatchdogTimer !== undefined) {
      clearTimeout(this.#speechHoldWatchdogTimer);
      this.#speechHoldWatchdogTimer = undefined;
    }
    if (this.#speechHoldMaxCapTimer !== undefined) {
      clearTimeout(this.#speechHoldMaxCapTimer);
      this.#speechHoldMaxCapTimer = undefined;
    }
  }

  #acknowledgeCompanionHoldRelease(speechSeq?: number): void {
    if (
      speechSeq !== undefined &&
      this.#server.isClientConnected &&
      this.#companionCapabilities.has("speech_hold_v2") &&
      !this.#companionCapabilities.has("speech_gate_ts_v1")
    ) {
      if (!this.#speechHeld) {
        this.#speechHoldEpoch += 1;
      }
      this.#sendComputerHold(false, speechSeq);
    }
  }

  // Until a data-free probe succeeds, the full original path (including
  // partial speech handling) stays in effect. Model changes invalidate both
  // the in-flight probe and any requests bound to the previous provider.
  #refreshVoiceIntent(starting = false): void {
    if (this.#retiring || (!starting && !this.#voiceIntentLifecycle)) return;
    this.#voiceIntentLifecycle?.abort();
    const lifecycle = new AbortController();
    this.#voiceIntentLifecycle = lifecycle;
    if (this.#voiceIntent || this.#progress) {
      const classifying = !!this.#intentRequest;
      this.#cancelIntent(true);
      if (classifying) this.#releaseSpeechHold("discard");
    }
    if (this.#autoVoiceIntent) {
      this.#voiceIntent = undefined;
      this.#followUp = undefined;
      this.#progress = undefined;
      if (this.#voice.voiceMode === "off") return;
    }
    // A settings reload can replace provider, model and base URL together.
    // Only probe the last resolved endpoint, never an intermediate pairing.
    queueMicrotask(() => {
      if (!lifecycle.signal.aborted)
        void this.#prepareVoiceIntent(lifecycle.signal);
    });
  }

  async #prepareVoiceIntent(signal: AbortSignal): Promise<void> {
    if (this.#autoVoiceIntent) {
      try {
        const cfg = this.#modelClient.resolvedConfig;
        const connection = voiceIntentConnection(cfg);
        if (!connection) return;
        // A task can start while the probe is pending. Keep its context
        // local so a successful probe can route a follow-up mid-task.
        this.#progress = new VoiceProgress();
        this.#followUp = activeFollowUpRouter(cfg);
        const probe = AbortSignal.any([signal, AbortSignal.timeout(3000)]);
        if (this.#autoVoiceIntent === "strict")
          connection.allowUncalibrated = false;
        const classifier = await detectJev(connection, probe);
        if (probe.aborted || this.#retiring) return;
        this.#voiceIntent = classifier;
        this.#logger.info("skydive.voice.intent_detected", {
          routing: "joint",
          calibrated: classifier.probeCalibrated,
        });
      } catch {
        if (signal.aborted) return;
        if (!this.#followUp) this.#progress = undefined;
        this.#logger.info("skydive.voice.intent_unavailable", {
          routing: this.#followUp ? "active_chat" : "rules",
        });
        return;
      }
    }
    try {
      await this.#voiceIntent?.prepare?.(
        AbortSignal.any([signal, AbortSignal.timeout(3000)]),
      );
    } catch {
      if (!signal.aborted)
        this.#logger.warn("skydive.voice.intent_prepare_unavailable");
    }
  }

  #handleFinalVoiceUtterance(rawText: string): void {
    const now = this.#clock();
    const trimmed = rawText.trim();
    this.#speechActiveStartedAtMs = undefined;
    this.#resetPartialStopTracker();
    this.#cancelIntent();
    if (
      (this.#voiceIntent || this.#followUp) &&
      this.#intentSuppressed("entry")
    ) {
      this.#releaseSpeechHold("discard");
      return;
    }
    this.#logger.info(
      "skydive.voice.final",
      this.#voiceIntent || this.#followUp
        ? { chars: trimmed.length }
        : { text: trimmed },
    );
    if (!trimmed) {
      if (!this.#voice.isVadActive && !this.#voice.hasInFlightStt) {
        this.#releaseSpeechHold("allow");
      }
      return;
    }

    const ctx: UtteranceTriageContext = {
      activeTaskRunning: this.#loop.hasActiveTask,
      mode: this.#settings.mode,
      dictationActive: false,
      pendingConfirm: this.#executor.hasPendingConfirmation,
      lastSayText: this.#lastAgentSayText,
      lastSayAtMs: this.#lastAgentSayAtMs,
      nowMs: now,
    };
    if (isSpokenStop(trimmed, ctx.activeTaskRunning)) {
      this.#applyVoiceDecision(trimmed, triageUtterance(trimmed, ctx));
      return;
    }
    const echo = (say: { lastSayText?: string; lastSayAtMs?: number }) =>
      isRecentAgentSayEcho({ transcript: trimmed, nowMs: now, ...say });
    if (echo(ctx) || (this.#progressEcho && echo(this.#progressEcho))) {
      this.#applyVoiceDecision(trimmed, {
        decision: "drop",
        reason: "tts_echo",
      });
      return;
    }
    if (!this.#voiceIntent) {
      const local = triageUtterance(trimmed, ctx);
      // Preserve immediate stop, echo, confirmations and the zero-call idle path.
      if (
        !this.#followUp ||
        this.#screenSuspended ||
        !this.#progress?.taskId ||
        !needsFollowUpDecision(ctx, local.reason)
      ) {
        this.#applyVoiceDecision(trimmed, local);
        return;
      }
    }
    void this.#classifyVoice(trimmed, ctx, this.#voiceIntent);
  }

  #intentSuppressed(stage: "entry" | "context" = "context"): boolean {
    // Local triage can accept screenless speech. The task permission check
    // explains missing access for actions. Keep all context reuse gated.
    return (
      this.#privacyHoldActive ||
      this.#composition.secureInput ||
      (this.#screenSuspended && (stage === "context" || !!this.#voiceIntent)) ||
      this.#micSuppressed()
    );
  }

  #cancelIntent(clear = false): void {
    this.#cancelEarlyApp();
    this.#answerRequest?.abort();
    this.#answerRequest = undefined;
    this.#intentRequest?.abort();
    this.#intentRequest = undefined;
    if (clear) {
      this.#cancelVoiceWork();
      this.#progress?.clear();
      this.#progressEcho = undefined;
      if (this.#voiceIntent || this.#followUp) {
        this.#lastAgentSayText = undefined;
        this.#lastAgentSayAtMs = undefined;
      }
    }
  }

  #cancelVoiceWork(): void {
    this.#queuedVoice = undefined;
    this.#voiceStart?.abort();
    this.#voiceStart = undefined;
  }

  #drainQueuedVoice(): void {
    const queued = this.#queuedVoice;
    if (
      !queued?.ready ||
      this.#intentRequest ||
      this.#speechHeld ||
      this.#voice.isVadActive ||
      this.#voice.hasInFlightStt
    )
      return;
    this.#queuedVoice = undefined;
    if (
      this.#retiring ||
      this.#intentSuppressed() ||
      queued.mode !== this.#settings.mode ||
      this.#progress?.taskId !== queued.taskId ||
      this.#progress.status !== "completed" ||
      this.#loop.hasActiveTask ||
      this.#executor.hasPendingConfirmation
    )
      return;
    this.#submitVoice(queued.text);
  }

  async #classifyVoice(
    text: string,
    ctx: UtteranceTriageContext,
    classify: VoiceIntentClassifier | undefined,
  ): Promise<void> {
    if (ctx.activeTaskRunning && !this.#speechHeld && ctx.mode === "drive")
      this.#holdForSpeech();
    // Typed voice finals and remote transcripts may arrive without local VAD.
    if (classify) this.#loop.cancelBackgroundPrefill();
    const controller = new AbortController();
    this.#intentRequest = controller;
    const progress = this.#progress!;
    const input = progress.input(
      text,
      ctx.nowMs,
      this.#loop.activeGoalAmendments,
      ctx.lastSayAtMs !== undefined && ctx.nowMs - ctx.lastSayAtMs < 8_000
        ? (ctx.lastSayText ?? "")
        : "",
      !!ctx.pendingConfirm,
    );
    const taskId = progress.taskId;
    const epoch = this.#liveSpeechEpoch;
    const start = performance.now();
    // Bound both network work and the speech gate, even for an injected
    // classifier that doesn't implement cancellation.
    const timeout = setTimeout(
      () => controller.abort(),
      classify ? INTENT_TIMEOUT_MS : ACTIVE_FOLLOW_UP_TIMEOUT_MS,
    );
    const releaseVerdict = this.#loop.holdSlowVerdict();
    let triage: { decision: IntentRoute; reason: string };
    try {
      const signal = controller.signal;
      const deadline = new Promise<never>((_, reject) =>
        signal.addEventListener("abort", () => reject(signal.reason), {
          once: true,
        }),
      );
      const route = classify ?? this.#followUp!;
      const score = await Promise.race([route(input, signal), deadline]);
      if (this.#intentRequest !== controller) return;
      this.#logger.info("skydive.voice.intent", {
        ...score,
        ms: Math.round(performance.now() - start),
      });
      let transition = score.transition;
      let transitionFailed = false;
      const active = this.#loop.hasActiveTask;
      if (
        !transition &&
        (needsTransition(score.choice, active, input.task_ended) ||
          (ctx.activeTaskRunning &&
            !active &&
            score.choice === "NEW" &&
            progress.status !== "completed"))
      ) {
        if (classify?.transition) {
          // The semantic decision is known. Dependent work must still be
          // able to observe the original task finishing while it is scored.
          releaseVerdict();
          const updated = progress.input(
            text,
            this.#clock(),
            this.#loop.activeGoalAmendments,
            input.last_assistant,
            !!this.#executor.hasPendingConfirmation,
          );
          if (
            taskId !== progress.taskId ||
            this.#intentSuppressed() ||
            ctx.mode !== this.#settings.mode ||
            epoch !== this.#liveSpeechEpoch
          ) {
            this.#releaseSpeechHold("discard", { preserveActiveSpeech: true });
            return;
          }
          try {
            const scheduling = await Promise.race([
              classify.transition(updated, signal),
              deadline,
            ]);
            if (this.#intentRequest !== controller) return;
            transition = scheduling.choice;
            this.#logger.info("skydive.voice.transition", {
              ...scheduling,
              totalMs: Math.round(performance.now() - start),
            });
          } catch {
            if (this.#intentRequest !== controller) return;
            this.#logger.warn("skydive.voice.transition_unavailable", {
              reason: controller.signal.aborted ? "timeout" : "unavailable",
            });
            transitionFailed = true;
            transition = "CLARIFY";
          }
        } else if (score.choice === "NEW")
          transition = input.task_ended ? "CLARIFY" : "NOW";
        else if (
          !classify &&
          ctx.activeTaskRunning &&
          !active &&
          progress.status === "completed" &&
          !input.task_ended &&
          (score.choice === "SUPPLEMENT" || score.choice === "CORRECT")
        )
          transition = "AFTER";
      }
      const followUp = followUpKind(text);
      const completedDuringOngoingIntent =
        ctx.activeTaskRunning &&
        !this.#loop.hasActiveTask &&
        progress.status === "completed" &&
        !transition &&
        (score.choice === "SUPPLEMENT" || score.choice === "CORRECT") &&
        followUp !== "visible" &&
        followUp !== "explain";
      let decision: IntentRoute = completedDuringOngoingIntent
        ? "new_task"
        : routeIntent(
            score.choice,
            this.#loop.hasActiveTask,
            progress.status,
            transition,
          );
      let reason =
        (classify ? "jev_" : "chat_") +
        score.choice +
        (completedDuringOngoingIntent ? "_after_complete" : "");
      // Uncalibrated local JEV scores can have raw-logit bias toward IGNORE or
      // low-confidence idle CLARIFY on continuous speech. Guard ONLY low-confidence
      // explicit desktop/screen IGNORE and non-blocked/non-AFTER low-confidence idle
      // CLARIFY so ambient chatter and NEW_AFTER prerequisite safety remain intact.
      const jevScore = classify
        ? (score as Awaited<ReturnType<VoiceIntentClassifier>>)
        : undefined;
      if (jevScore && jevScore.calibrated === false && !transitionFailed) {
        const lowConfidence =
          jevScore.confidence < 0.88 || jevScore.margin < 0.7;
        const weakUncalibratedIgnore =
          jevScore.choice === "IGNORE" &&
          lowConfidence &&
          (hasExplicitDesktopActionIntent(text) ||
            hasScreenObservationIntent(text));
        const idleUncalibratedClarify =
          decision === "clarify" &&
          lowConfidence &&
          !this.#loop.hasActiveTask &&
          transition !== "AFTER" &&
          progress.status !== "stopped" &&
          progress.status !== "blocked" &&
          progress.status !== "waiting" &&
          jevScore.choice !== "IGNORE";
        if (weakUncalibratedIgnore || idleUncalibratedClarify) {
          const freshCtx = {
            ...ctx,
            activeTaskRunning: this.#loop.hasActiveTask,
          };
          const fallback = triageUtterance(text, freshCtx);
          if (fallback.decision !== "drop") {
            decision =
              this.#loop.hasActiveTask && fallback.decision === "new_task"
                ? "hard_steer"
                : fallback.decision;
            reason = weakUncalibratedIgnore
              ? "jev_uncalibrated_ignore_fallback"
              : "jev_uncalibrated_clarify_fallback";
          } else if (idleUncalibratedClarify) {
            decision = "drop";
            reason = fallback.reason;
          }
        }
      }
      triage = { decision, reason };
    } catch {
      if (this.#intentRequest !== controller) return;
      this.#logger.warn("skydive.voice.intent_fallback", {
        reason: controller.signal.aborted ? "timeout" : "unavailable",
        routing: classify ? "jev" : "active_chat",
        ms: Math.round(performance.now() - start),
        status: input.status,
      });
      triage = triageUtterance(text, ctx);
      if (taskId && needsFollowUpDecision(ctx, triage.reason)) {
        // Ambiguous speech must invalidate stale inputs. Let the agent resolve
        // the new information in the original turn instead of restarting it.
        triage = { decision: "hard_steer", reason: "unresolved_follow_up" };
      }
    } finally {
      releaseVerdict();
      clearTimeout(timeout);
      if (this.#intentRequest === controller) this.#intentRequest = undefined;
    }
    const finishedWhileClassifying =
      ctx.activeTaskRunning && !this.#loop.hasActiveTask;
    const finishedFollowUp = followUpKind(text);
    if (
      finishedWhileClassifying &&
      progress.status === "completed" &&
      (triage.decision === "soft_steer" || triage.decision === "hard_steer") &&
      triage.reason !== "unresolved_follow_up" &&
      finishedFollowUp !== "visible" &&
      finishedFollowUp !== "explain"
    ) {
      triage = {
        decision: "new_task",
        reason: `${triage.reason}_after_complete`,
      };
    }
    if (
      this.#intentSuppressed() ||
      taskId !== progress.taskId ||
      epoch !== this.#liveSpeechEpoch ||
      ctx.mode !== this.#settings.mode ||
      (finishedWhileClassifying &&
        (progress.status === "stopped" ||
          ((triage.decision === "soft_steer" ||
            triage.decision === "hard_steer") &&
            finishedFollowUp !== "visible" &&
            finishedFollowUp !== "explain")))
    ) {
      this.#releaseSpeechHold("discard", { preserveActiveSpeech: true });
      return;
    }
    this.#applyVoiceDecision(text, triage);
  }

  async #answerExplanation(text: string, fallback: string): Promise<void> {
    const progress = this.#progress;
    if (!progress) return;
    const taskId = progress.taskId;
    const controller = new AbortController();
    this.#answerRequest = controller;
    const signal = AbortSignal.any([
      controller.signal,
      AbortSignal.timeout(3000),
    ]);
    let response: string | undefined;
    try {
      const input = progress.input(text, this.#clock(), [], "", false);
      response = await explainVoiceTask(
        this.#modelClient.resolvedConfig,
        input,
        signal,
      );
    } catch {
      /* Keep the local, verified fallback. */
    }
    if (this.#answerRequest !== controller) return;
    this.#answerRequest = undefined;
    if (
      taskId !== this.#progress?.taskId ||
      this.#intentSuppressed() ||
      this.#executor.hasPendingConfirmation
    )
      return;
    this.#dispatchSay(
      response ?? "暂时没拿到具体的策略说明。" + fallback,
      true,
      true,
    );
  }

  #applyVoiceDecision(
    trimmed: string,
    triage: {
      decision: IntentRoute;
      reason: string;
    },
  ): void {
    const now = this.#clock();
    const followUp =
      !this.#executor.hasPendingConfirmation && this.#progress
        ? followUpKind(trimmed)
        : undefined;
    const challenge =
      followUp === "visible" &&
      ["progress_query", "soft_steer", "hard_steer", "clarify"].includes(
        triage.decision,
      );
    if (challenge) {
      triage = {
        decision: this.#loop.hasActiveTask ? "hard_steer" : "progress_query",
        reason: "visible_target_question",
      };
    } else if (
      followUp === "target" &&
      triage.decision === "soft_steer" &&
      this.#loop.hasActiveTask
    ) {
      triage = { decision: "hard_steer", reason: "updated_click_target" };
    } else if (
      followUp === "explain" &&
      (triage.decision === "soft_steer" || triage.decision === "clarify")
    ) {
      triage = { decision: "progress_query", reason: "explanation_requested" };
    }
    this.#metrics.recordVoiceTriage(triage.decision);
    this.#logger.info("skydive.voice.triage", {
      decision: triage.decision,
      reason: triage.reason,
    });

    if (triage.decision === "queue_task" || triage.decision === "clarify") {
      this.#sendUserCaption(trimmed, true, "voice");
      const taskId = this.#progress?.taskId;
      if (
        triage.decision === "queue_task" &&
        taskId &&
        this.#loop.hasActiveTask &&
        !this.#queuedVoice
      ) {
        // Keep one unexecuted final in memory, tied to this specific task.
        this.#queuedVoice = {
          taskId,
          text: trimmed,
          mode: this.#settings.mode,
          ready: false,
        };
      }
      this.#releaseSpeechHold("allow", { preserveActiveSpeech: true });
      if (
        triage.decision === "clarify" &&
        /[?？]|[吗呢么][。！]?$/u.test(trimmed) &&
        !this.#intentSuppressed()
      ) {
        this.#dispatchSay(
          "我没听清你在问哪一步。能再说一下要确认的内容吗？",
          true,
          false,
        );
      }
      return;
    }

    if (triage.decision === "drop") {
      if (triage.reason !== "tts_echo") {
        const windowCutoff = now - 20_000;
        this.#recentDroppedVoiceTimestamps =
          this.#recentDroppedVoiceTimestamps.filter((ts) => ts >= windowCutoff);
        this.#recentDroppedVoiceTimestamps.push(now);
        if (this.#recentDroppedVoiceTimestamps.length >= 3) {
          this.#adaptiveHoldBypassUntilMs = now + 20_000;
        }
      }
      // Transient UI caption only: zero Vault, ledger, sessionHistory, or memory persistence.
      this.#sendUserCaption(trimmed, true, "voice");
      if (!this.#voice.isVadActive && !this.#voice.hasInFlightStt) {
        this.#releaseSpeechHold("allow");
      }
      return;
    }

    this.#recentDroppedVoiceTimestamps = [];
    this.#adaptiveHoldBypassUntilMs = 0;

    if (triage.decision === "stop") {
      this.#sendUserCaption(trimmed, true, "voice");
      this.emit("voiceTranscript", trimmed);
      this.#directActionAbort?.abort();
      if (this.isRunning) {
        this.#speechHoldEpoch += 1;
        this.#sendComputerHold(true, this.#pendingSpeechSeq);
      }
      this.#releaseSpeechHold("discard");
      this.stopSession("user_stop", { globalBrakeReason: "voice_stop" });
      return;
    }

    if (triage.decision === "progress_query") {
      this.#sendUserCaption(trimmed, true, "voice");
      this.emit("voiceTranscript", trimmed);
      this.#releaseSpeechHold("allow", { preserveActiveSpeech: true });
      if (!this.#intentSuppressed()) {
        const pending = this.#executor.hasPendingConfirmation;
        const answer =
          this.#progress?.answer(now, pending) ??
          (!pending && this.#loop.hasActiveTask
            ? this.#progress?.activity(now)
            : undefined);
        const fallback = pending
          ? "正在等你确认，确认前不会继续操作。"
          : this.#progress?.status === "stopped"
            ? "上一轮已经停止。"
            : this.#progress?.status === "completed"
              ? "上一轮已结束，但我无法确认操作是否生效。"
              : this.#progress?.status === "blocked"
                ? "上一步遇到了问题，我无法确认操作是否生效。"
                : "我还没有能确认的操作结果。";
        if (challenge && !answer) {
          this.#dispatchSay(
            "还没有核实页面上的目标。请再说一次要找的名字。",
            true,
            true,
          );
        } else if (
          followUp === "explain" &&
          !pending &&
          this.#progress?.taskId &&
          this.#progress.status !== "stopped"
        ) {
          void this.#answerExplanation(trimmed, answer ?? fallback);
        } else this.#dispatchSay(answer ?? fallback, true, true);
      }
      return;
    }

    if (triage.decision === "soft_steer") {
      this.#sendUserCaption(trimmed, true, "voice");
      this.emit("voiceTranscript", trimmed);
      // Track U2: Soft steer does NOT bump `#liveSpeechEpoch` and does NOT
      // persist into `goalAmendments`; queued irreversible actions are released
      // and the unverified mic note appears once in the next turn.
      this.#releaseSpeechHold("allow", { preserveActiveSpeech: true });
      if (this.#loop.hasActiveTask) {
        this.#progress?.update(trimmed, false);
        this.#loop.history.recordUserInput(trimmed, "voice", now);
        this.#loop.pushLive({
          speech: formatUnverifiedLiveMicNote(trimmed),
          wakeWait: false,
        });
      }
      return;
    }

    if (triage.decision === "hard_steer") {
      this.#cancelVoiceWork();
      this.#sendUserCaption(trimmed, true, "voice");
      this.emit("voiceTranscript", trimmed);
      // Strict concurrency ordering (F7):
      // 1) Increment `#liveSpeechEpoch` first so any queued/in-flight candidate is invalidated.
      // 2) Amend active task goal + push live speech note into `LiveLoop`.
      // 3) Discard queued speech-gate actions last so no stale candidate slips out.
      this.#liveSpeechEpoch += 1;
      const steered = this.#loop.amendActiveTask(trimmed, now);
      if (steered) this.#progress?.update(trimmed, true);
      this.#releaseSpeechHold("discard", { preserveActiveSpeech: true });
      if (steered) {
        if (challenge) {
          this.#loop.pushLive({
            speech:
              "Recheck the current screen before acting. Answer whether the original target is visible. Do not repeat the search or type again. Ask if the name differs or is ambiguous.",
            wakeWait: true,
          });
          this.#dispatchSay("我会先重新核对当前页面，不重复输入。", true, true);
        }
        return;
      }
      if (challenge) {
        this.#dispatchSay(
          "上一轮已停止，我还不能确认页面上是否有这个目标。",
          true,
          true,
        );
        return;
      }
    }

    if (this.#loop.hasActiveTask) {
      this.#cancelVoiceWork();
      this.#directActionAbort?.abort();
      this.#liveSpeechEpoch += 1;
      this.#loop.supersedeActive("superseded_by_voice");
      this.#releaseSpeechHold("discard", { preserveActiveSpeech: true });
    } else {
      this.#releaseSpeechHold("allow", { preserveActiveSpeech: true });
    }
    this.#sendUserCaption(trimmed, true, "voice");
    this.emit("voiceTranscript", trimmed);
    this.#submitVoice(trimmed);
  }

  #submitVoice(trimmed: string): void {
    void this.#runLiveTask(trimmed, "voice", {
      fromSpeech: true,
      allowSpokenReply: true,
    }).then((res) => {
      this.emit("turnCompleted", res);
    });
  }

  #armSpeechHoldCapTimer(capEpoch: number, speechSeq?: number): void {
    if (this.#speechHoldMaxCapTimer !== undefined) {
      clearTimeout(this.#speechHoldMaxCapTimer);
      this.#speechHoldMaxCapTimer = undefined;
    }
    const startedAtMs = this.#speechHoldStartedAtMs ?? this.#clock();
    // Per-utterance hold cap (F6) so continuous room/TV audio or mid-utterance
    // re-holds can never starve an active Drive task indefinitely, while
    // extending up to 8s when Silero neural VAD confirms active user speech.
    const armHoldCap = (delayMs: number): void => {
      const capTimer = setTimeout(() => {
        this.#speechHoldMaxCapTimer = undefined;
        if (this.#speechHoldEpoch !== capEpoch || !this.#speechHeld) {
          return;
        }
        const heldSoFarMs =
          this.#clock() - (this.#speechHoldStartedAtMs ?? startedAtMs);
        if (
          (this.#voice.isVadActive || this.#voice.hasInFlightStt) &&
          heldSoFarMs < 8_000
        ) {
          armHoldCap(Math.min(1_000, Math.max(200, 8_000 - heldSoFarMs)));
          return;
        }
        this.#logger.info("skydive.voice.speech_hold_cap_released", {
          speechSeq,
          holdEpoch: capEpoch,
        });
        this.#releaseSpeechHold("allow");
      }, delayMs);
      capTimer.unref?.();
      this.#speechHoldMaxCapTimer = capTimer;
    };
    armHoldCap(2_500);
  }

  #holdForSpeech(speechSeq?: number): void {
    // Do NOT abort an already-finalized utterance's in-flight classification on
    // raw acoustic onset (`vad_start`): brief pauses/noise would silently drop
    // the finalized utterance. `#handleFinalVoiceUtterance` cancels any older
    // classification once a genuine newer final arrives.
    this.#resetPartialStopTracker();
    this.#triggerRouter.onUtteranceStart();
    // Track U3: Always release the companion's native `speech_hold_v2` lock
    // immediately so the companion never runs `cancelActiveExecutionFromHost`
    // or blocks allowed low-risk commands with `stale_context`. Only explicit
    // spoken stop (`U4`) sends `computer.hold(true)`.
    this.#acknowledgeCompanionHoldRelease(speechSeq);

    const overlayOnlyActiveStep =
      this.isRunning &&
      this.#fastStepOverlayCount > 0 &&
      this.#fastStepActionCount === 0 &&
      this.#fastStepCanvasCount === 0;
    if (this.#settings.mode === "guide" || overlayOnlyActiveStep) {
      return;
    }
    const now = this.#clock();
    if (
      this.#loop.hasActiveTask &&
      this.#settings.mode === "drive" &&
      !this.#voiceIntent &&
      !this.#followUp &&
      now < this.#adaptiveHoldBypassUntilMs
    ) {
      this.#metrics.recordSpeechHoldBypass();
      this.#logger.info("skydive.voice.speech_hold_bypassed", {
        speechSeq,
        bypassUntilMs: this.#adaptiveHoldBypassUntilMs,
      });
      return;
    }
    this.#triggerRouter.setUserSpeaking(true);
    this.#speechHoldEpoch += 1;
    this.#speechHeld = true;
    this.#speechHoldStartedAtMs = now;
    this.#pendingSpeechSeq = undefined;
    this.#clearSpeechHoldWatchdog();
    this.#armSpeechHoldCapTimer(this.#speechHoldEpoch, speechSeq);

    // In server-STT mode (Silero neural VAD on host + RMS VAD on companion),
    // a brief non-speech sound (mouse click, breath, desk noise) can trip the
    // companion's RMS detector while Silero rightly ignores it. Release the
    // TS speech gate automatically if Silero sees no active speech after 1.2s.
    if (
      speechSeq !== undefined &&
      this.#resolvedVoiceSttMode() === "server" &&
      this.#voice.isRecording &&
      !this.#voice.waitsForRelease
    ) {
      const heldEpoch = this.#speechHoldEpoch;
      const timer = setTimeout(() => {
        this.#speechHoldWatchdogTimer = undefined;
        if (
          this.#speechHoldEpoch !== heldEpoch ||
          !this.#speechHeld ||
          this.#intentRequest !== undefined ||
          this.#voice.isVadActive ||
          this.#voice.hasInFlightStt ||
          this.#voice.waitsForRelease
        ) {
          return;
        }
        this.#logger.info("skydive.voice.speech_hold_watchdog_released", {
          speechSeq,
          holdEpoch: heldEpoch,
        });
        this.#releaseSpeechHold("allow");
      }, 1_200);
      timer.unref?.();
      this.#speechHoldWatchdogTimer = timer;
    }
  }

  #resolveEffectivePermissions(): {
    readonly known: boolean;
    readonly status: SkydivePermissionsStatus;
  } {
    const hostOverride = this.#hostPermissionChecker?.();
    const hasHostOverride =
      hostOverride !== undefined &&
      (hostOverride.screen_recording !== undefined ||
        hostOverride.accessibility !== undefined ||
        hostOverride.microphone !== undefined ||
        hostOverride.relaunch_required !== undefined);
    const known = this.#companionReportedPermissions || hasHostOverride;
    if (!hasHostOverride) {
      return { known, status: this.#permissions };
    }
    // Prefer companion-observed state when connected unless either side sees a denial/relaunch requirement.
    const mergeGrant = (
      comp: SkydivePermissionsStatus["screen_recording"],
      hostVal: SkydivePermissionsStatus["screen_recording"] | undefined,
    ): SkydivePermissionsStatus["screen_recording"] => {
      if (!this.#companionReportedPermissions) {
        return hostVal ?? comp;
      }
      if (hostVal === undefined) return comp;
      if (comp !== "granted") return comp;
      return hostVal;
    };
    return {
      known,
      status: {
        screen_recording: mergeGrant(
          this.#permissions.screen_recording,
          hostOverride.screen_recording,
        ),
        accessibility: !this.#companionReportedPermissions
          ? (hostOverride.accessibility ?? this.#permissions.accessibility)
          : this.#permissions.accessibility !== "granted"
            ? this.#permissions.accessibility
            : (hostOverride.accessibility ?? this.#permissions.accessibility),
        microphone: mergeGrant(
          this.#permissions.microphone,
          hostOverride.microphone,
        ),
        relaunch_required: Boolean(
          this.#permissions.relaunch_required || hostOverride.relaunch_required,
        ),
      },
    };
  }

  #hasKnownPermissionBlockForMode(mode: SkydiveMode): boolean {
    return (
      this.#evaluatePermissionBlock({
        text: "",
        mode,
        source: "open",
      }) !== undefined
    );
  }

  #evaluatePermissionBlock(params: {
    readonly text: string;
    readonly mode: SkydiveMode;
    readonly source: LiveTaskSource | "open";
    readonly requiresVision?: boolean;
    readonly checkMic?: boolean;
  }): SkydivePermissionBlockInfo | undefined {
    if (params.mode === "dry-run") return undefined;
    const { known, status } = this.#resolveEffectivePermissions();
    if (!known) return undefined;

    let needsScreen = params.requiresVision !== false;
    let needsAccessibility =
      params.mode === "drive" || params.mode === "background";

    if (params.source !== "open" && params.text.trim().length > 0) {
      const trimmed = params.text.trim();
      const isAction = hasExplicitDesktopActionIntent(trimmed);
      const isScreenObs = hasScreenObservationIntent(trimmed);
      if (!isAction && !isScreenObs) {
        // Pure conversational Q&A, recall, or permission-help questions remain
        // available in text-only sessions without interrupting on Screen/AX TCC.
        needsScreen = false;
        needsAccessibility = false;
      } else if (!isAction && isScreenObs) {
        // View-only screen questions ("read the code on my screen", "请圈出日期")
        // only require Screen Recording, not Accessibility actuation.
        needsAccessibility = false;
      }
    }

    const missing: SkydivePermissionName[] = [];
    if (needsScreen && status.screen_recording !== "granted") {
      missing.push("screen_recording");
    }
    if (needsAccessibility && status.accessibility !== "granted") {
      missing.push("accessibility");
    }
    if (params.checkMic === true && status.microphone === "denied") {
      missing.push("microphone");
    }
    const relaunchRequired = needsScreen && status.relaunch_required === true;
    if (missing.length === 0 && !relaunchRequired) {
      return undefined;
    }
    return {
      missing,
      relaunchRequired,
      mode: params.mode,
      source: params.source,
      permissions: status,
    };
  }

  #notifyPermissionBlocked(
    info: SkydivePermissionBlockInfo,
    ui: {
      readonly showReplyBubble: boolean;
      readonly language?: "zh" | "en";
    },
  ): string {
    const language = ui.language ?? "zh";
    const zh = language === "zh";
    const names: Record<SkydivePermissionName, string> = {
      screen_recording: zh ? "屏幕录制" : "Screen Recording",
      accessibility: zh ? "辅助功能" : "Accessibility",
      microphone: zh ? "麦克风" : "Microphone",
    };
    const missingList = new Intl.ListFormat(language).format(
      info.missing.map((m) => names[m]),
    );
    const shortLabel = info.relaunchRequired
      ? zh
        ? "请重启 Linger 以应用屏幕录制权限"
        : "Restart Linger to apply Screen Recording changes"
      : zh
        ? `请开启${missingList}权限`
        : `${missingList} ${info.missing.length === 1 ? "permission" : "permissions"}`;
    const bubbleMessage = info.relaunchRequired
      ? zh
        ? "屏幕录制权限已变更，请重新启动 Linger 后再试。"
        : "Please restart Linger to apply the Screen Recording changes, then try again."
      : zh
        ? `请在系统设置中为 Linger 开启${missingList}权限，然后重试。`
        : `Please enable ${missingList} for Linger in System Settings, then try again.`;

    if (this.#server.isClientConnected) {
      this.#server.sendJson("computer.label.updated", {
        state: "error",
        label: shortLabel,
      });
      if (ui.showReplyBubble) {
        this.#server.sendJson("say", {
          text: bubbleMessage,
          speak: false,
        });
      }
    }
    this.emit("permissionBlocked", info);
    if (this.#onPermissionBlocked) {
      void Promise.resolve(this.#onPermissionBlocked(info)).catch(
        () => undefined,
      );
    }
    return bubbleMessage;
  }

  #releaseSpeechHold(
    resolution: "allow" | "discard" = "allow",
    opts?: { readonly preserveActiveSpeech?: boolean },
  ): void {
    // ASR cleanup may run before the asynchronous final decision.
    if (this.#intentRequest && resolution === "allow") return;
    // Never let an earlier utterance's late intent resolution clear an active
    // newer utterance's speech hold while VAD or STT is still in flight.
    if (
      opts?.preserveActiveSpeech &&
      (this.#voice.isVadActive || this.#voice.hasInFlightStt)
    ) {
      if (resolution === "discard" && this.#speechGateWaiters.size > 0) {
        const waiters = [...this.#speechGateWaiters];
        this.#speechGateWaiters.clear();
        for (const resolve of waiters) {
          resolve("discard");
        }
      }
      return;
    }
    this.#clearSpeechHoldWatchdog();
    if (this.#speechHoldStartedAtMs !== undefined) {
      const heldMs = Math.max(0, this.#clock() - this.#speechHoldStartedAtMs);
      this.#speechHoldStartedAtMs = undefined;
      this.#metrics.recordSpeechHoldDuration(heldMs);
    }
    if (!this.#voice.isVadActive) {
      this.#speechActiveStartedAtMs = undefined;
    }
    this.#triggerRouter.setUserSpeaking(false);
    this.#triggerRouter.setAsrInFlight(false);
    this.#loop.softPause(false);
    this.#speechHeld = false;
    if (resolution === "allow" && this.#queuedVoice?.ready)
      queueMicrotask(() => this.#drainQueuedVoice());
    if (this.#pendingSpeechSeq !== undefined || this.#nativeComputerHeld) {
      const seq = this.#pendingSpeechSeq;
      this.#pendingSpeechSeq = undefined;
      this.#speechHoldEpoch += 1;
      this.#sendComputerHold(false, seq);
    }
    if (this.#speechGateWaiters.size > 0) {
      const waiters = [...this.#speechGateWaiters];
      this.#speechGateWaiters.clear();
      for (const resolve of waiters) {
        resolve(resolution);
      }
    }
  }

  #resolveEffectiveModelConfig(): ResolvedLiveModelConfig {
    // When an explicit fake or custom in-memory ModelAdapter was passed without
    // a modelConfigResolver override, keep it primary.
    const preferExplicitAdapter =
      this.#explicitAdapter !== undefined &&
      (!this.#modelConfigResolver || this.#explicitAdapter.provider === "fake");

    return resolveLiveModelConfig({
      settings: this.#settings,
      ...(preferExplicitAdapter
        ? { adapter: this.#explicitAdapter }
        : {
            ...(this.#modelConfigResolver
              ? { modelConfigResolver: this.#modelConfigResolver }
              : {}),
            ...(this.#explicitAdapter
              ? { adapter: this.#explicitAdapter }
              : {}),
          }),
    });
  }

  #toAdapterConfig(resolved: ResolvedLiveModelConfig): ModelAdapterConfig {
    return {
      provider:
        (resolved.provider as ModelAdapterConfig["provider"]) ??
        this.#settings.provider,
      model: resolved.model,
      ...(resolved.baseUrl ? { baseUrl: resolved.baseUrl } : {}),
      ...(resolved.apiKey ? { apiKey: resolved.apiKey } : {}),
      supportsVision: this.#settings.supportsVision,
    };
  }

  #isCurrentEndpointRemote(): boolean {
    if (this.#isPlannerEndpointRemote) {
      try {
        return this.#isPlannerEndpointRemote(this.#settings);
      } catch {
        // Fall through to profile check.
      }
    }
    const key = this.#resolveEffectiveModelConfig().providerProfile.key;
    return key !== "local-vllm" && key !== "polystrata";
  }

  #refreshLiveModelFromSettings(): void {
    const preferExplicitAdapter =
      this.#explicitAdapter !== undefined &&
      (!this.#modelConfigResolver || this.#explicitAdapter.provider === "fake");

    let resolvedAdapterCfg: ModelAdapterConfig | undefined;
    if (!preferExplicitAdapter && this.#modelConfigResolver) {
      try {
        resolvedAdapterCfg = this.#modelConfigResolver(this.#settings);
        const configErr =
          validateResolvedAdapterConfigError(resolvedAdapterCfg);
        if (configErr) {
          this.#lastError = configErr;
        } else if (this.#lastVoiceWarning === undefined) {
          this.#lastError = undefined;
        }
      } catch (err) {
        this.#lastError = err instanceof Error ? err.message : String(err);
      }
    }

    const updated = this.#modelClient.updateConfig({
      settings: this.#settings,
      ...(preferExplicitAdapter
        ? { adapter: this.#explicitAdapter }
        : {
            ...(resolvedAdapterCfg
              ? { adapterConfig: resolvedAdapterCfg }
              : {}),
            ...(this.#explicitAdapter
              ? { adapter: this.#explicitAdapter }
              : {}),
          }),
      ...(this.#fallbackModelAdapters.length > 0
        ? { fallbackAdapters: this.#fallbackModelAdapters }
        : {}),
    });

    this.#refreshVoiceIntent();
    this.#metrics.setProviderProfile(updated.providerProfile.key);
    if (updated.providerProfile.key !== this.#activeBudgetProfileKey) {
      this.#activeBudgetProfileKey = updated.providerProfile.key;
      this.#loop.setTokenBudgetGuard(
        TokenBudgetGuard.fromProfile(updated.providerProfile, {
          nowMs: this.#clock,
        }),
      );
    }
    this.#loop.setRemoteEndpoint(
      updated.providerProfile.key !== "local-vllm" &&
        updated.providerProfile.key !== "polystrata",
    );
    this.#loop.syncTargetPrompt();

    if (this.#liveModelFactory) {
      this.#loop.setModel(
        this.#wrapModelForFastStepGuard(
          this.#liveModelFactory({
            config: this.#toAdapterConfig(updated),
            settings: this.#settings,
          }),
        ),
      );
    } else if (!this.#injectedModel || this.#explicitAdapter !== undefined) {
      this.#loop.setModel(this.#wrapModelForFastStepGuard(this.#modelClient));
    }
    this.#loop.syncTargetPrompt();
  }

  #resolveEffectiveCoordinateSpace(): ResolvedCoordinateSpace {
    if (this.#directActionCoordinateSpaceOverride !== undefined) {
      return this.#directActionCoordinateSpaceOverride;
    }
    if (
      this.#settings.coordinateSpace === "pixels" ||
      this.#settings.coordinateSpace === "norm1000"
    ) {
      return this.#settings.coordinateSpace;
    }
    const resolved = this.#resolveEffectiveModelConfig();
    if (resolved.provider === "fake") {
      return "pixels";
    }
    return resolveEffectiveCoordinateSpace(
      this.#settings.coordinateSpace,
      resolved.provider,
      resolved.model,
    );
  }

  #prepareVoiceReconfigure(): number {
    this.#cancelIntent(true);
    const revision = ++this.#voiceRevision;
    this.controlCompanionMic("stop", false);
    this.#voice.handleAudioClear("voice_reconfigure");
    this.#releaseSpeechHold();
    this.#clearPlaybackEchoState();
    this.#abortStreamingTts();
    if (this.#server.isClientConnected) {
      this.#server.sendJson("audio.clear", { reason: "voice_reconfigure" });
    }
    return revision;
  }

  #finishVoiceReconfigure(
    revision: number,
    resolved: SkydiveVoiceRuntimeConfig,
  ): Promise<void> {
    if (this.#voiceRevision !== revision) return Promise.resolve();
    if (resolved.configError) {
      this.#lastVoiceWarning = resolved.configError;
      this.#lastError = resolved.configError;
    } else {
      this.#lastVoiceWarning = undefined;
      if (
        this.#lastError?.startsWith("xai_") ||
        this.#lastError?.startsWith("openai_") ||
        this.#lastError?.startsWith("gemini_") ||
        this.#lastError?.startsWith("realtime_") ||
        this.#lastError?.startsWith("local_voice_") ||
        this.#lastError === "ptt_stt_unconfigured"
      ) {
        this.#lastError = undefined;
      }
    }

    const run = async (): Promise<void> => {
      if (this.#voiceRevision !== revision) return;
      if (this.#speechHeld || this.#pendingSpeechSeq !== undefined) {
        this.#releaseSpeechHold();
      }
      const wasOff = this.#voice.voiceMode === "off";
      await this.#voice.reconfigure(resolved);
      if (this.#voiceRevision !== revision) return;
      if (this.#autoVoiceIntent && wasOff !== (this.#voice.voiceMode === "off"))
        this.#refreshVoiceIntent();
      if (this.#speechHeld || this.#pendingSpeechSeq !== undefined) {
        this.#releaseSpeechHold();
      }
      this.#logger.info("skydive.live.voice_configured", {
        voiceMode: this.#voice.voiceMode,
        activeTrack: this.#voice.activeTrack,
        vadBackend: this.#voice.vadBackend,
      });
      if (this.#server.isClientConnected) {
        this.#server.sendJson("settings.response", {
          request_id: randomUUID(),
          voice_input_enabled: this.#voiceInputEnabled?.(),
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

  #tryResolveInitialVoiceConfigSync(): SkydiveVoiceRuntimeConfig | undefined {
    if (!this.#voiceConfigResolver) return undefined;
    const initialRevision = this.#voiceRevision;
    try {
      const raw = this.#voiceConfigResolver(this.#settings);
      if (
        raw !== undefined &&
        typeof (raw as Promise<SkydiveVoiceRuntimeConfig>).then === "function"
      ) {
        void (raw as Promise<SkydiveVoiceRuntimeConfig>).then(
          (cfg) =>
            this.#voiceRevision === initialRevision
              ? this.#finishVoiceReconfigure(initialRevision, cfg)
              : undefined,
          (err: unknown) => {
            if (this.#voiceRevision !== initialRevision) return;
            const msg = err instanceof Error ? err.message : String(err);
            this.#lastVoiceWarning = msg;
            this.#logger.warn("skydive.voice.initial_config_failed", {
              error: msg,
            });
          },
        );
        return undefined;
      }
      const syncCfg = raw as SkydiveVoiceRuntimeConfig;
      if (syncCfg.configError) {
        this.#lastVoiceWarning = syncCfg.configError;
        this.#lastError = syncCfg.configError;
      }
      return syncCfg;
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      this.#lastVoiceWarning = msg;
      this.#logger.warn("skydive.voice.initial_config_failed", { error: msg });
      return undefined;
    }
  }

  #triggerNonFatalVoiceRefresh(): string | undefined {
    if (!this.#voiceConfigResolver) {
      if (
        this.#voice.voiceMode !== this.#settings.voiceMode ||
        this.#settings.voiceMode === "off"
      ) {
        const revision = this.#prepareVoiceReconfigure();
        void this.#finishVoiceReconfigure(revision, {
          voiceMode: this.#settings.voiceMode,
          sttAdapter: undefined,
          ttsAdapter: undefined,
        }).catch(() => undefined);
      }
      return undefined;
    }

    const revision = this.#prepareVoiceReconfigure();
    try {
      const maybePromise = this.#voiceConfigResolver(this.#settings);
      if (
        maybePromise !== undefined &&
        typeof (maybePromise as Promise<SkydiveVoiceRuntimeConfig>).then ===
          "function"
      ) {
        void (maybePromise as Promise<SkydiveVoiceRuntimeConfig>).then(
          (cfg) => this.#finishVoiceReconfigure(revision, cfg),
          (err: unknown) => {
            if (this.#voiceRevision !== revision) return;
            const msg = err instanceof Error ? err.message : String(err);
            this.#lastVoiceWarning = msg;
            this.#logger.warn("skydive.voice.reconfigure_warning", {
              error: msg,
            });
          },
        );
        return this.#lastVoiceWarning;
      }

      const resolved = maybePromise as SkydiveVoiceRuntimeConfig;
      void this.#finishVoiceReconfigure(revision, resolved).catch(
        () => undefined,
      );
      return resolved.configError;
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      this.#lastVoiceWarning = msg;
      this.#logger.warn("skydive.voice.reconfigure_warning", { error: msg });
      return msg;
    }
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

  #micSuppressed(): boolean {
    return (
      this.#retiring ||
      this.#voiceInputEnabled?.() === false ||
      Boolean(this.#hostMic) ||
      this.#companionMicState === "muted" ||
      this.#companionMicState === "paused" ||
      this.#companionMicState === "unavailable"
    );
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
    const now = this.#clock();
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
      const now = this.#clock();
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

  #dispatchSay(text: string, speak: boolean, progress = false): void {
    const trimmed = text.trim();
    if (!trimmed) return;
    if (progress) {
      this.#progressEcho = { lastSayText: trimmed, lastSayAtMs: this.#clock() };
    } else {
      this.#lastAgentSayText = trimmed;
      this.#lastAgentSayAtMs = this.#clock();
    }
    const shouldSpeak = Boolean(
      speak &&
      this.#settings.spokenRepliesEnabled &&
      !this.#privacyHoldActive &&
      (progress || this.#activeTurnAllowSpokenReply) &&
      this.#voice.voiceMode !== "xai-live" &&
      (this.#voice.voiceMode !== "off" || Boolean(this.#voice.ttsAdapter)),
    );
    if (!shouldSpeak) {
      this.#server.sendJson("say", { text: trimmed, speak: false });
      return;
    }

    const ttsAdapter = this.#voice.ttsAdapter;
    this.#abortStreamingTts();
    if (!ttsAdapter) {
      if (!this.#companionCapabilities.has("playback_state")) {
        const now = this.#clock();
        const estimatedMs = Math.min(4_000, Math.max(600, trimmed.length * 45));
        this.#estimatedPcmPlayoutEndMs =
          Math.max(now, this.#estimatedPcmPlayoutEndMs) + estimatedMs;
      }
      this.#server.sendJson("say", { text: trimmed, speak: true });
      return;
    }

    this.#server.sendJson("say", { text: trimmed, speak: false });
    const expectedGen = this.#ttsGeneration;
    const runUtterance = async (): Promise<void> => {
      if (
        !this.#settings.spokenRepliesEnabled ||
        this.#privacyHoldActive ||
        this.#ttsGeneration !== expectedGen ||
        !this.#server.isClientConnected
      ) {
        return;
      }
      const controller = new AbortController();
      this.#ttsAbort = controller;
      this.#ttsStreaming = true;
      try {
        for await (const chunk of ttsAdapter.synthesizeStream(trimmed, {
          signal: controller.signal,
        })) {
          if (
            controller.signal.aborted ||
            !this.#settings.spokenRepliesEnabled ||
            this.#privacyHoldActive ||
            this.#ttsGeneration !== expectedGen ||
            !this.#server.isClientConnected
          ) {
            break;
          }
          this.#sendTtsBinaryChunk(chunk);
        }
      } catch {
        // Ignore cancelled or interrupted TTS synthesis streams.
      } finally {
        if (this.#ttsAbort === controller) {
          this.#ttsAbort = undefined;
          this.#ttsStreaming = false;
        }
      }
    };
    void runUtterance();
  }

  #sendLeaseSnapshotToCompanion(
    owner: string,
    leaseId: string,
    epoch: number,
    expiresAtMs: number,
  ): void {
    if (
      !this.#companionConnected ||
      !this.#negotiatedCapabilities.supportsActuatorLeaseEpoch
    ) {
      return;
    }
    this.#server.sendJson("session.lease", {
      session_id: this.#sessionId,
      owner,
      lease_id: leaseId,
      epoch,
      expires_at_ms: expiresAtMs,
    });
  }

  #sendSettings(requestId: string, result?: LiveSettingUpdateReply): void {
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
      single_display: true,
      quiet_periods: this.#currentQuietPeriods(),
      pointer_speed_mode: this.#settings.pointerSpeedMode,
      enable_private_spi: this.#settings.enablePrivateSPI,
      send_system_audio: this.#settings.sendSystemAudio,
    });
  }

  #syncLauncherHistory(clear = false): void {
    if (!this.#companionCapabilities.has("launcher_history_v1")) return;
    this.#server.sendJson("launcher.history", {
      prompts: clear ? [] : (this.#memory?.launcherHistory() ?? []),
    });
  }

  #currentQuietPeriods(): SkydiveQuietPeriods {
    return {
      pointer_ms: this.#settings.pointerQuietPeriodMs,
      keyboard_ms: this.#settings.keyboardQuietPeriodMs,
      click_ms: this.#settings.clickQuietPeriodMs,
    };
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

  #rejectCapture(seq: number): void {
    this.#rejectedCaptureThrough = Math.max(this.#rejectedCaptureThrough, seq);
  }

  #acceptsCapturePart(seq: number, forAx = false): boolean {
    if (this.#captureFramesClosed) return false;
    const checkExclusion =
      this.#exclusionEpoch > 0 || this.#excludedWindowIds.length > 0;
    // A rejected capture's JPEG or legacy AX table can still arrive later.
    // After wake, require an admitted anchor for AX even on legacy peers.
    if (
      !(forAx && this.#minimumWakeFrameGen > 0) &&
      !checkExclusion &&
      seq > this.#rejectedCaptureThrough
    )
      return true;
    if (
      forAx &&
      this.#observations.hasCapture(
        seq,
        this.#minimumWakeFrameGen,
        checkExclusion ? this.#exclusionEpoch : undefined,
      )
    )
      return true;
    return this.#frameRing
      .snapshot()
      .some(
        ({ meta }) =>
          meta?.seq === seq &&
          meta.frame_gen >= this.#minimumWakeFrameGen &&
          (!checkExclusion || meta.exclusion_epoch === this.#exclusionEpoch),
      );
  }

  #reopenCaptureFrames(): void {
    if (!this.#captureFramesClosed) return;
    this.#frameRing.clearSensitive();
    this.#exclusionEpoch += 1;
    this.#captureFramesClosed = false;
    if (this.#companionConnected && this.#server.isClientConnected) {
      this.#server.sendJson("ui.excluded_windows", {
        window_ids: this.#excludedWindowIds,
        exclusion_epoch: this.#exclusionEpoch,
      });
    }
  }

  #clearIdleHibernateTimer(): void {
    if (this.#idleHibernateTimer !== undefined) {
      clearTimeout(this.#idleHibernateTimer);
      this.#idleHibernateTimer = undefined;
    }
  }

  #resetOrphanWorkingStateIfIdle(reason: string, forceSendIdle = false): void {
    if (
      this.isRunning ||
      this.#loop.hasActiveTask ||
      this.#loop.state !== "idle" ||
      this.#activeDirectActionCount > 0 ||
      this.#executor.hasPendingConfirmation
    ) {
      return;
    }
    // Only reset genuinely stranded active turn states (`thinking`/`working`/`waiting`
    // or a stale `launcher.working` flag). Never clobber hands-free `.listening`,
    // `.error`, `.done`, or `.paused` HUD states [WHI-2025].
    const wasWorking =
      this.#buddyState === "thinking" ||
      this.#buddyState === "working" ||
      this.#buddyState === "waiting" ||
      (this.#buddyState === "idle" && this.#launcher.working);
    if (!wasWorking && !forceSendIdle) {
      return;
    }
    if (wasWorking) {
      this.#buddyState = "idle";
      this.#launcher.working = false;
    }
    if (this.#server.isClientConnected && !this.#retiring) {
      this.#server.sendJson("computer.label.updated", {
        state: "idle",
        label: "Ready",
      });
    }
    if (wasWorking) {
      this.#emitStatus();
      this.#armIdleHibernateIfEligible(reason);
    }
  }

  #armIdleHibernateIfEligible(reason: string): void {
    this.#clearIdleHibernateTimer();
    if (!this.isRunning && this.#loop.state === "idle") {
      void this.#loop.maybeRunAotIdleCompaction();
    }
    if (
      !this.#companionConnected ||
      !this.#server.isClientConnected ||
      this.isRunning ||
      this.#loop.hasActiveTask
    ) {
      return;
    }
    if (!this.#launcher.visible && this.#windowShareCaptureActive) {
      void this.drainAndHibernateCapture("window_share_active");
      return;
    }
    if (
      this.#capturePowerState === "hibernated" ||
      this.#capturePowerState === "draining"
    ) {
      return;
    }
    if (this.#idleCaptureHibernateMs <= 0) return;
    if (this.#launcher.visible && !this.#canHibernateWhenVisible()) {
      return;
    }
    this.#idleHibernateTimer = setTimeout(() => {
      this.#idleHibernateTimer = undefined;
      if (
        !this.#companionConnected ||
        !this.#server.isClientConnected ||
        this.isRunning ||
        this.#loop.hasActiveTask
      ) {
        return;
      }
      if (this.#launcher.visible) {
        if (this.#canHibernateWhenVisible()) {
          void this.drainAndHibernateCapture("idle_visible", undefined, {
            allowWhenVisible: true,
          });
        }
        return;
      }
      void this.drainAndHibernateCapture(reason);
    }, this.#idleCaptureHibernateMs);
    this.#idleHibernateTimer.unref?.();
  }

  #flushCaptureStateWaiters(state: CaptureStateData | undefined): void {
    if (this.#captureStateWaiters.size === 0) return;
    for (const waiter of [...this.#captureStateWaiters]) {
      waiter(state);
    }
  }

  #updateLauncherFromBuddy(state: SkydiveBuddyState): void {
    this.#launcher.working =
      state === "thinking" || state === "working" || state === "waiting";
  }

  #recordInMemorySessionHistory(
    turnId: string,
    userText: string,
    collector: ActiveTurnCollector,
    ok: boolean,
    cancelledReason?: string,
  ): void {
    const replies = [...collector.replies];
    if (
      collector.doneSummary &&
      collector.doneSummary !== "Done" &&
      replies.at(-1) !== collector.doneSummary
    ) {
      replies.push(collector.doneSummary);
    }
    const executedCommands = collector.records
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
      cancelledReason === "nack:user_takeover"
        ? "paused_by_user"
        : cancelledReason
          ? "stopped"
          : ok
            ? "completed"
            : "incomplete";
    this.#sessionHistory.push(
      createTaggedSessionHistoryEntry({
        turnId,
        userText,
        outcome,
        executedCommands,
        summary: [...new Set(replies)].join("\n").slice(-4096) || undefined,
        timestampMs: this.#clock(),
      }),
    );
    if (this.#sessionHistory.length > 6) {
      this.#sessionHistory = this.#sessionHistory.slice(-6);
    }
  }

  async #probeServerLoadsIdle(
    signal?: AbortSignal,
  ): Promise<boolean | undefined> {
    if (this.#modelClient.resolvedConfig.fetchFn !== undefined) {
      return undefined;
    }
    return this.#modelClient.probeLoadsIdle(signal);
  }

  #emitStatus(): void {
    const status = this.getStatus();
    for (const listener of this.#statusListeners) {
      try {
        listener(status);
      } catch {
        // Isolate status listener errors.
      }
    }
  }
}

export { LiveSkydiveHost as SkydiveHost };
