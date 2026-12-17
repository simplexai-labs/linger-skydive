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
  BINARY_KIND_TTS_PCM16,
  PROTECTED_MAC_BUNDLE_IDS,
  SKYDIVE_PROTOCOL_VERSION,
  createNoopLogger,
  isProtectedBundleId,
  type AuthData,
  type CompanionToHostMessage,
  type SkydiveAnchor,
  type SkydiveBinaryFrame,
  type SkydiveBuddyState,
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
  VoiceSessionController,
  type SkydiveVoiceRuntimeConfig,
  type SttAdapter,
  type TtsAdapter,
  type XaiLiveEndpointConfig,
} from "../voice/index.js";
import { InstantCommandMatcher } from "./instant-commands.js";
import {
  PlannerLoop,
  type PlannerDispatchSink,
  type TurnRunResult,
} from "./planner-loop.js";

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
  readonly voiceConfigResolver?: (
    settings: SkydiveSettingsState,
  ) => SkydiveVoiceRuntimeConfig | Promise<SkydiveVoiceRuntimeConfig>;
  readonly isPlannerEndpointRemote?: (
    settings: SkydiveSettingsState,
  ) => boolean;
  readonly appNotesStore?: AppNotesStore;
  readonly awaitCommandResults?: boolean;
  readonly turnTimeoutMs?: number;
  readonly maxTurns?: number;
  readonly settleTimeoutMs?: number;
}

export class SkydiveEngine extends EventEmitter {
  readonly #logger: SkydiveLogger;
  readonly #server: SkydiveControlServer;
  readonly #composition = new MultiDisplayComposition();
  readonly #fence = new DisplayFrameFence(this.#composition);
  readonly #frameRing = new FrameRing(12);
  readonly #appNotes: AppNotesStore;
  readonly #instantMatcher = new InstantCommandMatcher();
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

  #settings: SkydiveSettingsState;
  #enabled: boolean;
  #sessionId = randomUUID();
  #launcherState: SkydiveLauncherState = "closed";
  #buddyState: SkydiveBuddyState = "idle";
  #settingsReady = true;
  #companionConnected = false;
  #companionCapabilities = new Set<string>();
  #companionMicState: SkydiveMicState = "off";
  #companionSpeaking = false;
  #companionPlayedMs = 0;
  #ttsSeq = 0;
  #ttsStreaming = false;
  #ttsGeneration = 0;
  #ttsAbort: AbortController | undefined;
  #ttsQueueTail: Promise<void> = Promise.resolve();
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
    this.#enabled = options.enabled ?? true;
    this.#settings = createSkydiveSettingsState(options.settings);
    this.#modelConfigResolver = options.modelConfigResolver;
    this.#voiceConfigResolver = options.voiceConfigResolver;
    this.#isPlannerEndpointRemote = options.isPlannerEndpointRemote;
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
      sendCommands: (data) => this.#server.sendJson("computer.commands", data),
      sendInspectRequest: (data) =>
        this.#server.sendJson("computer.inspect.request", data),
      sendConfirmRequest: (confirmId, cmdId, summary, countdownS) => {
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
      onSendAudioClear: (reason, clearedBeforeSeq) => {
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
        void this.runTurn(text).then((result) => {
          this.emit("turnCompleted", result);
        });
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
        this.#lastError = code;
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

  get voice(): VoiceSessionController {
    return this.#voice;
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
    const wasMicActive =
      this.#companionMicState === "listening" || this.#voice.isRecording;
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
    await this.#voice.reconfigure(resolved);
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
    this.#companionSpeaking = false;
    this.#companionPlayedMs = 0;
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
      this.#settings.voiceMode !== "off" &&
      this.#companionCapabilities.has("mic_control")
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
    this.#abortStreamingTts();
    this.#voice.resetSession();
    this.#cancelTurnWithCompanion(reason);
    this.#planner.getModelAdapter().release?.();
    this.#frameRing.clearSensitive();
    this.#buddyState = "idle";
    this.#launcherState = this.#companionConnected ? "visible" : "closed";
    if (this.#companionCapabilities.has("mic_control")) {
      this.#server.sendJson("mic.control", { action: "stop", commit: false });
    }
    this.#server.sendJson("audio.clear", {
      reason: reason === "escape_killswitch" ? "escape" : "stop",
    });
    this.#server.sendJson("session.stop", { reason });
    this.#emitStatus();
  }

  getSettings(): readonly SkydiveSettingsSection[] {
    return buildSkydiveSettingsSections(this.#settings, {
      activeDisplayLabel: `Display ${this.#composition.activeDisplayId} (${this.#composition.pixelWidth}x${this.#composition.pixelHeight})`,
      resolvedPlannerIsRemote: this.#isPlannerEndpointRemote?.(this.#settings),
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
    } = {},
  ): Promise<TurnRunResult> {
    const effectiveMode = options.mode ?? this.#settings.mode;
    let instant: ReturnType<InstantCommandMatcher["prepare"]>;
    if (
      this.#settings.instantCommandsEnabled &&
      effectiveMode !== "guide" &&
      !(effectiveMode === "background" && options.targetPid !== undefined)
    ) {
      const effectiveSpace = resolveEffectiveCoordinateSpace(
        this.#settings.coordinateSpace,
        this.#planner.getModelAdapter().provider,
      );
      instant = this.#instantMatcher.prepare(prompt, effectiveSpace);
    }

    const result = await this.#planner.runTurn({
      userText: prompt,
      mode: effectiveMode,
      coordinateSpace: this.#settings.coordinateSpace,
      requiresVision: options.requiresVision,
      systemPrompt: this.#settings.systemPrompt || undefined,
      targetBundleId: options.targetBundleId,
      targetPid: options.targetPid,
      submittedMonotonicMs: options.submittedMonotonicMs,
      maxTurns: options.maxTurns,
      settleTimeoutMs: options.settleTimeoutMs,
      enableLiveTyping: options.enableLiveTyping ?? this.#enableLiveTyping,
      ...instant,
    });
    if (!result.ok && result.error) {
      this.#lastError = result.error;
    } else {
      this.#lastError = undefined;
    }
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
      this.#companionMicState = "off";
      this.#companionSpeaking = false;
      this.#companionPlayedMs = 0;
      this.#sessionId = randomUUID();
      this.#launcherState = "visible";
      this.#lastError = undefined;
      this.#server.sendJson("session.created", {
        session_id: this.#sessionId,
        mode: this.#settings.mode,
        launcher_shortcut: this.#settings.launcherShortcut,
        protocol_version: SKYDIVE_PROTOCOL_VERSION,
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
        ],
        protected_bundle_ids: PROTECTED_MAC_BUNDLE_IDS,
        frame_rate: this.#settings.displayFrameRate,
        shows_cursor: this.#settings.compositeVideoCursor,
        quiet_periods: this.#currentQuietPeriods(),
        pointer_speed_mode: this.#settings.pointerSpeedMode,
      });
      this.#server.sendJson("permissions.get", {});
      if (
        this.#settings.opensWithVoice &&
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
      this.#companionMicState = "off";
      this.#companionSpeaking = false;
      this.#companionPlayedMs = 0;
      this.#launcherState = "closed";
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
        this.#planner.cancelActiveTurn(msg.data.reason);
        if (msg.data.reason === "escape_killswitch") {
          this.#buddyState = "idle";
          this.#launcherState = this.#companionConnected ? "visible" : "closed";
          this.#emitStatus();
        } else if (msg.data.reason === "user_takeover") {
          this.#buddyState = "paused";
          this.#launcherState = this.#companionConnected ? "visible" : "closed";
          this.#emitStatus();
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
        void this.#voice.handleAudioEnd(msg.data.commit);
        break;
      }

      case "audio.clear": {
        this.#abortStreamingTts();
        if (msg.data.reason === "escape" || msg.data.reason === "stop") {
          this.#cancelTurnWithCompanion(msg.data.reason);
        }
        this.#voice.handleAudioClear(msg.data.reason);
        this.emit("audioClear", msg.data);
        break;
      }

      case "audio.playback.state": {
        this.#companionSpeaking = msg.data.speaking;
        this.#companionPlayedMs = msg.data.speaking ? msg.data.played_ms : 0;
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
        void this.runTurn(msg.data.text, {
          targetBundleId: msg.data.target_bundle_id,
          targetPid: msg.data.target_pid,
          submittedMonotonicMs: msg.data.submitted_monotonic_ms,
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
    if (!this.#server.isClientConnected || pcm24k.byteLength === 0) {
      return false;
    }
    this.#ttsSeq = (this.#ttsSeq + 1) >>> 0;
    return this.#server.sendBinary(
      BINARY_KIND_TTS_PCM16,
      Date.now(),
      this.#ttsSeq,
      pcm24k,
    );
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
    // In xai-live mode, Grok Realtime already owns spoken responses; only display HUD caption.
    if (!speak || this.#voice.voiceMode === "xai-live") {
      this.#server.sendJson("say", { text: trimmed, speak: false });
      return;
    }
    const ttsAdapter = this.#voice.ttsAdapter;
    if (!ttsAdapter) {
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
    } else if (this.#companionConnected) {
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
