import { createServer, type Socket } from "node:net";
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
  readonly mode: "drive" | "guide" | "dry-run";
  readonly launcherShortcut: string;
  readonly pointerSpeedMode?: SkydivePointerSpeedMode;
  readonly customInstructions?: string;
  readonly sendSystemAudio?: boolean;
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
  readonly permissions: SkydivePermissionsStatus;
  readonly capabilities?: readonly string[];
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
  if (!payload.speech.enabled) {
    return {
      voiceMode: "off",
      handsFree: false,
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
  return {
    state: status.state,
    buddyState: engine.getBuddyState(),
    enabled: status.enabled,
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
    permissions: engine.getPermissions(),
    capabilities: engine.getCompanionCapabilities(),
    ...(status.error ? { lastError: status.error } : {}),
  };
}

export interface StartHostIpcOptions {
  readonly initialProvision: SkydiveHostProvisionPayload;
  readonly onProvisionUpdated?: (next: SkydiveHostProvisionPayload) => void;
  readonly onOpenLauncher?: () => void;
  readonly onShutdownRequested?: () => void;
  readonly authToken?: string;
}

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

  const unsubscribeStatus = engine.onStatus(() => {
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
  engine.on("confirmRequested", onConfirmRequested);
  engine.on("confirmResolved", onConfirmResolved);

  const handleRequest = async (
    sock: Socket,
    rawLine: string,
  ): Promise<void> => {
    let parsed: unknown;
    try {
      parsed = JSON.parse(rawLine);
    } catch {
      sendLine(sock, { id: null, ok: false, error: "invalid_json" });
      return;
    }
    if (!isRecord(parsed) || typeof parsed.method !== "string") {
      sendLine(sock, { id: null, ok: false, error: "invalid_request" });
      return;
    }
    const id =
      typeof parsed.id === "string" || typeof parsed.id === "number"
        ? parsed.id
        : null;
    const params = isRecord(parsed.params) ? parsed.params : {};

    try {
      switch (parsed.method) {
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
          engine.setEnabled(enabled);
          sendLine(sock, {
            id,
            ok: true,
            result: buildHostIpcStatusSnapshot(engine, currentProvision),
          });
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
          engine.stopSession("user_stop");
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
            error: `unknown_method:${parsed.method}`,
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
      }
    });

    let pending = "";
    let requestChain: Promise<void> = Promise.resolve();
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
          active?.destroy();
          active = socket;
          pushStatus();
        } else {
          const capturedLine = line;
          requestChain = requestChain.then(() =>
            handleRequest(socket, capturedLine),
          );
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
      for (const client of clients) client.destroy();
      await new Promise<void>((resolve) => server.close(() => resolve()));
      rmSync(location.dirPath, { recursive: true, force: true });
    },
  };
}
