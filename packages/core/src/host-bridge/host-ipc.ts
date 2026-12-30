import { createServer, type Socket } from "node:net";
import { randomUUID } from "node:crypto";
import { chmodSync, existsSync, rmSync, statSync } from "node:fs";
import { once } from "node:events";
import path from "node:path";
import type { LiveSkydiveHost } from "../live/host.js";
import type { ModelAdapterConfig } from "../models/adapters.js";
import type {
  SkydiveCoordinateSpace,
  SkydiveMode,
  SkydivePermissionName,
  SkydivePermissionsStatus,
  SkydivePointerSpeedMode,
} from "../protocol/types.js";
import {
  createSecureSocketDir,
  generateAuthToken,
  isWindowsNamedPipePath,
  verifyAuthToken,
} from "../transport/socket-dir.js";
import { tryLoadSileroVadBinding } from "../voice/silero-vad.js";
import { OpenAiCompatibleSttAdapter } from "../voice/stt-adapter.js";
import { OpenAiCompatibleTtsAdapter } from "../voice/tts-adapter.js";
import type { SkydiveVoiceRuntimeConfig } from "../voice/voice-session.js";
import {
  DEFAULT_FOREGROUND_LEASE_BARRIER_TIMEOUT_MS,
  HOST_IPC_FEATURES,
  HOST_IPC_PROTOCOL_VERSION,
  parseHandoffPacketV1,
  parseHostBackgroundNotePayload,
  parseHostBackgroundStateUpdate,
  sanitizeSingleLine,
  type BackgroundDelegationTier,
  type HostBackgroundStateUpdate,
  type HostDelegateBackgroundResolution,
  type HostDelegateBackgroundTaskEvent,
  type HostForegroundLeaseRequestEvent,
  type HostForegroundLeaseResolution,
  type HostGlobalBrakeEvent,
  type HostIpcFeature,
} from "./hybrid-protocol.js";

export * from "./hybrid-protocol.js";

export type HostVisionModelSource = "byok" | "local-downloaded";
export type HostVisionWireProtocol =
  | "openai-chat"
  | "openai-responses"
  | "anthropic";

export interface SkydiveHostProvisionVisionModel {
  readonly source: HostVisionModelSource;
  readonly provider: "openai-compatible" | "anthropic";
  readonly protocol?: HostVisionWireProtocol;
  readonly baseUrl: string;
  readonly endpoint?: string;
  readonly model: string;
  readonly apiKey?: string;
  readonly supportsVision: boolean;
  /** Optional calibrated or explicit coordinate space (`"auto" | "pixels" | "norm1000"`). */
  readonly coordinateSpace?: SkydiveCoordinateSpace;
}

export interface SkydiveHostProvisionSpeech {
  readonly enabled: boolean;
  readonly sileroVadOnnxPath?: string;
  readonly stt?: {
    readonly baseUrl: string;
    readonly model?: string;
    readonly apiKey?: string;
  };
  readonly tts?: {
    readonly baseUrl: string;
    readonly model?: string;
    readonly voice?: string;
    readonly apiKey?: string;
  };
  readonly realtime?: {
    readonly provider: "xai" | "openai" | "gemini";
    readonly apiKey: string;
    readonly model?: string;
    readonly voice?: string;
    readonly webSocketUrl?: string;
  };
}

export const DEFAULT_IDLE_CAPTURE_HIBERNATE_MS = 15_000;

export interface SkydiveHostProvisionPreferences {
  readonly mode: SkydiveMode;
  readonly launcherShortcut: string;
  readonly pointerSpeedMode?: SkydivePointerSpeedMode;
  readonly customInstructions?: string;
  readonly sendSystemAudio?: boolean;
  readonly spokenRepliesEnabled?: boolean;
  /**
   * Optional proactive idle screen watch toggle. Defaults to `false` so idle
   * desktop sessions do not run background VLM watch inferences unless opted in.
   */
  readonly proactiveWatch?: boolean;
  /**
   * Optional idle capture hibernation timeout in ms.
   * Defaults to `DEFAULT_IDLE_CAPTURE_HIBERNATE_MS` (15_000ms) so idle sessions
   * hibernate capture automatically; pass `0` to disable hibernation explicitly.
   */
  readonly idleCaptureHibernateMs?: number;
}

export interface SkydiveHostProvisionPayload {
  readonly schemaVersion: 1;
  readonly storageDir: string;
  readonly visionModel?: SkydiveHostProvisionVisionModel;
  readonly speech: SkydiveHostProvisionSpeech;
  readonly preferences: SkydiveHostProvisionPreferences;
}

export interface HostIpcStatusSnapshot {
  readonly inputCleanup?: "pending" | "unverified";
  readonly hostIpcProtocolVersion: typeof HOST_IPC_PROTOCOL_VERSION;
  readonly hostIpcFeatures: readonly HostIpcFeature[];
  readonly state: string;
  readonly buddyState: string;
  readonly enabled: boolean;
  readonly companionConnected: boolean;
  readonly mode: SkydiveMode;
  readonly launcherShortcut: string;
  readonly pointerSpeedMode?: SkydivePointerSpeedMode;
  readonly customInstructions?: string;
  readonly activeModel?: {
    readonly source: HostVisionModelSource;
    readonly provider: "openai-compatible" | "anthropic";
    readonly protocol?: HostVisionWireProtocol;
    readonly baseUrl: string;
    readonly model: string;
  };
  readonly speechEnabled: boolean;
  readonly speechReady: boolean;
  readonly spokenRepliesEnabled?: boolean;
  readonly permissions: SkydivePermissionsStatus;
  readonly capabilities?: readonly string[];
  readonly backgroundState?: HostBackgroundStateUpdate;
  readonly activeTaskSummary?: string;
  readonly lastError?: string;
}

export interface HostIpcServerHandle {
  readonly socketPath: string;
  readonly authToken: string;
  readonly getProvision: () => SkydiveHostProvisionPayload;
  readonly pushEvent: (event: string, data: unknown) => boolean;
  readonly close: () => Promise<void>;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function isLoopbackUrl(rawUrl: string): boolean {
  try {
    const parsed = new URL(rawUrl);
    const host = parsed.hostname.toLowerCase();
    return host === "127.0.0.1" || host === "localhost" || host === "::1";
  } catch {
    return false;
  }
}

export function parseHostProvisionPayload(
  raw: unknown,
): SkydiveHostProvisionPayload {
  if (!isRecord(raw)) {
    throw new Error("Host provision payload must be a JSON object");
  }
  if (raw.schemaVersion !== 1) {
    throw new Error(
      `Unsupported host provision schemaVersion: ${String(raw.schemaVersion)}`,
    );
  }
  if (typeof raw.storageDir !== "string" || !raw.storageDir.trim()) {
    throw new Error("Host provision payload requires a non-empty storageDir");
  }

  let visionModel: SkydiveHostProvisionVisionModel | undefined;
  if (raw.visionModel !== undefined && raw.visionModel !== null) {
    if (!isRecord(raw.visionModel)) {
      throw new Error("visionModel must be an object");
    }
    const source = raw.visionModel.source;
    if (source !== "byok" && source !== "local-downloaded") {
      throw new Error(`Unsupported visionModel.source: ${String(source)}`);
    }
    const provider = raw.visionModel.provider;
    if (provider !== "openai-compatible" && provider !== "anthropic") {
      throw new Error(`Unsupported visionModel.provider: ${String(provider)}`);
    }
    const baseUrl =
      typeof raw.visionModel.baseUrl === "string"
        ? raw.visionModel.baseUrl.trim()
        : "";
    const model =
      typeof raw.visionModel.model === "string"
        ? raw.visionModel.model.trim()
        : "";
    if (!baseUrl || !model) {
      throw new Error("visionModel requires non-empty baseUrl and model");
    }
    const rawProtocol =
      typeof raw.visionModel.protocol === "string"
        ? raw.visionModel.protocol.trim().toLowerCase()
        : "";
    const protocol: HostVisionWireProtocol | undefined =
      rawProtocol === "openai-chat" ||
      rawProtocol === "openai-responses" ||
      rawProtocol === "anthropic"
        ? rawProtocol
        : provider === "anthropic"
          ? "anthropic"
          : undefined;
    const rawEndpoint =
      typeof raw.visionModel.endpoint === "string"
        ? raw.visionModel.endpoint.trim()
        : "";
    const endpoint =
      rawEndpoint.startsWith("/") &&
      !/[?#\s\\]/.test(rawEndpoint) &&
      rawEndpoint.length <= 256
        ? rawEndpoint.replace(/\/+$/, "") || undefined
        : undefined;
    const rawCoordinateSpace =
      typeof raw.visionModel.coordinateSpace === "string"
        ? raw.visionModel.coordinateSpace.trim().toLowerCase()
        : "";
    const coordinateSpace: SkydiveCoordinateSpace | undefined =
      rawCoordinateSpace === "auto" ||
      rawCoordinateSpace === "pixels" ||
      rawCoordinateSpace === "norm1000"
        ? rawCoordinateSpace
        : undefined;
    visionModel = {
      source,
      provider,
      ...(protocol ? { protocol } : {}),
      baseUrl,
      ...(endpoint ? { endpoint } : {}),
      model,
      ...(typeof raw.visionModel.apiKey === "string" &&
      raw.visionModel.apiKey.trim()
        ? { apiKey: raw.visionModel.apiKey.trim() }
        : {}),
      supportsVision: raw.visionModel.supportsVision !== false,
      ...(coordinateSpace ? { coordinateSpace } : {}),
    };
  }

  const rawSpeech = isRecord(raw.speech) ? raw.speech : {};
  const parseEndpoint = (
    entry: unknown,
  ):
    | { baseUrl: string; model?: string; voice?: string; apiKey?: string }
    | undefined => {
    if (!isRecord(entry)) return undefined;
    const baseUrl =
      typeof entry.baseUrl === "string" ? entry.baseUrl.trim() : "";
    if (!baseUrl) return undefined;
    return {
      baseUrl,
      ...(typeof entry.model === "string" && entry.model.trim()
        ? { model: entry.model.trim() }
        : {}),
      ...(typeof entry.voice === "string" && entry.voice.trim()
        ? { voice: entry.voice.trim() }
        : {}),
      ...(typeof entry.apiKey === "string" && entry.apiKey.trim()
        ? { apiKey: entry.apiKey.trim() }
        : {}),
    };
  };

  const stt = parseEndpoint(rawSpeech.stt);
  const tts = parseEndpoint(rawSpeech.tts);
  let realtime: SkydiveHostProvisionSpeech["realtime"];
  if (isRecord(rawSpeech.realtime)) {
    const provider = rawSpeech.realtime.provider;
    const apiKey =
      typeof rawSpeech.realtime.apiKey === "string"
        ? rawSpeech.realtime.apiKey.trim()
        : "";
    if (
      (provider === "xai" || provider === "openai" || provider === "gemini") &&
      apiKey
    ) {
      realtime = {
        provider,
        apiKey,
        ...(typeof rawSpeech.realtime.model === "string" &&
        rawSpeech.realtime.model.trim()
          ? { model: rawSpeech.realtime.model.trim() }
          : {}),
        ...(typeof rawSpeech.realtime.voice === "string" &&
        rawSpeech.realtime.voice.trim()
          ? { voice: rawSpeech.realtime.voice.trim() }
          : {}),
        ...(typeof rawSpeech.realtime.webSocketUrl === "string" &&
        rawSpeech.realtime.webSocketUrl.trim()
          ? { webSocketUrl: rawSpeech.realtime.webSocketUrl.trim() }
          : {}),
      };
    }
  }
  const speech: SkydiveHostProvisionSpeech = {
    enabled: rawSpeech.enabled === true,
    ...(typeof rawSpeech.sileroVadOnnxPath === "string" &&
    rawSpeech.sileroVadOnnxPath.trim()
      ? { sileroVadOnnxPath: rawSpeech.sileroVadOnnxPath.trim() }
      : {}),
    ...(stt ? { stt } : {}),
    ...(tts ? { tts } : {}),
    ...(realtime ? { realtime } : {}),
  };

  const rawPrefs = isRecord(raw.preferences) ? raw.preferences : {};
  const mode =
    rawPrefs.mode === "drive" ||
    rawPrefs.mode === "background" ||
    rawPrefs.mode === "guide" ||
    rawPrefs.mode === "dry-run"
      ? rawPrefs.mode
      : "drive";
  const rawShortcut =
    typeof rawPrefs.launcherShortcut === "string"
      ? rawPrefs.launcherShortcut.trim()
      : undefined;
  const launcherShortcut =
    rawShortcut === undefined
      ? "CommandOrControl+Shift+Space"
      : rawShortcut === "" || rawShortcut.toLowerCase() === "none"
        ? "none"
        : rawShortcut;
  const rawPointerSpeed =
    typeof rawPrefs.pointerSpeedMode === "string"
      ? rawPrefs.pointerSpeedMode.trim().toLowerCase()
      : undefined;
  const pointerSpeedMode: SkydivePointerSpeedMode | undefined =
    rawPointerSpeed === "deliberate" ||
    rawPointerSpeed === "balanced" ||
    rawPointerSpeed === "fast"
      ? rawPointerSpeed
      : undefined;
  const customInstructions =
    typeof rawPrefs.customInstructions === "string"
      ? rawPrefs.customInstructions.trim().slice(0, 8_000)
      : undefined;
  const idleCaptureHibernateMs =
    typeof rawPrefs.idleCaptureHibernateMs === "number" &&
    Number.isFinite(rawPrefs.idleCaptureHibernateMs) &&
    rawPrefs.idleCaptureHibernateMs >= 0
      ? Math.floor(rawPrefs.idleCaptureHibernateMs)
      : DEFAULT_IDLE_CAPTURE_HIBERNATE_MS;
  const proactiveWatch =
    typeof rawPrefs.proactiveWatch === "boolean"
      ? rawPrefs.proactiveWatch
      : undefined;

  return {
    schemaVersion: 1,
    storageDir: raw.storageDir.trim(),
    ...(visionModel ? { visionModel } : {}),
    speech,
    preferences: {
      mode,
      launcherShortcut,
      ...(pointerSpeedMode ? { pointerSpeedMode } : {}),
      ...(customInstructions !== undefined ? { customInstructions } : {}),
      ...(typeof rawPrefs.sendSystemAudio === "boolean"
        ? { sendSystemAudio: rawPrefs.sendSystemAudio }
        : {}),
      ...(typeof rawPrefs.spokenRepliesEnabled === "boolean"
        ? { spokenRepliesEnabled: rawPrefs.spokenRepliesEnabled }
        : {}),
      ...(proactiveWatch !== undefined ? { proactiveWatch } : {}),
      idleCaptureHibernateMs,
    },
  };
}

export function buildProvisionModelConfig(
  payload: SkydiveHostProvisionPayload,
): ModelAdapterConfig {
  if (!payload.visionModel) {
    return {
      provider: "openai-compatible",
      model: "unconfigured",
      baseUrl: "",
      supportsVision: true,
    };
  }
  const wireProtocol =
    payload.visionModel.protocol ??
    (payload.visionModel.provider === "anthropic" ? "anthropic" : undefined);
  return {
    provider: payload.visionModel.provider,
    ...(wireProtocol ? { wireProtocol } : {}),
    ...(payload.visionModel.endpoint
      ? { endpointPath: payload.visionModel.endpoint }
      : {}),
    model: payload.visionModel.model,
    baseUrl: payload.visionModel.baseUrl,
    ...(payload.visionModel.apiKey
      ? { apiKey: payload.visionModel.apiKey }
      : {}),
    supportsVision: payload.visionModel.supportsVision,
    sendPriorityHeader: payload.visionModel.source === "local-downloaded",
  };
}

function isLoadableSileroExtraPath(candidate: string): boolean {
  const trimmed = candidate.trim();
  if (!trimmed) return false;
  const ext = path.extname(trimmed).toLowerCase();
  if (ext === ".node" || ext === ".js" || ext === ".cjs") {
    return true;
  }
  if (
    ext === ".onnx" ||
    ext === ".ort" ||
    ext === ".bin" ||
    ext === ".json" ||
    ext === ".wasm" ||
    ext === ".mjs"
  ) {
    return false;
  }
  try {
    if (existsSync(trimmed)) {
      return statSync(trimmed).isDirectory();
    }
  } catch {
    // Fall through when directory does not exist on disk yet.
  }
  return ext === "";
}

export function buildProvisionVoiceConfig(
  payload: SkydiveHostProvisionPayload,
): SkydiveVoiceRuntimeConfig {
  const tts = payload.speech.tts
    ? new OpenAiCompatibleTtsAdapter({
        baseUrl: payload.speech.tts.baseUrl,
        ...(payload.speech.tts.model
          ? { model: payload.speech.tts.model }
          : {}),
        ...(payload.speech.tts.voice
          ? { voice: payload.speech.tts.voice }
          : {}),
        ...(payload.speech.tts.apiKey
          ? { apiKey: payload.speech.tts.apiKey }
          : {}),
        loopbackOnly: isLoopbackUrl(payload.speech.tts.baseUrl),
      })
    : undefined;
  if (!payload.speech.enabled) {
    return {
      voiceMode: "off",
      handsFree: false,
      ...(tts ? { ttsAdapter: tts } : {}),
    };
  }
  const stt = payload.speech.stt
    ? new OpenAiCompatibleSttAdapter({
        baseUrl: payload.speech.stt.baseUrl,
        model: payload.speech.stt.model ?? "sensevoice-small",
        ...(payload.speech.stt.apiKey
          ? { apiKey: payload.speech.stt.apiKey }
          : {}),
        loopbackOnly: isLoopbackUrl(payload.speech.stt.baseUrl),
      })
    : undefined;

  const rawExtraPaths = payload.speech.sileroVadOnnxPath
    ? [
        payload.speech.sileroVadOnnxPath,
        path.dirname(payload.speech.sileroVadOnnxPath),
      ]
    : undefined;
  const filteredExtraPaths = rawExtraPaths?.filter(isLoadableSileroExtraPath);
  const extraPaths =
    filteredExtraPaths && filteredExtraPaths.length > 0
      ? filteredExtraPaths
      : undefined;

  const neuralVadFactory = () =>
    tryLoadSileroVadBinding({
      ...(extraPaths ? { extraPaths } : {}),
    });

  const rt = payload.speech.realtime;
  if (rt) {
    return {
      voiceMode: "xai-live",
      handsFree: true,
      ...(rt.provider === "xai"
        ? {
            xaiConfig: {
              apiKey: rt.apiKey,
              ...(rt.model ? { model: rt.model } : {}),
              ...(rt.voice ? { voice: rt.voice } : {}),
              ...(rt.webSocketUrl ? { webSocketUrl: rt.webSocketUrl } : {}),
            },
          }
        : {}),
      realtimeConfig: {
        provider: rt.provider,
        apiKey: rt.apiKey,
        ...(rt.model ? { model: rt.model } : {}),
        ...(rt.voice ? { voice: rt.voice } : {}),
        ...(rt.webSocketUrl ? { webSocketUrl: rt.webSocketUrl } : {}),
      },
      ...(stt ? { sttAdapter: stt } : {}),
      ...(tts ? { ttsAdapter: tts } : {}),
      neuralVadFactory,
    };
  }

  return {
    voiceMode: stt ? "local-live" : "off",
    handsFree: Boolean(stt),
    ...(stt ? { sttAdapter: stt } : {}),
    ...(tts ? { ttsAdapter: tts } : {}),
    ...(!stt
      ? { configError: "Local SenseVoice STT sidecar is not running." }
      : {}),
    neuralVadFactory,
  };
}

export async function applyHostProvisionPayload(
  engine: LiveSkydiveHost,
  payload: SkydiveHostProvisionPayload,
): Promise<void> {
  engine.updateSetting("mode", payload.preferences.mode);
  engine.updateSetting(
    "launcherShortcut",
    payload.preferences.launcherShortcut,
  );
  if (payload.preferences.pointerSpeedMode) {
    engine.updateSetting(
      "pointerSpeedMode",
      payload.preferences.pointerSpeedMode,
    );
  }
  if (payload.preferences.customInstructions !== undefined) {
    engine.updateSetting(
      "customInstructions",
      payload.preferences.customInstructions,
    );
  }
  if (payload.preferences.spokenRepliesEnabled !== undefined) {
    engine.updateSetting(
      "spokenRepliesEnabled",
      String(payload.preferences.spokenRepliesEnabled),
    );
  }
  if (payload.preferences.idleCaptureHibernateMs !== undefined) {
    engine.setIdleCaptureHibernateMs(
      payload.preferences.idleCaptureHibernateMs,
    );
  }
  if (
    payload.preferences.proactiveWatch !== undefined &&
    typeof engine.setProactiveWatchEnabled === "function"
  ) {
    engine.setProactiveWatchEnabled(payload.preferences.proactiveWatch);
  }
  if (payload.visionModel) {
    engine.updateSetting("provider", payload.visionModel.provider);
    engine.updateSetting("modelName", payload.visionModel.model);
    engine.updateSetting("baseUrl", payload.visionModel.baseUrl);
    engine.updateSetting(
      "supportsVision",
      String(payload.visionModel.supportsVision),
    );
    engine.updateSetting(
      "coordinateSpace",
      payload.visionModel.coordinateSpace ?? "auto",
    );
  }
  await engine.reconfigureModelAdapter();
  await engine.reconfigureVoice(buildProvisionVoiceConfig(payload));
}

export function buildHostIpcStatusSnapshot(
  engine: LiveSkydiveHost,
  provision: SkydiveHostProvisionPayload,
): HostIpcStatusSnapshot {
  const status = engine.getStatus();
  const settings = engine.getSettingsState();
  const backgroundState = engine.getBackgroundState();
  return {
    hostIpcProtocolVersion: HOST_IPC_PROTOCOL_VERSION,
    hostIpcFeatures: HOST_IPC_FEATURES,
    state: status.state,
    buddyState: engine.getBuddyState(),
    enabled: status.enabled,
    ...(status.inputCleanup ? { inputCleanup: status.inputCleanup } : {}),
    companionConnected: status.companionConnected,
    mode: settings.mode,
    launcherShortcut: settings.launcherShortcut,
    pointerSpeedMode: settings.pointerSpeedMode,
    customInstructions: settings.systemPrompt,
    ...(provision.visionModel
      ? {
          activeModel: {
            source: provision.visionModel.source,
            provider: provision.visionModel.provider,
            ...(provision.visionModel.protocol
              ? { protocol: provision.visionModel.protocol }
              : {}),
            baseUrl: provision.visionModel.baseUrl,
            model: provision.visionModel.model,
          },
        }
      : {}),
    speechEnabled: provision.speech.enabled,
    speechReady:
      provision.speech.enabled &&
      Boolean(provision.speech.stt || provision.speech.realtime),
    spokenRepliesEnabled: settings.spokenRepliesEnabled,
    permissions: engine.getPermissions(),
    capabilities: engine.getCompanionCapabilities(),
    backgroundState,
    ...(status.error ? { lastError: status.error } : {}),
  };
}

export interface StartHostIpcOptions {
  readonly initialProvision: SkydiveHostProvisionPayload;
  readonly onProvisionUpdated?: (next: SkydiveHostProvisionPayload) => void;
  readonly onOpenLauncher?: () => void;
  readonly onShutdownRequested?: () => void;
  readonly authToken?: string;
  /**
   * Whether to attach hybrid foreground-lease barrier and background delegation
   * bridges on `engine`. Defaults to `true` (for thin-host Desktop control);
   * pass `false` in standalone CLI mode so no bridge intercepts local runs.
   */
  readonly enableHybridHostBridge?: boolean;
  readonly leaseBarrierTimeoutMs?: number;
  readonly delegationAckTimeoutMs?: number;
}

// Four-lane host-ipc dispatch:
// 1. Emergency OOB (immediate, bypasses turn and control chains):
//    brake/shutdown, confirmations, and host-bridge callbacks so nothing can
//    deadlock or stall behind a slow turn or provision reload.
// 2. Concurrent delegation lane (`session.delegate_background`, bounded to 8
//    in-flight): never blocks behind long-running `session.run_turn`.
// 3. Turn lane (`turnChain`): long-running `session.run_turn` and interactive
//    OS `permissions.request` prompts (10-90s), completely isolated from control.
// 4. Control lane (`controlChain`): fast metadata/state/provision/background
//    sync requests (including `host.client_hello`) that preserve strict FIFO
//    ordering relative to each other while never blocking behind `session.run_turn`.
const EMERGENCY_OOB_HOST_IPC_METHODS = new Set<string>([
  "host.set_enabled",
  "host.get_status",
  "session.inject_background_note",
  "session.stop",
  "host.shutdown",
  "confirm.respond",
  "host.resolve_delegation",
  "host.resolve_foreground_lease",
]);

const LONG_TURN_HOST_IPC_METHODS = new Set<string>([
  "session.run_turn",
  "permissions.request",
]);

const MAX_INFLIGHT_DELEGATION_RPCS = 8;
const MAX_CACHED_LEASE_TTL_MS = 60_000;

/**
 * Starts the thin-host control plane over UDS (macOS/Linux `0700` dir) or
 * Windows Named Pipe (`\\.\pipe\linger-skydive-host-...`).
 *
 * Authentication: client's first NDJSON line must be the 64-hex token.
 * Subsequent lines are JSON-RPC requests `{ id, method, params }` answered by
 * `{ id, ok, result | error }`, plus server-pushed `{ event: "event.status_changed", data }`.
 */
export async function startHostIpcServer(
  engine: LiveSkydiveHost,
  options: StartHostIpcOptions,
): Promise<HostIpcServerHandle> {
  const location = createSecureSocketDir({ socketName: "host-ipc.sock" });
  const token = options.authToken ?? generateAuthToken();
  let currentProvision = options.initialProvision;

  const clients = new Set<Socket>();
  let active: Socket | undefined;
  let activeClientProtocolVersion = 1;
  const activeClientFeatures = new Set<string>();
  const enableHybridHostBridge = options.enableHybridHostBridge !== false;
  const leaseBarrierTimeoutMs = Math.max(
    50,
    options.leaseBarrierTimeoutMs ??
      DEFAULT_FOREGROUND_LEASE_BARRIER_TIMEOUT_MS,
  );
  const delegationAckTimeoutMs = Math.max(
    250,
    options.delegationAckTimeoutMs ?? 15_000,
  );
  let cachedLeaseExpiresAtMs = 0;
  let cachedLeaseExecution: AbortSignal | undefined;

  const pendingDelegations = new Map<
    string,
    {
      readonly resolve: (res: HostDelegateBackgroundResolution) => void;
      readonly timer: ReturnType<typeof setTimeout>;
    }
  >();
  const pendingLeaseRequests = new Map<
    string,
    {
      readonly resolve: (res: HostForegroundLeaseResolution) => void;
      readonly timer: ReturnType<typeof setTimeout>;
    }
  >();

  const failPendingBridgeWaiters = (reason: string): void => {
    cachedLeaseExpiresAtMs = 0;
    for (const [reqId, waiter] of pendingDelegations) {
      clearTimeout(waiter.timer);
      pendingDelegations.delete(reqId);
      waiter.resolve({
        requestId: reqId,
        ok: false,
        accepted: false,
        rejectionCode: "HOST_DISCONNECTED",
        error: reason,
      });
    }
    for (const [reqId, waiter] of pendingLeaseRequests) {
      clearTimeout(waiter.timer);
      pendingLeaseRequests.delete(reqId);
      waiter.resolve({
        requestId: reqId,
        granted: false,
        error: reason,
      });
    }
  };

  const sendLine = (sock: Socket | undefined, payload: object): boolean => {
    if (!sock || sock.destroyed || sock.writableLength > 1_048_576) {
      return false;
    }
    sock.write(`${JSON.stringify(payload)}\n`);
    return true;
  };

  const pushStatus = (): void => {
    if (!active || active.destroyed) return;
    sendLine(active, {
      event: "event.status_changed",
      data: buildHostIpcStatusSnapshot(engine, currentProvision),
    });
  };

  const unsubscribeStatus = engine.onStatus((status) => {
    if (
      status.mode !== "drive" ||
      (engine.getBuddyState() === "idle" && status.state !== "working")
    ) {
      cachedLeaseExpiresAtMs = 0;
    }
    pushStatus();
  });
  const onConfirmRequested = (data: unknown): void => {
    if (!active || active.destroyed) return;
    sendLine(active, {
      event: "event.confirm_requested",
      data,
    });
  };
  const onConfirmResolved = (data: unknown): void => {
    if (!active || active.destroyed) return;
    sendLine(active, {
      event: "event.confirm_resolved",
      data,
    });
  };
  const onGlobalBrake = (data: HostGlobalBrakeEvent): void => {
    cachedLeaseExpiresAtMs = 0;
    if (!active || active.destroyed) return;
    sendLine(active, {
      event: "event.global_brake",
      data,
    });
  };
  engine.on("confirmRequested", onConfirmRequested);
  engine.on("confirmResolved", onConfirmResolved);
  engine.on("globalBrake", onGlobalBrake);

  if (enableHybridHostBridge) {
    engine.setBeforePhysicalInputHook(
      async ({ summary, signal: actionSignal }) => {
        const execution = engine.executionSignal;
        const signal = AbortSignal.any([actionSignal, execution]);
        if (signal.aborted) return { allowed: false, reason: "aborted" };
        if (!active || active.destroyed) return { allowed: true };
        if (!activeClientFeatures.has("foreground_lease_barrier_v1")) {
          return { allowed: true };
        }
        const bg = engine.getBackgroundState();
        if (bg.activeCount <= 0) return { allowed: true };
        if (
          execution === cachedLeaseExecution &&
          Date.now() < cachedLeaseExpiresAtMs - 1_000
        ) {
          return { allowed: true };
        }

        const requestId = `lease_${randomUUID()}`;
        const leaseReq: HostForegroundLeaseRequestEvent = {
          requestId,
          mode: "drive",
          reason: summary,
          timestampMs: Date.now(),
        };
        const res = await new Promise<HostForegroundLeaseResolution>(
          (resolve) => {
            let settled = false;
            const finish = (outcome: HostForegroundLeaseResolution): void => {
              if (settled) return;
              settled = true;
              clearTimeout(timer);
              signal.removeEventListener("abort", onAbort);
              pendingLeaseRequests.delete(requestId);
              resolve(outcome);
            };
            const onAbort = (): void => {
              finish({ requestId, granted: false, error: "aborted" });
            };
            const timer = setTimeout(() => {
              finish({
                requestId,
                granted: false,
                error: "lease_barrier_timeout",
              });
            }, leaseBarrierTimeoutMs);
            timer.unref?.();
            signal.addEventListener("abort", onAbort, { once: true });
            pendingLeaseRequests.set(requestId, { resolve: finish, timer });
            if (
              !sendLine(active, {
                event: "event.request_foreground_lease",
                data: leaseReq,
              })
            ) {
              finish({ requestId, granted: false, error: "ipc_send_failed" });
            }
          },
        );
        if (signal.aborted) return { allowed: false, reason: "aborted" };
        if (res.granted) {
          const now = Date.now();
          const capped = Math.min(
            now + MAX_CACHED_LEASE_TTL_MS,
            Math.max(now, res.expiresAtMs ?? now + 10_000),
          );
          cachedLeaseExpiresAtMs =
            cachedLeaseExecution === execution
              ? Math.max(cachedLeaseExpiresAtMs, capped)
              : capped;
          cachedLeaseExecution = execution;
          return { allowed: true };
        }
        if (res.error === "lease_barrier_timeout") {
          // Bounded Fail-Safe on timeout so a hung host never bricks foreground input.
          return { allowed: true };
        }
        cachedLeaseExpiresAtMs = 0;
        return {
          allowed: false,
          reason: res.error ?? "foreground_lease_denied",
        };
      },
    );

    engine.setBackgroundDelegationBridge(
      async (
        event: HostDelegateBackgroundTaskEvent,
      ): Promise<HostDelegateBackgroundResolution> => {
        if (!active || active.destroyed) {
          return {
            requestId: event.requestId,
            ok: false,
            accepted: false,
            handoffId: event.packet.handoffId,
            rejectionCode: "HOST_DISCONNECTED",
            error: "Host IPC peer is not connected",
          };
        }
        if (!activeClientFeatures.has("delegate_background_v1")) {
          return {
            requestId: event.requestId,
            ok: false,
            accepted: false,
            handoffId: event.packet.handoffId,
            rejectionCode: "HOST_CAPABILITY_UNSUPPORTED",
            error:
              "Connected Host IPC peer has not opted into delegate_background_v1",
          };
        }
        const rawTimeout = event.timeoutMs;
        const timeoutMs =
          typeof rawTimeout === "number" && Number.isFinite(rawTimeout)
            ? Math.max(250, Math.min(60_000, Math.floor(rawTimeout)))
            : delegationAckTimeoutMs;
        return await new Promise<HostDelegateBackgroundResolution>(
          (resolve) => {
            const signal = engine.executionSignal;
            const finish = (
              outcome: HostDelegateBackgroundResolution,
            ): void => {
              signal.removeEventListener("abort", onAbort);
              clearTimeout(timer);
              pendingDelegations.delete(event.requestId);
              resolve(outcome);
            };
            const onAbort = (): void =>
              finish({
                requestId: event.requestId,
                ok: false,
                accepted: false,
                handoffId: event.packet.handoffId,
                rejectionCode: "CANCELLED",
                error: "Stopped waiting for background delegation",
              });
            const timer = setTimeout(() => {
              finish({
                requestId: event.requestId,
                ok: false,
                accepted: false,
                handoffId: event.packet.handoffId,
                rejectionCode: "DELEGATION_ACK_TIMEOUT",
                error: `Timed out waiting ${String(timeoutMs)}ms for host delegation acknowledgement`,
              });
            }, timeoutMs);
            timer.unref?.();
            signal.addEventListener("abort", onAbort, { once: true });
            pendingDelegations.set(event.requestId, { resolve: finish, timer });
            if (
              !sendLine(active, {
                event: "event.delegate_background_task",
                data: event,
              })
            ) {
              finish({
                requestId: event.requestId,
                ok: false,
                accepted: false,
                handoffId: event.packet.handoffId,
                rejectionCode: "HOST_SEND_FAILED",
                error: "Failed to push delegation event over Host IPC",
              });
            }
          },
        );
      },
      () =>
        Boolean(
          active &&
          !active.destroyed &&
          activeClientFeatures.has("delegate_background_v1"),
        ),
    );
  }

  const handleParsedRequest = async (
    sock: Socket,
    parsed: Record<string, unknown>,
  ): Promise<void> => {
    if (sock !== active || sock.destroyed) return;
    const id =
      typeof parsed.id === "string" || typeof parsed.id === "number"
        ? parsed.id
        : null;
    const method = parsed.method as string;
    const params = isRecord(parsed.params) ? parsed.params : {};

    try {
      switch (method) {
        case "host.client_hello": {
          const requestedVersion =
            typeof params.protocolVersion === "number" &&
            Number.isInteger(params.protocolVersion) &&
            params.protocolVersion >= 1
              ? Math.min(HOST_IPC_PROTOCOL_VERSION, params.protocolVersion)
              : 1;
          activeClientProtocolVersion = requestedVersion;
          activeClientFeatures.clear();
          const supported = new Set<string>(HOST_IPC_FEATURES);
          if (Array.isArray(params.features)) {
            for (const item of params.features.slice(0, 32)) {
              if (typeof item === "string" && supported.has(item)) {
                activeClientFeatures.add(item);
              }
            }
          }
          sendLine(sock, {
            id,
            ok: true,
            result: {
              protocolVersion: HOST_IPC_PROTOCOL_VERSION,
              negotiatedProtocolVersion: activeClientProtocolVersion,
              features: HOST_IPC_FEATURES,
              negotiatedFeatures: [...activeClientFeatures],
            },
          });
          return;
        }
        case "host.get_status": {
          sendLine(sock, {
            id,
            ok: true,
            result: buildHostIpcStatusSnapshot(engine, currentProvision),
          });
          return;
        }
        case "host.update_provision": {
          const next = parseHostProvisionPayload(params.provision ?? params);
          currentProvision = next;
          options.onProvisionUpdated?.(next);
          await applyHostProvisionPayload(engine, next);
          const snap = buildHostIpcStatusSnapshot(engine, currentProvision);
          sendLine(sock, { id, ok: true, result: snap });
          pushStatus();
          return;
        }
        case "host.set_enabled": {
          const enabled = params.enabled === true;
          if (!enabled) cachedLeaseExpiresAtMs = 0;
          engine.setEnabled(enabled);
          sendLine(sock, {
            id,
            ok: true,
            result: buildHostIpcStatusSnapshot(engine, currentProvision),
          });
          return;
        }
        case "host.update_background_state": {
          const prevActiveCount = engine.getBackgroundState().activeCount;
          const nextState = parseHostBackgroundStateUpdate(params);
          if (prevActiveCount === 0 && nextState.activeCount > 0) {
            cachedLeaseExpiresAtMs = 0;
          }
          engine.updateBackgroundState(nextState);
          sendLine(sock, {
            id,
            ok: true,
            result: { backgroundState: engine.getBackgroundState() },
          });
          return;
        }
        case "session.inject_background_note": {
          if (engine.executionBlockedReason) {
            sendLine(sock, {
              id,
              ok: false,
              error: engine.executionBlockedReason,
            });
            return;
          }
          const note = parseHostBackgroundNotePayload(params);
          const outcome = engine.injectBackgroundNote(note);
          sendLine(sock, { id, ok: true, result: outcome });
          return;
        }
        case "host.resolve_delegation": {
          const requestId = sanitizeSingleLine(params.requestId, 128);
          if (!requestId) {
            sendLine(sock, { id, ok: false, error: "request_id_required" });
            return;
          }
          const waiter = pendingDelegations.get(requestId);
          if (!waiter) {
            sendLine(sock, { id, ok: true, result: { applied: false } });
            return;
          }
          clearTimeout(waiter.timer);
          pendingDelegations.delete(requestId);
          const handoffId = sanitizeSingleLine(params.handoffId, 128);
          const rejectionCode = sanitizeSingleLine(params.rejectionCode, 64);
          const errorMsg = sanitizeSingleLine(params.error, 500);
          const output =
            typeof params.output === "string"
              ? params.output.trim().slice(0, 4_000)
              : undefined;
          waiter.resolve({
            requestId,
            ok: params.ok === true,
            ...(typeof params.accepted === "boolean"
              ? { accepted: params.accepted }
              : {}),
            ...(handoffId ? { handoffId } : {}),
            ...(rejectionCode ? { rejectionCode } : {}),
            ...(errorMsg ? { error: errorMsg } : {}),
            ...(output ? { output } : {}),
          });
          sendLine(sock, { id, ok: true, result: { applied: true } });
          return;
        }
        case "host.resolve_foreground_lease": {
          const requestId = sanitizeSingleLine(params.requestId, 128);
          if (!requestId) {
            sendLine(sock, { id, ok: false, error: "request_id_required" });
            return;
          }
          const waiter = pendingLeaseRequests.get(requestId);
          if (!waiter) {
            sendLine(sock, { id, ok: true, result: { applied: false } });
            return;
          }
          const granted = params.granted === true;
          const now = Date.now();
          const expiresAtMs = granted
            ? typeof params.expiresAtMs === "number" &&
              Number.isFinite(params.expiresAtMs)
              ? Math.min(
                  now + MAX_CACHED_LEASE_TTL_MS,
                  Math.max(now, Math.floor(params.expiresAtMs)),
                )
              : now + 10_000
            : undefined;
          // Cache only in the waiting hook, after its cancellation check.
          clearTimeout(waiter.timer);
          pendingLeaseRequests.delete(requestId);
          const holderId = sanitizeSingleLine(params.holderId, 128);
          const errorMsg = sanitizeSingleLine(params.error, 500);
          waiter.resolve({
            requestId,
            granted,
            ...(holderId ? { holderId } : {}),
            ...(expiresAtMs !== undefined ? { expiresAtMs } : {}),
            ...(errorMsg ? { error: errorMsg } : {}),
          });
          sendLine(sock, { id, ok: true, result: { applied: true } });
          return;
        }
        case "session.open_launcher": {
          engine.open(undefined, true);
          options.onOpenLauncher?.();
          sendLine(sock, {
            id,
            ok: true,
            result: buildHostIpcStatusSnapshot(engine, currentProvision),
          });
          return;
        }
        case "session.hide": {
          engine.hide();
          sendLine(sock, {
            id,
            ok: true,
            result: buildHostIpcStatusSnapshot(engine, currentProvision),
          });
          return;
        }
        case "session.stop": {
          cachedLeaseExpiresAtMs = 0;
          // `session.stop` arrives from the Desktop Host IPC peer; default to
          // `desktop_brake` so we never echo `event.global_brake` back to the
          // peer that initiated the stop (even for v0.3.5 callers omitting origin).
          const origin =
            params.origin === "skydive" ? "skydive" : "desktop_brake";
          engine.stopSession("user_stop", { origin });
          sendLine(sock, {
            id,
            ok: true,
            result: buildHostIpcStatusSnapshot(engine, currentProvision),
          });
          return;
        }
        case "session.clear_memory": {
          engine.clearMemory(false);
          const snap = buildHostIpcStatusSnapshot(engine, currentProvision);
          sendLine(sock, { id, ok: true, result: snap });
          pushStatus();
          return;
        }
        case "session.delegate_background": {
          const goal =
            typeof params.goal === "string"
              ? params.goal.trim().slice(0, 4_000)
              : "";
          if (!goal) {
            sendLine(sock, { id, ok: false, error: "goal_required" });
            return;
          }
          const tier: BackgroundDelegationTier =
            params.tier === "browser" ||
            params.tier === "cua" ||
            params.tier === "pi"
              ? params.tier
              : "browser";
          const targetAppOrUrl = sanitizeSingleLine(
            params.targetAppOrUrl,
            1_024,
          );
          const timeoutMs =
            typeof params.timeoutMs === "number" &&
            Number.isFinite(params.timeoutMs)
              ? Math.max(250, Math.min(60_000, Math.floor(params.timeoutMs)))
              : undefined;
          const res = await engine.delegateBackgroundTask({
            goal,
            tier,
            ...(targetAppOrUrl ? { targetAppOrUrl } : {}),
            ...(timeoutMs !== undefined ? { timeoutMs } : {}),
          });
          sendLine(sock, { id, ok: true, result: res });
          return;
        }
        case "session.accept_handoff": {
          const packet = parseHandoffPacketV1(params.packet ?? params);
          const accepted = engine.acceptHandoff(packet);
          if (accepted.accepted) {
            sendLine(sock, { id, ok: true, result: accepted });
          } else {
            sendLine(sock, {
              id,
              ok: false,
              error: accepted.error ?? "handoff_rejected",
              result: accepted,
            });
          }
          return;
        }
        case "session.run_turn": {
          const prompt =
            typeof params.prompt === "string" ? params.prompt.trim() : "";
          if (!prompt) {
            sendLine(sock, { id, ok: false, error: "prompt_required" });
            return;
          }
          const result = await engine.runTurn(prompt);
          sendLine(sock, {
            id,
            ok: true,
            result: {
              ok: result.ok,
              status: result.status,
              doneSummary: result.doneSummary,
              cancelledReason: result.cancelledReason,
              errorCode: result.errorCode,
              error: result.error,
              ...(result.delegated ? { delegated: result.delegated } : {}),
              recordCount: result.records.length,
              telemetry: result.telemetry,
            },
          });
          return;
        }
        case "confirm.respond": {
          const confirmId =
            typeof params.confirmId === "string" ? params.confirmId.trim() : "";
          if (!confirmId) {
            sendLine(sock, { id, ok: false, error: "confirm_id_required" });
            return;
          }
          const approved = params.approved === true;
          const applied = engine.respondToConfirmation(confirmId, approved);
          sendLine(sock, { id, ok: true, result: { applied } });
          return;
        }
        case "permissions.query": {
          sendLine(sock, { id, ok: true, result: engine.getPermissions() });
          return;
        }
        case "timeline.recall": {
          const recalled = engine.recallTimeline({
            ...(typeof params.query === "string"
              ? { query: params.query }
              : {}),
            ...(typeof params.keyword === "string"
              ? { keyword: params.keyword }
              : {}),
            ...(typeof params.lastSeconds === "number"
              ? { lastSeconds: params.lastSeconds }
              : {}),
            ...(typeof params.start === "number" ||
            typeof params.start === "string"
              ? { start: params.start }
              : {}),
            ...(typeof params.end === "number" || typeof params.end === "string"
              ? { end: params.end }
              : {}),
            ...(typeof params.maxFrames === "number"
              ? { maxFrames: params.maxFrames }
              : {}),
            ...(typeof params.maxChars === "number"
              ? { maxChars: params.maxChars }
              : {}),
            ...(typeof params.maxEntries === "number"
              ? { maxEntries: params.maxEntries }
              : {}),
            includeFrameBase64: params.includeFrameBase64 === true,
          });
          sendLine(sock, { id, ok: true, result: recalled });
          return;
        }
        case "permissions.request": {
          const permission = params.permission as SkydivePermissionName;
          if (
            permission !== "screen_recording" &&
            permission !== "accessibility" &&
            permission !== "microphone"
          ) {
            sendLine(sock, { id, ok: false, error: "invalid_permission" });
            return;
          }
          const action =
            params.action === "open_settings" ? "open_settings" : "prompt";
          const result = await engine.requestPermission(permission, action);
          sendLine(sock, { id, ok: true, result });
          return;
        }
        case "host.shutdown": {
          // Retire synchronously. The actual transport shutdown runs after the reply.
          engine.stopSession("shutdown", { emitGlobalBrake: false });
          sendLine(sock, {
            id,
            ok: true,
            result: { shuttingDown: true },
          });
          setImmediate(() => {
            options.onShutdownRequested?.();
          });
          return;
        }
        default: {
          sendLine(sock, {
            id,
            ok: false,
            error: `unknown_method:${method}`,
          });
        }
      }
    } catch (error) {
      sendLine(sock, {
        id,
        ok: false,
        error: error instanceof Error ? error.message : String(error),
      });
    }
  };

  const server = createServer((socket) => {
    clients.add(socket);
    socket.on("error", () => socket.destroy());
    const authTimer = setTimeout(() => socket.destroy(), 5_000);
    socket.on("close", () => {
      clearTimeout(authTimer);
      clients.delete(socket);
      if (active === socket) {
        active = undefined;
        activeClientProtocolVersion = 1;
        activeClientFeatures.clear();
        failPendingBridgeWaiters("Host IPC socket closed");
      }
    });

    let pending = "";
    let controlChain: Promise<void> = Promise.resolve();
    let controlBusy = 0;
    let turnChain: Promise<void> = Promise.resolve();
    let inFlightDelegations = 0;
    // Bind work at receipt, not when the previous turn/control operation settles.
    // Only queued work owns this listener. Once started, the host owns cancellation
    // and sends its normal result, including receipts for any effects already sent.
    const prepare = (req: Record<string, unknown>): (() => Promise<void>) => {
      const invoke = () => handleParsedRequest(socket, req);
      if (
        req.method !== "session.run_turn" &&
        req.method !== "timeline.recall" &&
        req.method !== "permissions.request" &&
        req.method !== "session.accept_handoff" &&
        req.method !== "session.open_launcher"
      )
        return invoke;
      const signal = engine.executionSignal;
      const blocked = engine.executionBlockedReason;
      if (
        blocked &&
        !(
          blocked === "input_cleanup_pending" &&
          req.method === "session.run_turn"
        )
      ) {
        const id =
          typeof req.id === "string" || typeof req.id === "number"
            ? req.id
            : null;
        sendLine(
          socket,
          req.method === "session.run_turn"
            ? {
                id,
                ok: true,
                result: {
                  ok: false,
                  status: "paused",
                  errorCode: blocked,
                  error: blocked,
                  recordCount: 0,
                },
              }
            : { id, ok: false, error: blocked },
        );
        return async () => {};
      }
      const cancel = (): void => {
        if (active !== socket) return;
        const id =
          typeof req.id === "string" || typeof req.id === "number"
            ? req.id
            : null;
        const reason = signal.reason === "shutdown" ? "shutdown" : "user_stop";
        sendLine(
          socket,
          req.method === "session.run_turn"
            ? {
                id,
                ok: true,
                result: {
                  ok: false,
                  status: "cancelled",
                  cancelledReason: reason,
                  recordCount: 0,
                },
              }
            : { id, ok: false, error: reason },
        );
      };
      signal.addEventListener("abort", cancel, { once: true });
      return async () => {
        signal.removeEventListener("abort", cancel);
        if (!signal.aborted) await invoke();
      };
    };
    const enqueueControl = (req: Record<string, unknown>): void => {
      const invoke = prepare(req);
      if (controlBusy === 0) {
        controlBusy += 1;
        let done: Promise<void>;
        try {
          done = invoke();
        } catch {
          controlBusy -= 1;
          return;
        }
        controlChain = done
          .catch(() => undefined)
          .finally(() => {
            controlBusy -= 1;
          });
      } else {
        controlBusy += 1;
        controlChain = controlChain
          .then(invoke)
          .catch(() => undefined)
          .finally(() => {
            controlBusy -= 1;
          });
      }
    };
    socket.setEncoding("utf8");
    socket.on("data", (chunk: string) => {
      pending += chunk;
      while (!socket.destroyed) {
        const end = pending.indexOf("\n");
        const limit = socket === active ? 524_288 : 128;
        if ((end < 0 ? pending.length : end) > limit) {
          socket.destroy();
          return;
        }
        if (end < 0) return;
        const line = pending.slice(0, end);
        pending = pending.slice(end + 1);
        if (active !== socket) {
          if (!verifyAuthToken(token, line.trim())) {
            socket.destroy();
            return;
          }
          clearTimeout(authTimer);
          const previousActive = active;
          active = socket;
          activeClientProtocolVersion = 1;
          activeClientFeatures.clear();
          if (previousActive) {
            failPendingBridgeWaiters("Host IPC client replaced");
            previousActive.destroy();
          }
          pushStatus();
        } else {
          let parsed: unknown;
          try {
            parsed = JSON.parse(line);
          } catch {
            sendLine(socket, { id: null, ok: false, error: "invalid_json" });
            continue;
          }
          if (!isRecord(parsed) || typeof parsed.method !== "string") {
            sendLine(socket, { id: null, ok: false, error: "invalid_request" });
            continue;
          }
          const captured = parsed;
          const methodName = captured.method as string;
          if (EMERGENCY_OOB_HOST_IPC_METHODS.has(methodName)) {
            void handleParsedRequest(socket, captured).catch(() => undefined);
          } else if (methodName === "session.delegate_background") {
            if (inFlightDelegations >= MAX_INFLIGHT_DELEGATION_RPCS) {
              const reqId =
                typeof captured.id === "string" ||
                typeof captured.id === "number"
                  ? captured.id
                  : null;
              sendLine(socket, {
                id: reqId,
                ok: false,
                error: "too_many_inflight_delegations",
              });
            } else {
              inFlightDelegations += 1;
              void handleParsedRequest(socket, captured)
                .catch(() => undefined)
                .finally(() => {
                  inFlightDelegations -= 1;
                });
            }
          } else if (LONG_TURN_HOST_IPC_METHODS.has(methodName)) {
            turnChain = turnChain
              .then(prepare(captured))
              .catch(() => undefined);
          } else {
            enqueueControl(captured);
          }
        }
      }
    });
  });

  server.maxConnections = 4;
  try {
    server.listen(location.socketPath);
    await once(server, "listening");
    if (
      process.platform !== "win32" &&
      !isWindowsNamedPipePath(location.socketPath)
    ) {
      chmodSync(location.socketPath, 0o600);
    }
  } catch (error) {
    unsubscribeStatus();
    engine.off("confirmRequested", onConfirmRequested);
    engine.off("confirmResolved", onConfirmResolved);
    engine.off("globalBrake", onGlobalBrake);
    if (enableHybridHostBridge) {
      engine.setBeforePhysicalInputHook(undefined);
      engine.setBackgroundDelegationBridge(undefined);
    }
    failPendingBridgeWaiters("Host IPC server failed to listen");
    server.close();
    rmSync(location.dirPath, { recursive: true, force: true });
    throw error;
  }

  let closed = false;
  return {
    socketPath: location.socketPath,
    authToken: token,
    getProvision: () => currentProvision,
    pushEvent(event: string, data: unknown): boolean {
      if (!active || active.destroyed) return false;
      return sendLine(active, { event, data });
    },
    async close() {
      if (closed) return;
      closed = true;
      unsubscribeStatus();
      engine.off("confirmRequested", onConfirmRequested);
      engine.off("confirmResolved", onConfirmResolved);
      engine.off("globalBrake", onGlobalBrake);
      if (enableHybridHostBridge) {
        engine.setBeforePhysicalInputHook(undefined);
        engine.setBackgroundDelegationBridge(undefined);
      }
      failPendingBridgeWaiters("Host IPC server closed");
      for (const client of clients) client.destroy();
      await new Promise<void>((resolve) => server.close(() => resolve()));
      rmSync(location.dirPath, { recursive: true, force: true });
    },
  };
}
