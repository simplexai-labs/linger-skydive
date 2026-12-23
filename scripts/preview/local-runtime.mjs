// Acceptance services use only the model files staged next to the preview.
// They never use Linger's running pool, production state, or cloud speech keys.
import { spawn, execFile } from "node:child_process";
import { randomBytes } from "node:crypto";
import {
  existsSync,
  realpathSync,
  mkdtempSync,
  writeFileSync,
  rmSync,
  statSync,
} from "node:fs";
import { createServer } from "node:net";
import { join, resolve } from "node:path";
import { promisify } from "node:util";
import { once } from "node:events";
import { setTimeout as wait } from "node:timers/promises";

export const modelId = "Ornith-1.5-9B";
const local = "127.0.0.1";
export const speechServices = {
  speech: { model: "qwen3-asr-0.6b", port: "28190" },
  tts: { model: "moss-tts-nano-100m", port: "28191", voice: "Xiaoyu" },
};

// Existing profiles can predate voiceModeExplicit. A saved "off" is
// system dictation. Preserve it and the legacy push-to-talk preference.
export function initialVoiceMode(settings, installed) {
  if (Object.hasOwn(settings, "voiceMode")) return settings.voiceMode ?? "off";
  if (settings.voiceModeExplicit) return "off";
  if (Object.hasOwn(settings, "voiceSttEnabled"))
    return settings.voiceSttEnabled ? "push-to-talk" : "off";
  return installed ? "local-live" : "off";
}
export function speechServiceReady(kind, health) {
  return (
    health?.status === "ok" &&
    health.active_model === speechServices[kind].model
  );
}

// This kit reports active_model. The pinned desktop bridge reads model,
// otherwise it defaults to whisper-1 / tts-1 and the local services reject it.
export function bindSpeechModels(state) {
  const bound = { ...state };
  for (const [kind, spec] of Object.entries(speechServices)) {
    const field = kind + "Sidecar";
    const service = state[field];
    if (!service) continue;
    const url = new URL(service.baseUrl);
    if (url.hostname !== local || url.port !== spec.port) {
      delete bound[field];
      continue;
    }
    bound[field] = {
      ...service,
      model: spec.model,
      ...(spec.voice ? { voice: spec.voice } : {}),
    };
  }
  return bound;
}

// A saved local preference must never implicitly send a turn to a cloud model.
// The companion has not started yet, so this prompt cannot be screen captured.
export async function restoreLocalPreferences(config, runtime, decide) {
  for (const kind of ["vision", "voice"]) {
    const current = config.get().skydive;
    const vision = kind === "vision";
    const selected = vision
      ? current?.provider === "openai-compatible" &&
        current.modelName === modelId
      : current?.voiceMode === "local-live";
    if (!selected) continue;
    for (;;) {
      try {
        if (vision) await runtime.ensure();
        else await runtime.speech();
        break;
      } catch {
        const choice = await decide(kind);
        if (choice === "retry") continue;
        if (choice !== "switch") return false;
        const next = vision
          ? { provider: "codex-cli", modelName: "gpt-6.3-astra", baseUrl: "" }
          : { voiceMode: "off", voiceModeExplicit: true };
        config.update({ skydive: { ...current, ...next } });
        break;
      }
    }
  }
  return true;
}

// Local speech processes can expire while the launcher stays open. Probe
// before each utterance and refresh the endpoint before sending any samples.
// Do not retry a partially sent utterance or restart a streaming reply.
export async function resilientLocalVoice(resolveVoice, start) {
  async function ready(service, signal) {
    signal?.throwIfAborted();
    let config = await resolveVoice();
    if (!config[service]) {
      signal?.throwIfAborted();
      await start();
      signal?.throwIfAborted();
      config = await resolveVoice();
    }
    signal?.throwIfAborted();
    return config;
  }
  // The engine selects native dictation if the STT adapter disappears.
  // Preserve the chosen local route even during a transient outage.
  return {
    voiceMode: "local-live",
    handsFree: true,
    sttAdapter: {
      id: "stt:" + speechServices.speech.model,
      isLocalOnly: true,
      preferredSampleRate: 16000,
      async transcribe(wav, options) {
        const { sttAdapter } = await ready("sttAdapter", options?.signal);
        if (!sttAdapter?.isLocalOnly) throw Error("本地语音识别服务未就绪。");
        return sttAdapter.transcribe(wav, options);
      },
    },
    ttsAdapter: {
      id: "tts:" + speechServices.tts.model,
      isLocalOnly: true,
      async *synthesizeStream(text, options) {
        const { ttsAdapter } = await ready("ttsAdapter", options?.signal);
        if (!ttsAdapter?.isLocalOnly) throw Error("本地语音合成服务未就绪。");
        yield* ttsAdapter.synthesizeStream(text, options);
      },
    },
  };
}

async function unusedPort() {
  const server = createServer();
  server.listen(0, local);
  await once(server, "listening");
  const { port } = server.address();
  await new Promise((resolve) => server.close(resolve));
  return port;
}

export function isolatedRuntime(resources, kit) {
  const root = resolve(resources, "../../..", "speech-eval");
  const models = join(root, "models");
  const home = join(root, "home");
  const stateDir = join(home, ".local/state/localmodels");
  const binary = join(models, "engines/b12977-metal/llama-server");
  const weights = join(models, "models", modelId + "-Q4_K_M.gguf");
  const projector = join(
    models,
    "models/assets/mmproj-" + modelId + "-BF16.gguf",
  );
  const owned = (p) =>
    existsSync(p) &&
    realpathSync(p) === p &&
    statSync(p).uid === process.getuid();
  const available = () => [root, home, binary, weights, projector].every(owned);
  const hasVoice = () =>
    !!kit &&
    [
      root,
      home,
      kit.path,
      kit.python,
      join(models, "speech", speechServices.speech.model, "encoder.int8.onnx"),
      join(models, "speech", speechServices.speech.model, "decoder.int8.onnx"),
      join(
        models,
        "tts",
        speechServices.tts.model,
        "moss_tts_decode_step.onnx",
      ),
      join(
        models,
        "tts",
        speechServices.tts.model,
        "moss_audio_tokenizer_decode_step.onnx",
      ),
    ].every(owned);
  let child, endpoint, starting, startingSpeech;
  async function start() {
    if (!available()) throw Error("验收目录缺少本地模型。");
    const port = await unusedPort();
    const auth = mkdtempSync(join(root, "model-"));
    const key = join(auth, "auth");
    const token = randomBytes(32).toString("hex");
    writeFileSync(key, token + "\n", { mode: 0o600, flag: "wx" });
    try {
      child = spawn(
        binary,
        [
          "-m",
          weights,
          "--mmproj",
          projector,
          "--alias",
          modelId,
          "--ctx-size",
          "12288",
          "--parallel",
          "1",
          "--threads",
          "2",
          "--threads-batch",
          "2",
          "--host",
          local,
          "--port",
          String(port),
          "--no-ui",
          "--reasoning",
          "off",
          "--api-key-file",
          key,
          "--log-disable",
        ],
        {
          stdio: "ignore",
          env: { HOME: home, PATH: "/usr/bin:/bin", OMP_NUM_THREADS: "2" },
        },
      );
      const processRef = child;
      let failed = false;
      const ended = () => {
        failed = true;
        if (child === processRef) {
          child = undefined;
          endpoint = undefined;
        }
      };
      processRef.once("error", ended);
      processRef.once("exit", ended);
      const baseUrl = "http://" + local + ":" + port + "/v1";
      for (let n = 0; n < 120 && !failed; n++) {
        await wait(250);
        try {
          const res = await fetch(baseUrl + "/models", {
            headers: { authorization: "Bearer " + token },
            redirect: "error",
            signal: AbortSignal.timeout(650),
          });
          if (!res.ok) continue;
          if (
            (await res.json()).data.some((item) => item.id === modelId) &&
            !failed
          ) {
            endpoint = {
              modelId,
              baseUrl,
              apiKey: token,
              supportsVision: true,
              thinkingControl: "enable_thinking",
            };
            return;
          }
        } catch {
          /* server is still loading */
        }
      }
      processRef.kill("SIGTERM");
      throw Error("本地视觉模型未就绪。");
    } finally {
      rmSync(auth, { recursive: true, force: true });
    }
  }
  async function speech() {
    if (!hasVoice()) throw Error("本地语音组件未就绪。");
    const env = {
      HOME: home,
      PATH: "/usr/bin:/bin:/usr/sbin:/sbin",
      HF_HUB_OFFLINE: "1",
      PIP_NO_INDEX: "1",
      PIP_DISABLE_PIP_VERSION_CHECK: "1",
      PYTHONDONTWRITEBYTECODE: "1",
      OMP_NUM_THREADS: "2",
      LOCALMODELS_STATE_DIR: join(root, "state"),
    };
    for (const [kind, { model, port }] of Object.entries(speechServices)) {
      try {
        await promisify(execFile)(
          kit.python,
          [
            kit.path,
            "run",
            kind,
            "start",
            "--base-dir",
            models,
            "--model",
            model,
            "--port",
            port,
            "--idle-exit-seconds",
            "900",
            "--json",
          ],
          { env, timeout: 50000, cwd: root },
        );
        const res = await fetch("http://" + local + ":" + port + "/health", {
          signal: AbortSignal.timeout(2500),
          redirect: "error",
        });
        if (!res.ok || !speechServiceReady(kind, await res.json()))
          throw Error("Model unavailable");
      } catch {
        throw Error("本地语音服务启动失败，请检查验收目录。");
      }
    }
  }
  return {
    get available() {
      return available();
    },
    get hasVoice() {
      return hasVoice();
    },
    home,
    stateDir,
    speech() {
      startingSpeech ??= speech().finally(() => {
        startingSpeech = undefined;
      });
      return startingSpeech;
    },
    get endpoint() {
      return endpoint;
    },
    async ensure() {
      if (endpoint) return;
      starting ??= start().finally(() => {
        starting = undefined;
      });
      return starting;
    },
    stop() {
      child?.kill("SIGTERM");
      child = undefined;
      endpoint = undefined;
    },
  };
}
