import { execFile } from "node:child_process";
import { existsSync, lstatSync, readdirSync, readFileSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import {
  DEFAULT_IDLE_CAPTURE_HIBERNATE_MS,
  type SkydiveHostProvisionPayload,
  type SkydiveHostProvisionSpeech,
  type SkydiveHostProvisionVisionModel,
} from "@linger-skydive/core";

const MAX_STATE_BYTES = 512 * 1024;
const MAX_KEY_BYTES = 4 * 1024;

export interface LingerHomeInventory {
  readonly homeDir: string;
  readonly stateDir: string;
  readonly byok?: SkydiveHostProvisionVisionModel;
  readonly localVision?: SkydiveHostProvisionVisionModel;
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
  readonly speechInstalled: boolean;
  readonly sileroVadPath?: string;
}

function readRegularUtf8(
  filePath: string,
  maxBytes: number,
): string | undefined {
  try {
    const stat = lstatSync(filePath);
    if (!stat.isFile() || stat.isSymbolicLink() || stat.size > maxBytes) {
      return undefined;
    }
    return readFileSync(filePath, "utf8");
  } catch {
    return undefined;
  }
}

function readJsonObject(filePath: string): Record<string, unknown> | undefined {
  const raw = readRegularUtf8(filePath, MAX_STATE_BYTES);
  if (!raw) return undefined;
  try {
    const parsed: unknown = JSON.parse(raw);
    if (parsed && typeof parsed === "object" && !Array.isArray(parsed)) {
      return parsed as Record<string, unknown>;
    }
    return undefined;
  } catch {
    return undefined;
  }
}

function normalizeHttpBaseUrl(
  rawUrl: string,
  suffixPath?: string,
): string | undefined {
  try {
    const base = rawUrl.trim();
    if (!base) return undefined;
    const url = new URL(base);
    if (url.protocol !== "http:" && url.protocol !== "https:") return undefined;
    if (url.username || url.password) return undefined;
    const basePath = url.pathname.replace(/\/+$/, "");
    const extra = suffixPath?.trim()
      ? `/${suffixPath.trim().replace(/^\/+/, "").replace(/\/+$/, "")}`
      : "";
    const joined =
      extra && !basePath.endsWith(extra) ? `${basePath}${extra}` : basePath;
    url.pathname = joined || "/v1";
    return url.toString().replace(/\/+$/, "");
  } catch {
    return undefined;
  }
}

function normalizeLoopbackV1Url(rawUrl: string): string | undefined {
  try {
    const url = new URL(rawUrl.trim());
    if (url.protocol !== "http:") return undefined;
    if (url.username || url.password) return undefined;
    const host = url.hostname.toLowerCase();
    if (host !== "127.0.0.1" && host !== "localhost" && host !== "::1") {
      return undefined;
    }
    const cleanPath = url.pathname.replace(/\/+$/, "");
    url.pathname = cleanPath.endsWith("/v1")
      ? cleanPath
      : `${cleanPath}/v1`.replace(/\/+/g, "/");
    return url.toString().replace(/\/+$/, "");
  } catch {
    return undefined;
  }
}

function readSidecarApiKey(
  stateDir: string,
  kind: "speech" | "tts",
  apiKeyFile?: string,
): string | undefined {
  const candidate = apiKeyFile
    ? path.resolve(stateDir, apiKeyFile)
    : path.join(stateDir, kind, "api-key");
  const raw = readRegularUtf8(candidate, MAX_KEY_BYTES)?.trim();
  return raw || undefined;
}

function discoverByok(
  stateDir: string,
): SkydiveHostProvisionVisionModel | undefined {
  const data = readJsonObject(path.join(stateDir, "byok.json"));
  if (!data) return undefined;

  const baseUrl =
    typeof data.base_url === "string"
      ? normalizeHttpBaseUrl(
          data.base_url,
          typeof data.path === "string" ? data.path : undefined,
        )
      : undefined;
  const model =
    (typeof data.model_id === "string" ? data.model_id.trim() : "") ||
    (typeof data.model === "string" ? data.model.trim() : "");
  if (!baseUrl || !model) return undefined;

  const protocolRaw =
    typeof data.protocol === "string" ? data.protocol.toLowerCase() : "";
  const provider: "openai-compatible" | "anthropic" = protocolRaw.includes(
    "anthropic",
  )
    ? "anthropic"
    : "openai-compatible";
  const apiKey =
    typeof data.api_key === "string" && data.api_key.trim()
      ? data.api_key.trim()
      : undefined;
  const rawCoordinateSpace =
    typeof data.coordinate_space === "string"
      ? data.coordinate_space.trim().toLowerCase()
      : "";
  const coordinateSpace =
    rawCoordinateSpace === "auto" ||
    rawCoordinateSpace === "pixels" ||
    rawCoordinateSpace === "norm1000"
      ? rawCoordinateSpace
      : undefined;

  return {
    source: "byok",
    provider,
    baseUrl,
    model,
    ...(apiKey ? { apiKey } : {}),
    supportsVision: true,
    ...(coordinateSpace ? { coordinateSpace } : {}),
  };
}

function discoverSidecarFromRunDir(
  stateDir: string,
  kind: "speech" | "tts",
): { baseUrl: string; model?: string; apiKey?: string } | undefined {
  const runDir = path.join(stateDir, kind, "run");
  if (!existsSync(runDir)) return undefined;
  try {
    const entries = readdirSync(runDir).filter((name) =>
      name.endsWith(".json"),
    );
    for (const entry of entries) {
      const data = readJsonObject(path.join(runDir, entry));
      if (!data) continue;
      const rawUrl =
        typeof data.base_url === "string"
          ? data.base_url
          : typeof data.url === "string"
            ? data.url
            : typeof data.port === "number"
              ? `http://127.0.0.1:${data.port}`
              : undefined;
      const baseUrl = rawUrl ? normalizeLoopbackV1Url(rawUrl) : undefined;
      if (!baseUrl) continue;
      const model =
        typeof data.model_id === "string" && data.model_id.trim()
          ? data.model_id.trim()
          : undefined;
      const apiKey = readSidecarApiKey(
        stateDir,
        kind,
        typeof data.api_key_file === "string" ? data.api_key_file : undefined,
      );
      return {
        baseUrl,
        ...(model ? { model } : {}),
        ...(apiKey ? { apiKey } : {}),
      };
    }
  } catch {
    return undefined;
  }
  return undefined;
}

function discoverSileroVadPath(homeDir: string): string | undefined {
  const key = `${process.platform}-${process.arch}`;
  const bindingMap: Record<string, { pkg: string; file: string }> = {
    "darwin-arm64": {
      pkg: "@livekit/local-inference-darwin-arm64",
      file: "local-inference.darwin-arm64.node",
    },
    "darwin-x64": {
      pkg: "@livekit/local-inference-darwin-x64",
      file: "local-inference.darwin-x64.node",
    },
    "win32-x64": {
      pkg: "@livekit/local-inference-win32-x64-msvc",
      file: "local-inference.win32-x64-msvc.node",
    },
    "linux-x64": {
      pkg: "@livekit/local-inference-linux-x64-gnu",
      file: "local-inference.linux-x64-gnu.node",
    },
  };
  const binding = bindingMap[key];
  if (!binding) return undefined;
  const sub = binding.pkg.split("/");
  const candidates: string[] = [
    path.join(
      homeDir,
      "instances",
      "desktop",
      "data",
      "agent",
      "models",
      "node_modules",
      ...sub,
      binding.file,
    ),
    path.join(homeDir, "models", "node_modules", ...sub, binding.file),
  ];
  const nodeDepsRoot = path.join(homeDir, "infra", "node-deps");
  if (existsSync(nodeDepsRoot)) {
    try {
      for (const entry of readdirSync(nodeDepsRoot)) {
        candidates.push(
          path.join(nodeDepsRoot, entry, "node_modules", ...sub, binding.file),
        );
      }
    } catch {
      // Ignore unreadable infra directory.
    }
  }
  return candidates.find((p) => existsSync(p));
}

export function defaultLingerHomeDir(): string {
  const explicitEnv =
    process.env.LINGER_HOME?.trim() || process.env.SIMPLEXAI_HOME?.trim();
  if (explicitEnv) return explicitEnv;
  const home = os.homedir();
  const dotLinger = path.join(home, ".linger");
  const dotSimplex = path.join(home, ".simplexai");
  if (existsSync(dotLinger)) return dotLinger;
  if (existsSync(dotSimplex)) return dotSimplex;
  return dotSimplex;
}

export function discoverLingerHomeInventory(
  homeDir = defaultLingerHomeDir(),
): LingerHomeInventory {
  const resolvedHome = path.resolve(homeDir);
  const stateDir = path.join(resolvedHome, "runtime", "localmodels", "state");

  const byok = discoverByok(stateDir);
  let localVision: SkydiveHostProvisionVisionModel | undefined;
  let stt: { baseUrl: string; model?: string; apiKey?: string } | undefined;
  let tts:
    | { baseUrl: string; model?: string; voice?: string; apiKey?: string }
    | undefined;

  const runtimeIndex = readJsonObject(
    path.join(stateDir, "runtime-index.json"),
  );
  if (runtimeIndex) {
    const rawModels = Array.isArray(runtimeIndex.models)
      ? runtimeIndex.models
      : runtimeIndex.models && typeof runtimeIndex.models === "object"
        ? Object.values(runtimeIndex.models as Record<string, unknown>)
        : [];
    for (const item of rawModels) {
      if (!item || typeof item !== "object" || Array.isArray(item)) continue;
      const entry = item as Record<string, unknown>;
      const rawUrl =
        typeof entry.base_url === "string" ? entry.base_url : undefined;
      const modelId = typeof entry.id === "string" ? entry.id.trim() : "";
      if (!rawUrl || !modelId) continue;
      const piSpec =
        entry.pi_spec && typeof entry.pi_spec === "object"
          ? (entry.pi_spec as Record<string, unknown>)
          : undefined;
      if (!(entry.supports_vision ?? entry.vision ?? piSpec?.vision)) continue;
      const baseUrl = normalizeLoopbackV1Url(rawUrl);
      if (!baseUrl) continue;
      const apiKey =
        typeof entry.api_key_file === "string" && entry.api_key_file.trim()
          ? readRegularUtf8(
              path.resolve(stateDir, entry.api_key_file.trim()),
              MAX_KEY_BYTES,
            )?.trim()
          : undefined;
      const candidate: SkydiveHostProvisionVisionModel = {
        source: "local-downloaded",
        provider: "openai-compatible",
        baseUrl,
        model: modelId,
        ...(apiKey ? { apiKey } : {}),
        supportsVision: true,
      };
      if (!localVision || entry.state === "loaded") {
        localVision = candidate;
      }
    }

    const sidecars =
      runtimeIndex.sidecars && typeof runtimeIndex.sidecars === "object"
        ? (runtimeIndex.sidecars as Record<string, unknown>)
        : undefined;
    const parseSidecar = (
      kind: "speech" | "tts",
      raw: unknown,
    ): { baseUrl: string; model?: string; apiKey?: string } | undefined => {
      if (!raw || typeof raw !== "object" || Array.isArray(raw)) {
        return undefined;
      }
      const obj = raw as Record<string, unknown>;
      if (obj.state === "stopped" || obj.running === false) return undefined;
      const rawUrl =
        typeof obj.base_url === "string"
          ? obj.base_url
          : typeof obj.url === "string"
            ? obj.url
            : undefined;
      const baseUrl = rawUrl ? normalizeLoopbackV1Url(rawUrl) : undefined;
      if (!baseUrl) return undefined;
      const model =
        typeof obj.model_id === "string" && obj.model_id.trim()
          ? obj.model_id.trim()
          : typeof obj.model === "string" && obj.model.trim()
            ? obj.model.trim()
            : undefined;
      const apiKey = readSidecarApiKey(
        stateDir,
        kind,
        typeof obj.api_key_file === "string" ? obj.api_key_file : undefined,
      );
      return {
        baseUrl,
        ...(model ? { model } : {}),
        ...(apiKey ? { apiKey } : {}),
      };
    };

    stt = parseSidecar("speech", sidecars?.speech);
    tts = parseSidecar("tts", sidecars?.tts);
  }

  if (!stt) stt = discoverSidecarFromRunDir(stateDir, "speech");
  if (!tts) tts = discoverSidecarFromRunDir(stateDir, "tts");

  const speechConfig = readJsonObject(
    path.join(stateDir, "speech", "config.json"),
  );
  const configuredSpeechModel =
    typeof speechConfig?.model_id === "string" && speechConfig.model_id.trim()
      ? speechConfig.model_id.trim()
      : undefined;
  if (stt && !stt.model && configuredSpeechModel) {
    stt = { ...stt, model: configuredSpeechModel };
  }

  const speechModelsDir = path.join(stateDir, "speech", "models");
  let speechInstalled = Boolean(stt || configuredSpeechModel);
  if (!speechInstalled && existsSync(speechModelsDir)) {
    try {
      speechInstalled = readdirSync(speechModelsDir).some((n) =>
        n.endsWith(".json"),
      );
    } catch {
      speechInstalled = false;
    }
  }

  const sileroVadPath = discoverSileroVadPath(resolvedHome);
  return {
    homeDir: resolvedHome,
    stateDir,
    ...(byok ? { byok } : {}),
    ...(localVision ? { localVision } : {}),
    ...(stt ? { stt } : {}),
    ...(tts ? { tts } : {}),
    speechInstalled,
    ...(sileroVadPath ? { sileroVadPath } : {}),
  };
}

function findLocalmodelsKitLauncher(
  homeDir: string,
): { pythonBin: string; kitPy: string; modulesDir: string } | undefined {
  const toolsRoot = path.join(homeDir, "tools", "localmodels");
  if (!existsSync(toolsRoot)) return undefined;
  try {
    const entries = readdirSync(toolsRoot, { withFileTypes: true });
    const kits: Array<{ kitPy: string; modulesDir: string; mtimeMs: number }> =
      [];
    for (const entry of entries) {
      if (
        !entry.isDirectory() ||
        entry.name === "python" ||
        entry.name === "lock" ||
        entry.name.startsWith(".")
      ) {
        continue;
      }
      const kitPy = path.join(toolsRoot, entry.name, "kit.py");
      const modulesDir = path.join(toolsRoot, entry.name, "modules");
      if (existsSync(kitPy) && existsSync(modulesDir)) {
        kits.push({ kitPy, modulesDir, mtimeMs: lstatSync(kitPy).mtimeMs });
      }
    }
    kits.sort((a, b) => b.mtimeMs - a.mtimeMs);
    const bestKit = kits[0];
    if (!bestKit) return undefined;

    const pyRoot = path.join(toolsRoot, "python");
    if (!existsSync(pyRoot)) return undefined;
    for (const entry of readdirSync(pyRoot, { withFileTypes: true })) {
      if (!entry.isDirectory()) continue;
      const candidates =
        process.platform === "win32"
          ? [path.join(pyRoot, entry.name, "python", "python.exe")]
          : [
              path.join(pyRoot, entry.name, "python", "bin", "python3.12"),
              path.join(pyRoot, entry.name, "python", "bin", "python3"),
            ];
      const found = candidates.find((p) => existsSync(p));
      if (found) {
        return {
          pythonBin: found,
          kitPy: bestKit.kitPy,
          modulesDir: bestKit.modulesDir,
        };
      }
    }
  } catch {
    return undefined;
  }
  return undefined;
}

async function isLoopbackSpeechAlive(baseUrl: string): Promise<boolean> {
  const root = baseUrl.replace(/\/+$/, "").replace(/\/v1$/i, "");
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), 1_000);
  timer.unref?.();
  try {
    const resp = await fetch(`${root}/health`, {
      method: "GET",
      signal: controller.signal,
    });
    return resp.ok;
  } catch {
    return false;
  } finally {
    clearTimeout(timer);
  }
}

/**
 * Cold-wakes Linger's installed SenseVoice speech sidecar if downloaded on disk
 * (`state/speech/models/*.json`) and not currently running or responsive on `/health`.
 */
export async function wakeLingerSpeechSidecar(
  homeDir = defaultLingerHomeDir(),
  timeoutMs = 15_000,
): Promise<{
  readonly woke: boolean;
  readonly stt?: LingerHomeInventory["stt"];
  readonly detail: string;
}> {
  const initial = discoverLingerHomeInventory(homeDir);
  if (initial.stt && (await isLoopbackSpeechAlive(initial.stt.baseUrl))) {
    return {
      woke: true,
      stt: initial.stt,
      detail: `already running at ${initial.stt.baseUrl}`,
    };
  }
  if (!initial.speechInstalled) {
    return {
      woke: false,
      detail: "no speech model installed in Linger localmodels",
    };
  }
  const launcher = findLocalmodelsKitLauncher(initial.homeDir);
  if (!launcher) {
    return {
      woke: false,
      detail: "localmodels kit launcher not found under tools/localmodels",
    };
  }
  const modelsBaseDir = path.join(
    initial.homeDir,
    "runtime",
    "localmodels",
    "models",
  );
  const ok = await new Promise<boolean>((resolve) => {
    execFile(
      launcher.pythonBin,
      [
        "-P",
        "-s",
        launcher.kitPy,
        "run",
        "speech",
        "start",
        "--base-dir",
        modelsBaseDir,
        "--standby",
        "--json",
      ],
      {
        env: {
          ...process.env,
          LOCALMODELS_STATE: initial.stateDir,
          PYTHONPATH: launcher.modulesDir,
        },
        timeout: timeoutMs,
        windowsHide: true,
      },
      (err, stdout) => {
        if (err) {
          resolve(false);
          return;
        }
        try {
          const parsed = JSON.parse(stdout) as { ok?: boolean };
          resolve(parsed.ok === true);
        } catch {
          resolve(false);
        }
      },
    );
  });

  const refreshed = discoverLingerHomeInventory(homeDir);
  if (refreshed.stt) {
    return {
      woke: true,
      stt: refreshed.stt,
      detail: `started SenseVoice sidecar at ${refreshed.stt.baseUrl}`,
    };
  }
  return {
    woke: ok,
    detail: ok
      ? "speech start returned ok but endpoint not yet in runtime-index.json"
      : "failed to cold-wake Linger speech sidecar",
  };
}

export function buildProvisionFromLingerHome(options: {
  readonly inventory: LingerHomeInventory;
  readonly storageDir: string;
  readonly mode?: "drive" | "guide" | "dry-run";
  readonly launcherShortcut?: string;
  readonly speechEnabled?: boolean;
  readonly realtime?: SkydiveHostProvisionSpeech["realtime"];
  readonly visionOverride?: Partial<SkydiveHostProvisionVisionModel>;
}): SkydiveHostProvisionPayload {
  const baseVision = options.inventory.byok ?? options.inventory.localVision;
  const visionModel: SkydiveHostProvisionVisionModel | undefined =
    options.visionOverride?.baseUrl && options.visionOverride?.model
      ? {
          source: options.visionOverride.source ?? "byok",
          provider: options.visionOverride.provider ?? "openai-compatible",
          baseUrl: options.visionOverride.baseUrl,
          model: options.visionOverride.model,
          ...(options.visionOverride.apiKey
            ? { apiKey: options.visionOverride.apiKey }
            : {}),
          supportsVision: true,
          ...(options.visionOverride.coordinateSpace
            ? { coordinateSpace: options.visionOverride.coordinateSpace }
            : {}),
        }
      : baseVision;

  const speechEnabled = options.speechEnabled ?? true;
  return {
    schemaVersion: 1,
    storageDir: options.storageDir,
    ...(visionModel ? { visionModel } : {}),
    speech: {
      enabled: speechEnabled,
      ...(options.inventory.sileroVadPath
        ? { sileroVadOnnxPath: options.inventory.sileroVadPath }
        : {}),
      ...(speechEnabled && options.inventory.stt
        ? { stt: options.inventory.stt }
        : {}),
      ...(speechEnabled && options.inventory.tts
        ? { tts: options.inventory.tts }
        : {}),
      ...(speechEnabled && options.realtime
        ? { realtime: options.realtime }
        : {}),
    },
    preferences: {
      mode: options.mode ?? "drive",
      launcherShortcut:
        options.launcherShortcut ??
        (process.platform === "darwin"
          ? "Command+Shift+Space"
          : "Ctrl+Shift+Space"),
      proactiveWatch: false,
      idleCaptureHibernateMs: DEFAULT_IDLE_CAPTURE_HIBERNATE_MS,
    },
  };
}
