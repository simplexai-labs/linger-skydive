import { randomUUID } from "node:crypto";
import { EventEmitter } from "node:events";
import {
  DisplayFrameFence,
  FrameRing,
  MultiDisplayComposition,
  resolveEffectiveCoordinateSpace,
} from "../display/composition.js";
import {
  FakeModelAdapter,
  createModelAdapter,
  supportsCodexCommandStream,
  type ModelAdapter,
  type ModelAdapterConfig,
} from "../models/adapters.js";
import {
  BINARY_KIND_JPEG,
  BINARY_KIND_MIC_PCM16,
  BINARY_KIND_ROI_JPEG,
  BINARY_KIND_TTS_PCM16,
  PROTECTED_MAC_BUNDLE_IDS,
  SKYDIVE_PROTOCOL_VERSION,
  createNoopLogger,
  isProtectedBundleId,
  type AuthData,
  type VoicePartialData,
  type CompanionToHostMessage,
  type SkydiveAnchor,
  type SkydiveAudioOutputRoute,
  type SkydiveBinaryFrame,
  type SkydiveBuddyState,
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
  HeuristicFastDecider,
  ModelFastDecider,
  type FastDecider,
} from "../safety/fast-decider.js";
import { SafetyGate } from "../safety/safety-gate.js";
import { AppNotesStore } from "../settings/app-notes.js";
import {
  applySkydiveSettingUpdate,
  buildSkydiveSettingsSections,
  createSkydiveSettingsState,
  type SkydiveSettingsState,
} from "../settings/schema.js";
import { SkydiveControlServer } from "../transport/uds-server.js";
import {
  ClauseTracker,
  finalVoiceClause,
  isVoicePlanCandidate,
  reviseWeekday,
  voiceAppBundles,
  type Prep,
  type PartialCadence,
  VoiceIntentRouter,
  VoiceSessionController,
  normalizeTranscriptForRouteCache,
  routeDecisionToScriptedLines,
  type SkydiveVoiceRuntimeConfig,
  type SttAdapter,
  type TtsAdapter,
  type VoiceRouteDecision,
  type VoiceRouterModel,
  type XaiLiveEndpointConfig,
} from "../voice/index.js";
import type { VoiceDraft } from "./voice-draft.js";
import { prepareVoiceStep } from "./voice-step.js";
import { InstantCommandMatcher } from "./instant-commands.js";
import { resolveTier0Command } from "./tier0-resolver.js";
import {
  PlannerLoop,
  type PlannerDispatchSink,
  type TurnRunResult,
} from "./planner-loop.js";

interface EarlyTask {
  readonly id: number;
  readonly key: string;
  readonly abort: AbortController;
  sent: boolean;
  running: boolean;
  confirmed?: boolean;
  result?: Promise<TurnRunResult | undefined>;
}

const DEFAULT_SPEAKER_ECHO_TAIL_MS = 450;
const PCM16_24K_BYTES_PER_MS = 48;

export interface SkydiveEngineOptions {
  readonly enabled?: boolean;
  readonly socketPath?: string;
  readonly baseDir?: string;
  readonly authToken?: string;
  readonly authTimeoutMs?: number;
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
  readonly nowMs?: () => number;
}

export class SkydiveEngine extends EventEmitter {
  readonly #logger: SkydiveLogger;
  readonly #nowMs: () => number;
  readonly #server: SkydiveControlServer;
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
  #sessionHistory: {
    readonly userText: string;
    readonly outcome: "completed" | "paused_by_user" | "stopped" | "incomplete";
    readonly executedCommands: readonly string[];
    readonly summary?: string;
    readonly timestampMs: number;
  }[] = [];
  #launcherState: SkydiveLauncherState = "closed";
  #buddyState: SkydiveBuddyState = "idle";
  #settingsReady = true;
  #companionConnected = false;
  #companionCapabilities = new Set<string>();
  #clauses = new ClauseTracker();
  #early?: EarlyTask;
  #draft?: {
    id: number;
    text: string;
    timer: ReturnType<typeof setTimeout>;
    plan?: VoiceDraft;
  };
  #draftAttempts = 0;
  #updatingTask = false;
  #routeAbort?: AbortController;
  #priorVoiceGoal?: { text: string; at: number };
  #companionMicState: SkydiveMicState = "off";
  #companionSpeaking = false;
  #companionPlayedMs = 0;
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
        readonly localLive: boolean;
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

    this.#server = new SkydiveControlServer({
      socketPath: options.socketPath,
      baseDir: options.baseDir,
      authToken: options.authToken,
      authTimeoutMs: options.authTimeoutMs,
      logger: this.#logger,
    });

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
      },
      sendCommands: (data) => {
        const task = this.#early;
        if (!task?.running)
          return this.#server.sendJson("computer.commands", data);
        if (task.sent || task.abort.signal.aborted || !this.#earlyEnabled())
          return false;
        task.sent = this.#server.sendJson("computer.commands", data);
        return task.sent;
      },
      sendHold: (data) => {
        if (!this.#companionCapabilities.has("hold_epoch")) return false;
        return this.#server.sendJson("computer.hold", data);
      },
      sendInspectRequest: (data) =>
        this.#server.sendJson("computer.inspect.request", data),
      sendConfirmRequest: (confirmId, cmdId, summary, countdownS) => {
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
      enableLivePartials: () => this.#earlyEnabled(),
      onLivePartial: (text, ms, id) =>
        this.#handlePartial(
          {
            text,
            utterance_id: id,
            revision: Math.round(ms * 1000) + 1,
            audio_end_ms: ms,
          },
          "pcm",
        ),
      onTranscript: (text) => {
        this.emit("voiceTranscript", text);
        void this.#handleVoiceUtterance(
          text,
          {},
          this.#voice.voiceMode === "local-live"
            ? this.#voice.currentUtterance || undefined
            : undefined,
        );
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
      onExecuteDelegatedTurn: (req) =>
        this.runTurn(req.instruction, { mode: req.mode }),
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

  get socketPath(): string {
    return this.#server.socketPath;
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
    return this.#server;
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

  #buildSessionContext(): string | undefined {
    const now = this.#nowMs();
    const ttlMs = 15 * 60 * 1000;
    this.#sessionHistory = this.#sessionHistory.filter(
      (entry) => now - entry.timestampMs <= ttlMs,
    );
    if (this.#sessionHistory.length === 0) return undefined;

    const lines: string[] = ["Recent session context:"];
    for (const entry of this.#sessionHistory.slice(-4)) {
      const cmds =
        entry.executedCommands.length > 0
          ? ` | executed: ${entry.executedCommands.slice(-8).join("; ")}`
          : "";
      const summary =
        entry.summary && entry.summary.trim().length > 0 && entry.summary !== "Done"
          ? ` | result: ${entry.summary.trim()}`
          : "";
      if (entry.outcome === "paused_by_user") {
        lines.push(
          `- Previous task (PAUSED when user took over mouse/keyboard): "${entry.userText}"${cmds}`,
        );
      } else {
        lines.push(
          `- Earlier task (${entry.outcome}): "${entry.userText}"${cmds}${summary}`,
        );
      }
    }
    const latest = this.#sessionHistory[this.#sessionHistory.length - 1];
    if (latest?.outcome === "paused_by_user") {
      lines.push(
        "If the user is asking to continue or follow up on the paused task, resume it directly from the current screen state without repeating steps that are already complete.",
      );
    }
    return lines.join("\n");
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
    this.#sessionHistory.push({
      userText: trimmed,
      outcome,
      executedCommands,
      summary: result.doneSummary,
      timestampMs: this.#nowMs(),
    });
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
    this.#resetVoiceTask();
    this.#clauses = new ClauseTracker();
    this.#abortStreamingTts();
    this.#voice.setSttAdapter(adapter);
  }

  setTtsAdapter(adapter: TtsAdapter | undefined): void {
    this.#abortStreamingTts();
    this.#voice.setTtsAdapter(adapter);
  }

  async reconfigureVoice(override?: SkydiveVoiceRuntimeConfig): Promise<void> {
    this.#resetVoiceTask();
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
      this.#lastError?.startsWith("local_voice_") ||
      this.#lastError === "ptt_stt_unconfigured"
    ) {
      this.#lastError = undefined;
    }
    const previousSource = this.#resolvedVoiceSttMode();
    await this.#voice.reconfigure(resolved);
    if (previousSource !== this.#resolvedVoiceSttMode())
      this.#clauses = new ClauseTracker();
    if (this.#server.isClientConnected) {
      this.#server.sendJson("settings.response", {
        request_id: randomUUID(),
        voice_stt_mode: this.#resolvedVoiceSttMode(),
        voice_partial_enabled:
          this.#settings.voiceEarlyActions &&
          this.#voice.voiceMode === "local-live",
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
    this.#resetVoiceTask();
    this.#releaseSpeechHold();
    this.#voiceRouter.reset();
    this.#clearPlaybackEchoState();
    this.#abortStreamingTts();
    this.#planner.cancelActiveTurn(reason);
    this.#planner.getModelAdapter().release?.();
    if (this.#server.isClientConnected) {
      this.#server.sendJson("turn.cancel", { reason });
      this.#server.sendJson("audio.clear", { reason: "stop" });
      this.#server.sendJson("session.stop", { reason });
    }
    this.#companionConnected = false;
    this.#companionCapabilities.clear();
    this.#companionMicState = "off";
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
    this.#launcherState = "closed";
    this.#server.sendJson("ui.visibility", { visible: false });
    this.#emitStatus();
  }

  stopSession(reason: SkydiveStopReason = "user_stop"): void {
    this.#resetVoiceTask();
    this.#releaseSpeechHold();
    this.#voiceRouter.reset();
    this.#clearPlaybackEchoState();
    this.#abortStreamingTts();
    this.#voice.resetSession();
    this.#cancelTurnWithCompanion(reason);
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
    if (
      [
        "mode",
        "voiceMode",
        "voiceEarlyActions",
        "provider",
        "modelName",
        "baseUrl",
        "supportsVision",
      ].includes(id)
    )
      this.#resetVoiceTask();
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
        this.#planner.setModelAdapter(nextModel);
        this.#safetyGate = this.#buildSafetyGateForModel(nextModel);
        this.#planner.setSafetyGate(this.#safetyGate);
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
        this.#cancelDraft();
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
          sttAdapter: this.#voice.sttAdapter,
          ttsAdapter: this.#voice.ttsAdapter,
        });
      }
    }
    this.emit("settingsUpdated", this.#settings);

    if (this.#companionConnected) {
      if (
        [
          "mode",
          "displayFrameRate",
          "voiceMode",
          "voiceEarlyActions",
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
          voice_partial_enabled:
            this.#settings.voiceEarlyActions &&
            this.#settings.voiceMode === "local-live",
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
    this.#resetVoiceTask();
    this.#lastError = undefined;
    this.#planner.setModelAdapter(adapter);
    this.#safetyGate = this.#buildSafetyGateForModel(adapter);
    this.#planner.setSafetyGate(this.#safetyGate);
    this.#emitStatus();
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
      readonly voiceLaunchBundle?: string;
      readonly allowSpokenReply?: boolean;
      readonly voiceDraft?: VoiceDraft;
      readonly voiceContinuation?: boolean;
    } = {},
  ): Promise<TurnRunResult> {
    if (!options.voiceContinuation) this.#resetVoiceTask();
    this.#activeTurnAllowSpokenReply =
      options.allowSpokenReply ??
      (this.#voice.voiceMode !== "off" && this.#voice.voiceMode !== "xai-live");
    const effectiveMode = options.mode ?? this.#settings.mode;
    let instant:
      | ReturnType<InstantCommandMatcher["prepare"]>
      | { readonly scriptedInstantLines: readonly string[] };
    let singleActionConfirmed = options.singleActionConfirmed === true;
    if (
      options.scriptedInstantLines &&
      options.scriptedInstantLines.length > 0
    ) {
      instant = { scriptedInstantLines: options.scriptedInstantLines };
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

    const sessionContext = this.#buildSessionContext();
    const result = await this.#planner.runTurn({
      userText: prompt,
      voiceContinuation: options.voiceContinuation,
      voiceDraft: options.voiceDraft,
      voiceLaunchBundle: options.voiceLaunchBundle,
      mode: effectiveMode,
      coordinateSpace: this.#settings.coordinateSpace,
      requiresVision: textOnlyFallback ? false : options.requiresVision,
      systemPrompt: effectiveSystemPrompt,
      sessionContext,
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
    if (!result.ok && result.error) {
      this.#lastError = result.error;
    } else {
      this.#lastError = undefined;
    }
    this.#recordSessionTurn(prompt, result);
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
      if (this.#planner.getModelAdapter() === fake) {
        this.#planner.setModelAdapter(prevModel);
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
      this.#resetVoiceTask();
      this.#clauses = new ClauseTracker();
      this.#companionConnected = true;
      this.#companionCapabilities = new Set(auth.capabilities ?? []);
      this.#companionMicState = "off";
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
        visible: false,
        voice_stt_mode: this.#resolvedVoiceSttMode(),
        voice_partial_enabled:
          this.#settings.voiceEarlyActions &&
          this.#voice.voiceMode === "local-live",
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
          ...(this.#companionCapabilities.has("voice_partial_v1")
            ? ["voice_partial_v1"]
            : []),
        ],
        protected_bundle_ids: PROTECTED_MAC_BUNDLE_IDS,
        frame_rate: this.#settings.displayFrameRate,
        shows_cursor: this.#settings.compositeVideoCursor,
        quiet_periods: this.#currentQuietPeriods(),
        pointer_speed_mode: this.#settings.pointerSpeedMode,
        enable_private_spi: this.#settings.enablePrivateSPI,
      });
      this.#server.sendJson("permissions.get", {});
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
      this.#resetVoiceTask();
      this.#companionConnected = false;
      this.#companionCapabilities.clear();
      this.#companionMicState = "off";
      this.#clearPlaybackEchoState();
      this.#audioOutputRoute = "speaker";
      this.#launcherState = "closed";
      this.#cancelSpeculativeRoute();
      this.#releaseSpeechHold();
      this.#abortStreamingTts();
      this.#voice.resetSession();
      this.#planner.cancelActiveTurn("companion_disconnected");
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
        const previousPid = this.#composition.capturePid;
        const { displayChanged } = this.#composition.updateFromMeta(msg.data);
        if (displayChanged || previousPid !== msg.data.capture_pid)
          this.#cancelDraft();
        if (
          isProtectedBundleId(msg.data.frontmost_bundle_id) ||
          isProtectedBundleId(msg.data.capture_bundle_id) ||
          msg.data.secure_input
        ) {
          this.#cancelDraft();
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
        this.#resetVoiceTask();
        if (msg.data.reason === "user_takeover") {
          if (this.#planner.hasPendingConfirm || !this.#planner.isRunning) {
            this.#planner.cancelActiveTurn("user_takeover");
            this.#buddyState = "paused";
          }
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
        this.#buddyState = msg.data.state;
        this.#settingsReady = msg.data.settings_ready;
        this.#launcherState = msg.data.working
          ? "working"
          : msg.data.visible
            ? "visible"
            : "closed";
        this.#emitStatus();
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
        if (!msg.data.commit && this.#voice.hasSttAdapter)
          this.#resetVoiceTask();
        void this.#voice.handleAudioEnd(msg.data.commit);
        break;
      }

      case "voice.partial": {
        if (this.#resolvedVoiceSttMode() === "native")
          this.#handlePartial(msg.data);
        break;
      }
      case "voice.cancel": {
        if (
          this.#resolvedVoiceSttMode() === "native" &&
          this.#companionCapabilities.has("voice_partial_v1") &&
          msg.data.utterance_id >= this.#clauses.currentId
        ) {
          this.#clauses.close(msg.data.utterance_id);
          this.#resetVoiceTask();
          this.#releaseSpeechHold();
        }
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
          this.#resetVoiceTask();
          this.#cancelTurnWithCompanion(msg.data.reason);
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
        if (msg.data.playing) {
          this.#companionSpeaking = true;
          this.#agentPlaybackTailUntilMs = 0;
        } else {
          this.#companionSpeaking = false;
          this.#companionPlayedMs = 0;
          this.#estimatedPcmPlayoutEndMs = 0;
          const tailMs =
            this.#audioOutputRoute === "headphones"
              ? 0
              : Math.max(0, msg.data.tail_ms ?? 0);
          this.#agentPlaybackTailUntilMs =
            tailMs > 0 ? this.#nowMs() + tailMs : 0;
        }
        this.emit("playbackState", msg.data);
        break;
      }

      case "audio.playback.state": {
        const wasSpeaking = this.#companionSpeaking;
        const route = msg.data.route;
        if (route === "speaker" || route === "headphones") {
          this.#audioOutputRoute = route;
        }
        this.#companionSpeaking = msg.data.speaking;
        this.#companionPlayedMs = msg.data.speaking ? msg.data.played_ms : 0;
        if (msg.data.speaking) {
          this.#agentPlaybackTailUntilMs = 0;
        } else if (wasSpeaking) {
          this.#estimatedPcmPlayoutEndMs = 0;
          const tailMs =
            this.#audioOutputRoute === "headphones"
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
          void this.#handleVoiceUtterance(
            msg.data.text,
            {
              targetBundleId: msg.data.target_bundle_id,
              targetPid: msg.data.target_pid,
              submittedMonotonicMs: msg.data.submitted_monotonic_ms,
            },
            msg.data.utterance_id,
          );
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
    if (this.#audioOutputRoute === "headphones") {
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
    this.#routeAbort?.abort();
    this.#cancelDraft();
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
      this.#early ||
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
    const localLive = this.#earlyEnabled();
    const promise = this.#voiceRouter.classify(
      text,
      {
        localLive,
        activeTaskRunning: this.#planner.isRunning,
        frontmostApp: this.#composition.frontmostApp,
      },
      abort.signal,
    );
    this.#speculativeRoute = { gen, normalizedText, localLive, abort, promise };
  }

  #cancelSpeculativeRoute(): void {
    const prev = this.#speculativeRoute;
    this.#speculativeRoute = undefined;
    if (prev) {
      prev.abort.abort(new Error("speculative_route_cancelled"));
    }
  }

  #earlyEnabled(): boolean {
    return (
      this.#enabled &&
      this.#settings.mode === "drive" &&
      this.#voice.voiceMode === "local-live" &&
      this.#settings.voiceEarlyActions &&
      this.#companionCapabilities.has("voice_partial_v1") &&
      !this.#voiceRouter.isDictationActive &&
      !this.#isSpeakerEchoGated()
    );
  }

  #cancelEarly(): void {
    const task = this.#early;
    this.#early = undefined;
    if (!task) return;
    task.abort.abort();
    if (task.running) this.#cancelTurnWithCompanion("voice_correction");
  }

  #cancelDraft(): void {
    const current = this.#draft;
    this.#draft = undefined;
    if (!current) return;
    clearTimeout(current.timer);
    current.plan?.cancel();
  }

  #scheduleDraft(snapshot: VoicePartialData): void {
    const text = snapshot.text.trim();
    const id = snapshot.utterance_id;
    if (this.#draft?.id === id && this.#draft.text === text) return;
    this.#cancelDraft();
    // Drafts are only for the local adapter. Defer to an explicitly configured
    // router and never send extra partials to a remote planner.
    if (
      !this.#settings.speculativeVoicePrefetch ||
      this.#isPlannerEndpointRemote?.(this.#settings) ||
      !this.#planner.getModelAdapter().supportsVoiceStep ||
      this.#voiceRouter.hasDedicatedModel ||
      this.#draftAttempts >= 4 ||
      !isVoicePlanCandidate(text, this.#updatingTask)
    )
      return;
    const timer = setTimeout(() => {
      const pending = this.#draft;
      if (
        pending?.timer !== timer ||
        !this.#earlyEnabled() ||
        (this.#early && !this.#early.confirmed) ||
        this.#planner.hasPendingConfirm ||
        this.#composition.secureInput ||
        isProtectedBundleId(this.#composition.frontmostBundleId)
      )
        return;
      // Let the previous cancelled turn publish its receipt/context first.
      try {
        const plan = this.#planner.prepareVoiceDraft(
          text,
          this.#settings.coordinateSpace,
          this.#settings.systemPrompt || undefined,
          this.#buildSessionContext(),
        );
        if (plan) {
          this.#draftAttempts++;
          pending.plan = plan;
          this.#logger.info("skydive.voice.draft_started", {
            utterance_id: id,
            revision: snapshot.revision,
          });
        }
      } catch {
        this.#logger.warn("skydive.voice.draft_unavailable", {
          utterance_id: id,
        });
      }
    }, 45);
    timer.unref?.();
    this.#draft = { id, text, timer };
  }

  #takeDraft(id: number | undefined, text: string): VoiceDraft | undefined {
    const pending = this.#draft;
    if (!pending) return;
    if (
      id !== pending.id ||
      text !== pending.text ||
      !this.#earlyEnabled() ||
      !this.#settings.speculativeVoicePrefetch ||
      this.#composition.secureInput ||
      isProtectedBundleId(this.#composition.frontmostBundleId)
    ) {
      this.#cancelDraft();
      return;
    }
    clearTimeout(pending.timer);
    this.#draft = undefined;
    return pending.plan;
  }

  #resetVoiceTask(): void {
    this.#cancelDraft();
    this.#routeAbort?.abort();
    this.#cancelSpeculativeRoute();
    this.#cancelEarly();
    this.#clauses.close();
    this.#priorVoiceGoal = undefined;
  }

  #handlePartial(
    snapshot: VoicePartialData,
    source: "native" | "pcm" = "native",
  ): void | PartialCadence {
    if (!this.#earlyEnabled()) return;
    const update = this.#clauses.accept(snapshot, source);
    if (!update) return;
    const { clause, stable, changed, fresh, key } = update;
    if (fresh) {
      this.#cancelDraft();
      this.#draftAttempts = 0;
      this.#updatingTask = this.#planner.isHeld;
      this.#routeAbort?.abort();
      this.#cancelEarly();
    }
    if (clause.control === "stop") {
      this.stopSession("user_stop");
      return;
    }
    if (changed || clause.corrected) {
      this.#cancelSpeculativeRoute();
      // Preserve a dispatched receipt across suffix rewrites. A changed
      // hypothesis must never cause a second speculative dispatch.
      if (
        this.#early &&
        !this.#early.sent &&
        (changed || clause.control === "hold")
      )
        this.#cancelEarly();
      if (
        this.#early?.sent &&
        this.#early.running &&
        changed &&
        this.#early.key !== JSON.stringify(clause.prep)
      ) {
        this.#early.abort.abort();
        this.#cancelTurnWithCompanion("voice_correction");
      }
      if (
        clause.corrected &&
        this.#planner.isRunning &&
        !this.#planner.isCancelling &&
        !this.#early?.running
      ) {
        this.#cancelTurnWithCompanion("voice_correction");
      }
    }
    if (this.#early?.confirmed) {
      // Only plan the remainder when the first command was acknowledged.
      if (
        clause.rest &&
        this.#early.key === JSON.stringify(clause.prep) &&
        (clause.prep?.kind !== "app" ||
          this.#composition.frontmostBundleId ===
            voiceAppBundles[clause.prep.app])
      )
        this.#scheduleDraft({ ...snapshot, text: clause.rest });
      else this.#cancelDraft();
      return "settled";
    }
    if (!this.#early && !clause.prep && clause.control === "listen")
      this.#scheduleDraft(snapshot);
    else this.#cancelDraft();
    if (!stable || !clause.prep || this.#early) {
      if (
        /^(?:\u8f93\u5165|\u542c\u5199|\u5199\u4e0b|type\b|dictate\b)/iu.test(
          clause.text,
        )
      )
        return "literal";
      if (
        key ||
        (clause.control === "hold" &&
          !/^(?:\u4e0d\u8981|\u522b)/u.test(clause.text))
      )
        return "verify";
      return;
    }
    if (this.#planner.isRunning && !this.#planner.isCancelling) {
      if (!this.#planner.isHeld) return;
      this.#cancelTurnWithCompanion("voice_correction");
    }
    const task: EarlyTask = {
      id: snapshot.utterance_id,
      key,
      abort: new AbortController(),
      sent: false,
      running: false,
    };
    this.#early = task;
    this.#cancelSpeculativeRoute();
    task.result = this.#executeVoiceStep(task, clause.prep);
    return "verify";
  }

  async #executeVoiceStep(
    task: EarlyTask,
    prep: Prep,
  ): Promise<TurnRunResult | undefined> {
    try {
      const step = await prepareVoiceStep(
        prep,
        this.#frameRing,
        this.#planner.getModelAdapter(),
        this.#settings.coordinateSpace,
        task.abort.signal,
      );
      if (
        !step ||
        !step.current() ||
        !this.#earlyEnabled() ||
        (this.#planner.isRunning && !this.#planner.isCancelling)
      )
        return;
      const current = () =>
        this.#early === task && this.#earlyEnabled() && step.current();
      task.running = true;
      const result = await this.#planner.runTurn({
        userText: step.line,
        mode: "drive",
        coordinateSpace: this.#settings.coordinateSpace,
        requiresVision: false,
        scriptedInstantLines: [step.line],
        voiceLaunchBundle: step.bundle,
        singleActionConfirmed: true,
        maxTurns: 1,
        awaitCommandResults: true,
        enableLiveTyping: false,
        earlyVoice: current,
      });
      const receipt = result.records.find(
        (record) => record.executed && record.commandResult?.ok,
      )?.commandResult;
      if (
        receipt &&
        receipt.status !== "skipped" &&
        receipt.status !== "error" &&
        (step.bundle
          ? receipt.post_state?.app_activated === step.bundle
          : receipt.post_state?.focus_changed === true)
      ) {
        task.confirmed = true;
        if (this.#early === task) this.#recordSessionTurn(step.line, result);
      }
      this.#logger.info("skydive.voice.early_step", {
        kind: prep.kind,
        sent: task.sent,
        confirmed: !!task.confirmed,
      });
      return result;
    } catch {
      this.#logger.warn("skydive.voice.early_step_failed", { kind: prep.kind });
      return;
    } finally {
      task.running = false;
    }
  }

  async #handleVoiceUtterance(
    text: string,
    options: {
      readonly targetBundleId?: string;
      readonly targetPid?: number;
      readonly submittedMonotonicMs?: number;
      readonly voiceContinuation?: boolean;
    } = {},
    utteranceId?: number,
  ): Promise<void> {
    if (!this.#enabled) {
      this.#releaseSpeechHold();
      this.#cancelSpeculativeRoute();
      return;
    }

    if (utteranceId !== undefined && !this.#clauses.close(utteranceId)) return;
    if (this.#draft) {
      clearTimeout(this.#draft.timer);
      if (
        this.#draft.id !== utteranceId ||
        (!this.#early?.confirmed && text.trim() !== this.#draft.text)
      )
        this.#cancelDraft();
    }
    if (this.#early && this.#early.id !== utteranceId) this.#cancelEarly();
    this.#routeAbort?.abort();
    const route = new AbortController();
    this.#routeAbort = route;
    options = { ...options, voiceContinuation: true };
    let trimmed = text.trim();
    if (!trimmed) {
      this.#cancelEarly();
      this.#releaseSpeechHold();
      this.#cancelSpeculativeRoute();
      return;
    }

    this.#clearSpeechHoldTimeout();
    const localLive = this.#earlyEnabled() && utteranceId !== undefined;
    if (localLive) {
      const prior = this.#priorVoiceGoal;
      const previous =
        prior && this.#nowMs() - prior.at < 15000 ? prior.text : undefined;
      trimmed = reviseWeekday(trimmed, previous);
      const early = this.#early;
      const clause = finalVoiceClause(
        trimmed,
        previous,
        early?.sent && early.id === utteranceId ? early.key : undefined,
      );
      if (
        this.#draft &&
        this.#early?.confirmed &&
        (this.#early.key !== JSON.stringify(clause.prep) ||
          clause.rest !== this.#draft.text)
      )
        this.#cancelDraft();
      if (clause.control === "stop") {
        this.stopSession("user_stop");
        return;
      }
      if (clause.control === "hold") {
        this.#cancelEarly();
        this.#cancelSpeculativeRoute();
        this.#cancelTurnWithCompanion("voice_correction");
        return;
      }
      if (
        early &&
        early.id === utteranceId &&
        early.key === JSON.stringify(clause.prep)
      ) {
        const result = await early.result;
        if (route.signal.aborted) return;
        this.#early = undefined;
        if (early.sent && !early.confirmed) {
          // The OS may already have acted. Never automatically replay an
          // ambiguous command on a timeout, a NACK or an unexpected bundle.
          this.#server.sendJson("computer.label.updated", {
            state: "idle",
            label: "Check the last action before continuing.",
          });
          this.emit("turnCompleted", {
            turnId: result?.turnId ?? randomUUID(),
            records: result?.records ?? [],
            parseErrors: result?.parseErrors ?? [],
            ...result,
            ok: false,
            error: "unverified_voice_action",
          } satisfies TurnRunResult);
          return;
        }
        if (early.confirmed) {
          trimmed = clause.rest;
          options = {
            voiceContinuation: true,
            submittedMonotonicMs: options.submittedMonotonicMs,
          };
          if (!trimmed) {
            this.#priorVoiceGoal = {
              text:
                clause.prep?.kind === "app"
                  ? "open " + clause.prep.app
                  : clause.text,
              at: this.#nowMs(),
            };
            this.emit("turnCompleted", result);
            return;
          }
        }
      } else {
        this.#cancelEarly();
      }
      if (clause.prep?.kind === "app" && !clause.rest && trimmed) {
        trimmed = "\u6253\u5f00" + clause.prep.app;
        this.#priorVoiceGoal = { text: trimmed, at: this.#nowMs() };
        this.#cancelSpeculativeRoute();
        if (this.#planner.isRunning)
          this.#cancelTurnWithCompanion("voice_correction");
        const result = await this.runTurn(trimmed, {
          ...options,
          requiresVision: false,
          maxTurns: 1,
          singleActionConfirmed: true,
          voiceLaunchBundle: voiceAppBundles[clause.prep.app],
          scriptedInstantLines: [
            "open " + JSON.stringify(voiceAppBundles[clause.prep.app]),
          ],
        });
        this.emit("turnCompleted", result);
        return;
      }
      this.#priorVoiceGoal =
        /\u8f93\u5165|\u542c\u5199|[“”"「」]/u.test(trimmed) ||
        trimmed.length > 1024
          ? undefined
          : { text: trimmed, at: this.#nowMs() };
    } else {
      this.#cancelEarly();
    }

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
        this.#cancelDraft();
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
    if (localLive || this.#voiceRouter.isConfigured) {
      const normalized = normalizeTranscriptForRouteCache(trimmed);
      let decision: VoiceRouteDecision;
      const spec = this.#speculativeRoute;
      if (
        spec &&
        !spec.abort.signal.aborted &&
        spec.localLive === localLive &&
        spec.normalizedText === normalized
      ) {
        this.#speculativeRoute = undefined;
        route.signal.addEventListener("abort", () => spec.abort.abort(), {
          once: true,
        });
        const candidate = await spec.promise;
        if (route.signal.aborted) return;
        decision = this.#voiceRouter.commitDecision(candidate);
        this.#logger.info("skydive.voice.speculative_route_hit", {
          intent: decision.intent,
          gen: spec.gen,
        });
      } else {
        this.#cancelSpeculativeRoute();
        const candidate = await this.#voiceRouter.classify(
          trimmed,
          {
            localLive,
            activeTaskRunning: this.#planner.isRunning,
            frontmostApp: this.#composition.frontmostApp,
          },
          route.signal,
        );
        if (route.signal.aborted) return;
        decision = this.#voiceRouter.commitDecision(candidate);
      }
      if (decision.intent !== "look") this.#cancelDraft();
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
    const draft = this.#takeDraft(utteranceId, trimmed);
    try {
      const result = await this.runTurn(trimmed, {
        ...options,
        voiceDraft: draft,
      });
      this.emit("turnCompleted", result);
    } finally {
      draft?.cancel();
    }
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
  }
}
