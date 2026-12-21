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
} from "../display/composition.js";
import {
  FakeModelAdapter,
  createModelAdapter,
  isPokeSurvivorTask,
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
import type { FastDecider } from "../safety/fast-decider.js";
import { GuardianClassifier } from "../safety/safety-gate.js";
import { AppNotesStore } from "../settings/app-notes.js";
import {
  applySkydiveSettingUpdate,
  buildSkydiveSettingsSections,
  createSkydiveSettingsState,
  type SkydiveSettingsState,
} from "../settings/schema.js";
import { SkydiveControlServer } from "../transport/uds-server.js";
import {
  VoiceIntentRouter,
  VoiceSessionController,
  isSpokenStop,
  normalizeTranscriptForRouteCache,
  routeDecisionToScriptedLines,
  type SkydiveVoiceRuntimeConfig,
  type SttAdapter,
  type TtsAdapter,
  type VoiceRouteDecision,
  type VoiceRouterModel,
  type XaiLiveEndpointConfig,
} from "../voice/index.js";
import {
  InstantCommandMatcher,
  asksOnlyForAnnotation,
  isStandaloneConversation,
  observationRequest,
} from "./instant-commands.js";
import { requestsFieldEntry, activationRequest } from "./single-activation.js";
import { prepareTier0Command } from "./tier0-resolver.js";
import {
  PlannerLoop,
  type PlannerDispatchSink,
  type TurnRunResult,
} from "./planner-loop.js";

const DEFAULT_SPEAKER_ECHO_TAIL_MS = 450;
const PCM16_24K_BYTES_PER_MS = 48;

export interface SkydiveEngineOptions extends AccountStorageOptions {
  readonly enabled?: boolean;
  readonly socketPath?: string;
  readonly baseDir?: string;
  readonly authToken?: string;
  readonly authTimeoutMs?: number;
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
  readonly commandResultTimeoutMs?: number;
  readonly turnTimeoutMs?: number;
  readonly maxTurns?: number;
  readonly settleTimeoutMs?: number;
  readonly nowMs?: () => number;
}

interface SettingReply {
  readonly ok: boolean;
  readonly sections: readonly SkydiveSettingsSection[];
  readonly error?: string;
}

export class SkydiveEngine extends EventEmitter {
  readonly #logger: SkydiveLogger;
  readonly #nowMs: () => number;
  readonly #server: SkydiveControlServer;
  readonly #composition = new MultiDisplayComposition();
  readonly #fence = new DisplayFrameFence(this.#composition);
  readonly #frameRing = new FrameRing(12);
  readonly #appNotes: AppNotesStore;
  readonly #storage?: AccountStorageOptions;
  #memory?: SessionMemory;
  // Native capture sends a privacy NACK instead of publishing a protected frame.
  // Keep it latched until the next verified, complete standard observation.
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
  readonly #instantMatcher = new InstantCommandMatcher();
  readonly #voiceRouter: VoiceIntentRouter;
  readonly #speechHoldTimeoutMs: number;
  readonly #voice: VoiceSessionController;
  #voiceRevision = 0;
  readonly #enableLiveTyping: boolean;
  readonly #safetyGate = new GuardianClassifier();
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
  #changingBackend = false;
  #sessionId = randomUUID();
  #sessionHistory: {
    readonly userText: string;
    readonly outcome: "completed" | "paused_by_user" | "stopped" | "incomplete";
    readonly executedCommands: readonly string[];
    readonly summary?: string;
    readonly timestampMs: number;
  }[] = [];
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
        readonly abort: AbortController;
        readonly promise: Promise<VoiceRouteDecision>;
      }
    | undefined;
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
    this.#enabled = options.enabled ?? true;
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
    this.#server = new SkydiveControlServer({
      socketPath: options.socketPath,
      baseDir: options.baseDir,
      authToken: options.authToken,
      authTimeoutMs: options.authTimeoutMs,
      logger: this.#logger,
    });

    const initialModel =
      options.modelAdapter ?? this.#buildModelFromSettings(this.#settings);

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
      },
      sendTurnCancel: (reason) => {
        if (this.#server.isClientConnected)
          this.#server.sendJson("turn.cancel", { reason });
      },
      sendCommands: (data, mouseHeld = false, receiptDeadline) => {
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
        if (!memory || !acting)
          return this.#server.sendJson("computer.commands", data);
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
        const sent = this.#server.sendJson("computer.commands", data);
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
      sendInspectRequest: (data) =>
        !this.#privacyHold &&
        this.#server.sendJson("computer.inspect.request", data),
      sendConfirmRequest: (confirmId, cmdId, summary, countdownS, binding) => {
        if (this.#privacyHold) return;
        // Inject confirmation state silently as a system note (no mid-turn
        // `response.create` to avoid speaker echo-gate stop blackouts, P1.3).
        this.#voice.noteContext(
          `On-screen confirmation requested (${confirmId}): ${summary}`,
        );
        this.#server.sendJson("confirm.request", {
          ...binding,
          confirm_id: confirmId,
          cmd_id: cmdId,
          summary,
          countdown_s: countdownS,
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
      awaitCommandResults: options.awaitCommandResults ?? false,
      commandResultTimeoutMs: this.#receiptTimeoutMs,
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
      timeoutMs:
        options.voiceRouterTimeoutMs ??
        (initialModel.provider === "codex-cli" ? 5000 : undefined),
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
        void this.#handleVoiceUtterance(text);
      },
      onRealtimeTranscript: (text, isFinal) => {
        if (this.#privacyHold) return;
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
      onSpeculativeTranscript: (text, gen) => {
        if (this.#privacyHold) return;
        this.#startSpeculativeRoute(text, gen);
      },
      onSpeculativeCancelled: () => {
        this.#cancelSpeculativeRoute();
      },
      onExecuteDelegatedTurn: (req) =>
        this.runTurn(req.instruction, { mode: req.mode }),
      onStopRequested: (reason, automatic) => {
        this.#stopSession(reason, !automatic);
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
        (cfg) =>
          this.#voiceRevision === 0 ? this.reconfigureVoice(cfg) : undefined,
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
    this.#planner.setModelAdapter(this.#buildModelFromSettings(this.#settings));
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
        entry.summary &&
        entry.summary.trim().length > 0 &&
        entry.summary !== "Done"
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
    this.#sessionHistory.push({
      userText: trimmed,
      outcome,
      executedCommands,
      summary: [...new Set(replies)].join("\n").slice(-4096) || undefined,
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
    this.#abortStreamingTts();
    this.#voice.setSttAdapter(adapter);
  }

  setTtsAdapter(adapter: TtsAdapter | undefined): void {
    this.#abortStreamingTts();
    this.#voice.setTtsAdapter(adapter);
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
      this.#lastError?.startsWith("local_voice_") ||
      this.#lastError === "ptt_stt_unconfigured"
    ) {
      this.#lastError = undefined;
    }
    await this.#voice.reconfigure(resolved);
    if (this.#voiceRevision !== revision) return;
    if (this.#server.isClientConnected) {
      this.#server.sendJson("settings.response", {
        request_id: randomUUID(),
        voice_stt_mode: this.#resolvedVoiceSttMode(),
      });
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
      ((this.#privacyHold || !this.#launcher.visible) && action === "start") ||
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
      this.#changingBackend ||
      this.#companionMicState === "muted" ||
      this.#companionMicState === "paused" ||
      this.#companionMicState === "unavailable"
    );
  }

  async start(): Promise<string> {
    if (this.#storage && !this.#memory)
      this.#memory = new SessionMemory(this.#storage);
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
    this.#voiceRevision++;
    this.#discardVoiceInput();
    this.#releaseSpeechHold();
    this.#clearPlaybackEchoState();
    this.#abortStreamingTts();
    this.#cancelTurnWithCompanion(reason);
    this.#planner.getModelAdapter().release?.();
    if (this.#server.isClientConnected) {
      this.#server.sendJson("audio.clear", { reason: "stop" });
      this.#server.sendJson("session.stop", { reason });
    }
    this.#companionConnected = false;
    this.#companionCapabilities.clear();
    this.#companionMicState = "off";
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
    this.#memory?.close();
    this.#memory = undefined;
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
    this.#launcher.visible = true;
    this.#launcher.returning = false;
    if (this.#companionConnected) this.#prepareModel();
    const opensWithVoice =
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
      this.#server.sendJson("mic.control", { action: "start" });
    }
    this.#emitStatus();
  }

  hide(): void {
    this.#launcher.visible = false;
    this.#cancelUnsubmittedVoice();
    void this.#voice.handleAudioEnd(false);
    if (this.#settings.opensWithVoice || this.#companionMicState !== "off")
      this.controlCompanionMic("stop", false);
    this.#server.sendJson("ui.visibility", { visible: false });
    this.#emitStatus();
  }

  stopSession(reason: SkydiveStopReason = "user_stop"): void {
    this.#stopSession(
      reason,
      reason === "user_stop" || reason === "escape_killswitch",
    );
  }

  #stopSession(reason: SkydiveStopReason, byUser: boolean): void {
    this.#discardVoiceInput();
    this.#releaseSpeechHold();
    this.#clearPlaybackEchoState();
    this.#abortStreamingTts();
    this.#voice.resetSession();
    this.#cancelTurnWithCompanion(reason);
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

  updateSetting(id: string, value: string): SettingReply {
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
      this.#discardVoiceInput();
      this.#cancelTurnWithCompanion("mode_changed");
      this.#frameRing.clearSensitive();
    }
    this.#memory?.saveSettings(result.nextState);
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
        ].includes(id)
      ) {
        this.#syncCompanionSettings(id === "launcherShortcut");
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
    this.#discardVoiceInput();
    this.#lastError = undefined;
    this.#planner.setModelAdapter(adapter);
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
      readonly allowSpokenReply?: boolean;
      readonly fromEditor?: boolean;
      readonly fromSpeech?: boolean;
      readonly taskId?: number;
    } = {},
  ): Promise<TurnRunResult> {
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
    const request = this.#advanceInput();
    this.#cancelSpeculativeRoute();
    if (this.#planner.isRunning)
      this.#cancelTurnWithCompanion("superseded_by_new_turn");
    this.#releaseSpeechHold();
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
    let singleActionConfirmed = options.singleActionConfirmed === true;
    if (
      !this.#screenSuspended &&
      !observation &&
      options.scriptedInstantLines &&
      options.scriptedInstantLines.length > 0
    ) {
      instant = { scriptedInstantLines: options.scriptedInstantLines };
    } else if (
      !this.#screenSuspended &&
      !recallOnly &&
      !conversationOnly &&
      !protectedTextOnly &&
      this.#settings.instantCommandsEnabled &&
      !(effectiveMode === "background" && options.targetPid !== undefined)
    ) {
      const effectiveSpace = resolveEffectiveCoordinateSpace(
        this.#settings.coordinateSpace,
        this.#planner.getModelAdapter().provider,
        this.#planner.getModelAdapter().model,
      );
      if (effectiveMode !== "guide") {
        instant = this.#instantMatcher.prepare(prompt, effectiveSpace);
      }
      if (!instant && options.requiresVision !== false) {
        const resolveInstantLines = prepareTier0Command({
          userText: prompt,
          mode: effectiveMode,
          coordinateSpace: effectiveSpace,
          frameMeta: this.#frameRing.latestComplete()?.meta,
          axElements: this.#frameRing.latestAx,
          isElementRiskyInMemory: (el, bundle) =>
            this.#safetyGate.isElementRiskyInMemory(el, bundle),
        });
        if (resolveInstantLines) {
          instant = { resolveInstantLines };
          singleActionConfirmed = true;
        }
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
    const history = protectedTextOnly
      ? undefined
      : memory
        ? memory.context(options.taskId)
        : this.#buildSessionContext();
    const sessionContext = verifyPreviousAction
      ? [
          "unverified_before_user_override: Check the fresh screen before acting. An earlier action may already have taken effect. Never repeat it blindly. Pause if the result cannot be verified.",
          history,
        ]
          .filter(Boolean)
          .join("\n")
      : history;
    const turn = memory?.beginTurn(prompt, options.taskId, options.fromEditor);
    this.#hasPendingTakeover = false;
    const gameMaxTurns =
      isPokeSurvivorTask(prompt) && effectiveMode !== "dry-run"
        ? Math.max(options.maxTurns ?? 0, 120)
        : options.maxTurns;
    const result = await this.#planner.runTurn({
      userText: prompt,
      fromSpeech: options.fromSpeech,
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
      memoryTaskId: turn?.taskId,
      targetBundleId: textOnlyFallback ? undefined : options.targetBundleId,
      targetPid: textOnlyFallback ? undefined : options.targetPid,
      submittedMonotonicMs: textOnlyFallback
        ? undefined
        : options.submittedMonotonicMs,
      maxTurns: textOnlyFallback ? 1 : gameMaxTurns,
      settleTimeoutMs: options.settleTimeoutMs,
      enableLiveTyping: options.enableLiveTyping ?? this.#enableLiveTyping,
      singleActionConfirmed: !verifyPreviousAction && singleActionConfirmed,
      ...(verifyPreviousAction ? undefined : instant),
    });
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
      this.#lastError = result.error;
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
    } else if (!this.#privacyHold && !this.#storage)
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
      empty_action_count: stats?.emptyActionCount,
      validation_retry_count: stats?.validationRetryCount,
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
      })),
    });
    if (result.ok && this.#launcher.visible) this.#prepareModel();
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

  #prepareModel(): void {
    if (
      !this.#enabled ||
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
      this.#companionMicState = "off";
      this.#clearPlaybackEchoState();
      this.#audioOutputRoute = "speaker";
      this.#sessionId = randomUUID();
      this.#launcher = { visible: false, working: false, returning: false };
      this.#lastError = undefined;
      this.#server.sendJson("session.created", {
        session_id: this.#sessionId,
        mode: this.#settings.mode,
        launcher_shortcut: this.#settings.launcherShortcut,
        protocol_version: SKYDIVE_PROTOCOL_VERSION,
        visible: false,
        voice_stt_mode: this.#resolvedVoiceSttMode(),
        capabilities: [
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
          "speech_hold_v2",
        ],
        protected_bundle_ids: PROTECTED_MAC_BUNDLE_IDS,
        frame_rate: this.#settings.displayFrameRate,
        shows_cursor: this.#settings.compositeVideoCursor,
        single_display: this.#settings.singleDisplay,
        quiet_periods: this.#currentQuietPeriods(),
        pointer_speed_mode: this.#settings.pointerSpeedMode,
        enable_private_spi: this.#settings.enablePrivateSPI,
      });
      this.#syncLauncherHistory();
      this.#server.sendJson("permissions.get", {});
      // Authentication and reconnection create a hidden session. Only an
      // explicit open may restore the user's listening preference.
      this.#prepareModel();
      this.emit("companionAuthenticated", auth);
      this.#emitStatus();
    });

    this.#server.on("disconnected", () => {
      this.#dispatchDeadlines.clear();
      this.#companionConnected = false;
      this.#companionCapabilities.clear();
      this.#companionMicState = "off";
      this.#clearPlaybackEchoState();
      this.#audioOutputRoute = "speaker";
      this.#launcher = { visible: false, working: false, returning: false };
      this.#discardVoiceInput();
      this.#releaseSpeechHold();
      this.#abortStreamingTts();
      this.#voice.resetSession();
      this.#planner.cancelActiveTurn("companion_disconnected");
      this.#composition.reset();
      if (this.#privacyHold)
        this.#privacyHold = { reason: this.#privacyHold.reason, afterSeq: -1 };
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
    this.#pendingVoiceDecision = undefined;
    this.#latestInput.abort();
    if (!this.#privacyHold || this.#privacyHold.textOnlySafe)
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

  #handleBinaryFrame(frame: SkydiveBinaryFrame): void {
    if (this.#screenSuspended && frame.kind !== BINARY_KIND_MIC_PCM16) return;
    if (this.#privacyHold) {
      if (
        frame.kind !== BINARY_KIND_JPEG ||
        !frame.payload.length ||
        frame.seq !== this.#privacyHold.candidate
      )
        return;
      this.#privacyHold = undefined;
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
        if (this.#screenSuspended) return;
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
        const { displayChanged } = this.#composition.updateFromMeta(msg.data);
        this.#frameRing.pushMeta(msg.data, msg.ts);
        if (displayChanged || msg.data.frontmost_bundle_id) {
          this.#planner.onDisplayOrAppStateChanged(
            this.#composition.frameGen,
            msg.data.frontmost_bundle_id,
            msg.data.request_id,
          );
        }
        break;
      }

      case "ax.elements": {
        if (this.#privacyHold || this.#screenSuspended) return;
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
        this.#planner.recordPhysicalInterrupt(msg.data.interrupt_monotonic_ms);
        if (msg.data.reason === "user_takeover") {
          // Cooperative shared control: yield the in-flight physical input batch,
          // wait for user input to settle, then re-inspect the fresh screen and continue.
          this.#hasPendingTakeover = true;
          this.#memory?.noteTakeover();
          this.#planner.notifyUserInteraction(
            msg.data.scope,
            msg.data.interruption_revision,
          );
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
        if (this.#launcher.visible && !msg.data.visible) {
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
        this.#emitStatus();
        break;
      }

      case "permissions.status":
      case "permissions.request": {
        const { text_only_safe, ...status } = msg.data;
        const lostScreen =
          status.screen_recording !== "granted" &&
          (this.#permissions.screen_recording === "granted" ||
            this.#frameRing.latestComplete() !== undefined);
        this.#permissions = status;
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
          this.#cancelUnsubmittedVoice();
          void this.#voice.handleAudioEnd(false);
          break;
        }
        if (this.#privacyHold || this.#micSuppressed()) break;
        // Recognition starts at key-up. Do not inherit the remaining
        // milliseconds of the timeout that began on the first syllable.
        if (this.#voice.waitsForRelease && this.#planner.isHeld)
          this.#armSpeechHoldTimeout();
        void this.#voice.handleAudioEnd(msg.data.commit);
        break;
      }

      case "voice.speech_onset": {
        if (this.#privacyHold || this.#micSuppressed()) {
          // An onset can be in flight when the screen locks. Answer its
          // token without accepting audio or starting a new utterance.
          if (this.#companionCapabilities.has("speech_hold_v2"))
            this.#planner.acknowledgeSpeech(msg.data.seq);
          break;
        }
        this.#handleVoiceSpeechOnset(msg.data.seq);
        break;
      }

      case "voice.speculative_pause": {
        if (this.#privacyHold || this.#micSuppressed()) break;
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
        if (this.#privacyHold || this.#micSuppressed()) break;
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
        if (msg.data.source === "voice" && this.#micSuppressed()) return;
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
          this.#voice.cancelActiveSpeech();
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
    this.#cancelSpeculativeRoute();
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
      const held = this.#planner.holdExecution("speech_onset", speechSeq);
      if (held) {
        this.#armSpeechHoldTimeout();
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
    if (
      !this.#enabled ||
      this.#changingBackend ||
      this.#privacyHold ||
      isProtectedBundleId(options.targetBundleId)
    ) {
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
    const request = this.#advanceInput();
    this.#pendingVoiceDecision = request;
    // A short, unambiguous spoken stop must survive an offline classifier.
    if (isSpokenStop(trimmed, this.#planner.isRunning)) {
      this.emit("voiceRouteDecision", { intent: "stop" });
      this.stopSession("user_stop");
      return;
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
        this.#planner.getModelAdapter().model,
      );
      const instant = this.#instantMatcher.prepare(trimmed, effectiveSpace);
      if (instant) {
        this.#cancelSpeculativeRoute();
        this.#voiceRouter.setDictationActive(false);
        this.#releaseSpeechHold();
        if (this.#planner.isRunning) {
          this.#cancelTurnWithCompanion("voice_correction");
        }
        const result = await this.runTurn(trimmed, {
          ...options,
          fromSpeech: true,
        });
        this.emit("turnCompleted", result);
        return;
      }
    }

    // Stage 2: Language-agnostic text-only VoiceIntentRouter (reusing
    // generation-fenced speculative route prefetch when matching).
    if (this.#voiceRouter.isConfigured) {
      const normalized = normalizeTranscriptForRouteCache(trimmed);
      let route: VoiceRouteDecision;
      const spec = this.#speculativeRoute;
      if (
        spec &&
        !spec.abort.signal.aborted &&
        spec.normalizedText === normalized
      ) {
        this.#speculativeRoute = undefined;
        const cancel = () => spec.abort.abort();
        request.addEventListener("abort", cancel, { once: true });
        route = await spec.promise.finally(() =>
          request.removeEventListener("abort", cancel),
        );
        if (request.aborted) return;
        this.#logger.info("skydive.voice.speculative_route_hit", {
          intent: route.intent,
          gen: spec.gen,
        });
      } else {
        this.#cancelSpeculativeRoute();
        route = await this.#voiceRouter.classify(
          trimmed,
          {
            activeTaskRunning: this.#planner.isRunning,
            frontmostApp: this.#composition.frontmostApp,
          },
          request,
        );
        if (request.aborted) return;
      }
      // Dictation writes to the existing insertion point. A named destination
      // requires a fresh observation even if the user was dictating before.
      const shortcut =
        route.intent === "dictate" ||
        route.intent === "press_key" ||
        route.intent === "open_app";
      const decision = this.#voiceRouter.commitDecision(
        (shortcut && observationRequest(trimmed)) ||
          (route.intent === "dictate" &&
            (requestsFieldEntry(trimmed) || activationRequest(trimmed)))
          ? { intent: "look" }
          : route,
      );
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
          fromSpeech: true,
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
    const result = await this.runTurn(trimmed, {
      ...options,
      fromSpeech: true,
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
  }
}
