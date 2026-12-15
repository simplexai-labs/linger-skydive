import { randomUUID } from "node:crypto";
import { EventEmitter } from "node:events";
import {
  DisplayFrameFence,
  FrameRing,
  MultiDisplayComposition,
} from "../display/composition.js";
import {
  FakeModelAdapter,
  createModelAdapter,
  type ModelAdapter,
  type ModelAdapterConfig,
} from "../models/adapters.js";
import {
  BINARY_KIND_JPEG,
  BINARY_KIND_MIC_PCM16,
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
  type SkydivePermissionAction,
  type SkydivePermissionName,
  type SkydivePermissionsStatus,
  type SkydiveSettingsSection,
  type SkydiveStatus,
  type SkydiveStopReason,
} from "../protocol/index.js";
import {
  HeuristicFastDecider,
  type FastDecider,
} from "../safety/fast-decider.js";
import { SafetyGate } from "../safety/safety-gate.js";
import {
  applySkydiveSettingUpdate,
  buildSkydiveSettingsSections,
  createSkydiveSettingsState,
  type SkydiveSettingsState,
} from "../settings/schema.js";
import { SkydiveControlServer } from "../transport/uds-server.js";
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
  readonly #safetyGate: SafetyGate;
  readonly #planner: PlannerLoop;
  readonly #modelConfigResolver:
    | ((settings: SkydiveSettingsState) => ModelAdapterConfig)
    | undefined;

  #settings: SkydiveSettingsState;
  #enabled: boolean;
  #sessionId = randomUUID();
  #launcherState: SkydiveLauncherState = "closed";
  #buddyState: SkydiveBuddyState = "idle";
  #settingsReady = true;
  #companionConnected = false;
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

    this.#server = new SkydiveControlServer({
      socketPath: options.socketPath,
      baseDir: options.baseDir,
      authToken: options.authToken,
      authTimeoutMs: options.authTimeoutMs,
      logger: this.#logger,
    });

    const fastDecider = options.fastDecider ?? new HeuristicFastDecider();
    this.#safetyGate = new SafetyGate({ fastDecider });

    const initialModel =
      options.modelAdapter ?? this.#buildModelFromSettings(this.#settings);

    const sink: PlannerDispatchSink = {
      sendLabelUpdated: (state, label, detail) => {
        this.#buddyState = state;
        this.#updateLauncherFromBuddy(state);
        this.#server.sendJson("computer.label.updated", {
          state,
          label,
          detail,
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
      sendConfirmRequest: (confirmId, cmdId, summary, countdownS) => {
        this.#server.sendJson("confirm.request", {
          confirm_id: confirmId,
          cmd_id: cmdId,
          summary,
          countdown_s: countdownS,
        });
      },
      sendSay: (text, speak) => {
        this.#server.sendJson("say", { text, speak });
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
      awaitCommandResults: options.awaitCommandResults ?? false,
      turnTimeoutMs: options.turnTimeoutMs,
      maxTurns: options.maxTurns,
      settleTimeoutMs: options.settleTimeoutMs,
    });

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

  async start(): Promise<string> {
    const socketPath = await this.#server.start();
    this.#emitStatus();
    return socketPath;
  }

  async stop(reason: SkydiveStopReason = "shutdown"): Promise<void> {
    this.#planner.cancelActiveTurn(reason);
    if (this.#server.isClientConnected) {
      this.#server.sendJson("session.stop", { reason });
    }
    this.#companionConnected = false;
    this.#launcherState = "closed";
    this.#buddyState = "idle";
    await this.#server.close();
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
    this.#server.sendJson("ui.visibility", {
      visible: true,
      open_composer: openComposer,
      anchor,
    });
    this.#emitStatus();
  }

  hide(): void {
    this.#launcherState = "closed";
    this.#server.sendJson("ui.visibility", { visible: false });
    this.#emitStatus();
  }

  stopSession(reason: SkydiveStopReason = "user_stop"): void {
    this.#planner.cancelActiveTurn(reason);
    this.#buddyState = "idle";
    this.#launcherState = this.#companionConnected ? "visible" : "closed";
    this.#server.sendJson("session.stop", { reason });
    this.#emitStatus();
  }

  getSettings(): readonly SkydiveSettingsSection[] {
    return buildSkydiveSettingsSections(this.#settings, {
      activeDisplayLabel: `Display ${this.#composition.activeDisplayId} (${this.#composition.pixelWidth}x${this.#composition.pixelHeight})`,
    });
  }

  getSettingsState(): SkydiveSettingsState {
    return this.#settings;
  }

  updateSetting(
    id: string,
    value: string,
  ): {
    readonly ok: boolean;
    readonly sections: readonly SkydiveSettingsSection[];
    readonly error?: string;
  } {
    const result = applySkydiveSettingUpdate(this.#settings, id, value);
    if (!result.ok) {
      return {
        ok: false,
        sections: this.getSettings(),
        error: result.error,
      };
    }
    this.#settings = result.nextState;
    if (
      id === "provider" ||
      id === "modelName" ||
      id === "baseUrl" ||
      id === "supportsVision"
    ) {
      try {
        this.#planner.setModelAdapter(
          this.#buildModelFromSettings(this.#settings),
        );
        this.#lastError = undefined;
      } catch (error) {
        this.#lastError =
          error instanceof Error ? error.message : String(error);
      }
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
    const wait = new Promise<SkydivePermissionsStatus>((resolve) => {
      const timer = setTimeout(() => {
        if (this.#pendingPermissionsWaiter === resolve) {
          this.#pendingPermissionsWaiter = undefined;
        }
        resolve(this.#permissions);
      }, 2_000);
      timer.unref();
      this.#pendingPermissionsWaiter = (status) => {
        clearTimeout(timer);
        resolve(status);
      };
    });
    this.#server.sendJson(type, { permission, action });
    return wait;
  }

  async runTurn(
    prompt: string,
    options: {
      readonly requiresVision?: boolean;
      readonly targetBundleId?: string;
      readonly maxTurns?: number;
      readonly settleTimeoutMs?: number;
    } = {},
  ): Promise<TurnRunResult> {
    const result = await this.#planner.runTurn({
      userText: prompt,
      mode: this.#settings.mode,
      coordinateSpace: this.#settings.coordinateSpace,
      requiresVision: options.requiresVision,
      systemPrompt: this.#settings.systemPrompt || undefined,
      targetBundleId: options.targetBundleId,
      maxTurns: options.maxTurns,
      settleTimeoutMs: options.settleTimeoutMs,
    });
    if (!result.ok && result.error) {
      this.#lastError = result.error;
    } else {
      this.#lastError = undefined;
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
      this.#sessionId = randomUUID();
      this.#launcherState = "visible";
      this.#lastError = undefined;
      this.#server.sendJson("session.created", {
        session_id: this.#sessionId,
        mode: this.#settings.mode,
        protocol_version: SKYDIVE_PROTOCOL_VERSION,
        capabilities: [
          "vision",
          "ax",
          "ink",
          "confirm",
          "audio_pcm16_24k",
          "settings",
          "permissions",
        ],
        protected_bundle_ids: PROTECTED_MAC_BUNDLE_IDS,
        frame_rate: this.#settings.displayFrameRate,
        shows_cursor: this.#settings.compositeVideoCursor,
      });
      this.#server.sendJson("permissions.get", {});
      this.emit("companionAuthenticated", auth);
      this.#emitStatus();
    });

    this.#server.on("disconnected", () => {
      this.#companionConnected = false;
      this.#launcherState = "closed";
      this.#planner.cancelActiveTurn("companion_disconnected");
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
      this.emit("micAudio", frame);
    }
  }

  #handleCompanionMessage(msg: CompanionToHostMessage): void {
    switch (msg.type) {
      case "media.frame.meta": {
        const { displayChanged } = this.#composition.updateFromMeta(msg.data);
        if (
          isProtectedBundleId(msg.data.frontmost_bundle_id) ||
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
        if (isProtectedBundleId(msg.data.target_bundle_id)) {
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
          held_count: msg.data.held_released.length,
        });
        this.#planner.cancelActiveTurn(msg.data.reason);
        if (msg.data.reason === "escape_killswitch") {
          this.#buddyState = "idle";
          this.#launcherState = this.#companionConnected
            ? "visible"
            : "closed";
          this.#emitStatus();
        } else if (msg.data.reason === "user_takeover") {
          this.#buddyState = "paused";
          this.#launcherState = this.#companionConnected
            ? "visible"
            : "closed";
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
        });
        break;
      }

      case "input.text": {
        const requestedMode = msg.data.mode ?? this.#settings.mode;
        if (requestedMode !== this.#settings.mode) {
          this.updateSetting("mode", requestedMode);
        }
        void this.runTurn(msg.data.text, {
          targetBundleId: msg.data.target_bundle_id,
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
