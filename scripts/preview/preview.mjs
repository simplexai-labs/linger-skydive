// Isolated desktop acceptance profile with the shipping Linger Skydive module.
// No Linger login cookies, installed keys or user history are copied.
import { join, resolve } from "node:path";
import { terraPracticeClient } from "./terra-practice.mjs";
import { createHash } from "node:crypto";
import { execFile } from "node:child_process";
import { promisify } from "node:util";
import {
  appendFileSync,
  lstatSync,
  mkdirSync,
  readdirSync,
  readFileSync,
  renameSync,
} from "node:fs";
import { setTimeout as wait } from "node:timers/promises";
import {
  practiceEndpoint,
  qwenPractice,
  sshPracticeEndpoint,
} from "./compatible.mjs";
import {
  isolatedRuntime,
  initialVoiceMode,
  bindSpeechModels,
  modelId,
  resilientLocalVoice,
  restoreLocalPreferences,
} from "./local-runtime.mjs";

function checkedDirectory(directory, privateMode = true) {
  const stat = lstatSync(directory, { throwIfNoEntry: false });
  if (!stat) return false;
  if (
    !stat.isDirectory() ||
    stat.uid !== process.getuid() ||
    (stat.mode & (privateMode ? 0o077 : 0o022)) !== 0
  )
    throw Error("Unsafe preview storage directory");
  return true;
}

export function previewStoragePath(profile, isolated, override) {
  // Electron can create the user data directory before the preview starts.
  checkedDirectory(profile, false);
  // The pinned preview host forwards storagePath only. An explicit empty
  // path keeps the same SessionMemory and receipts on SQLite :memory:.
  if (override === ":memory:" || override === "") return "";
  if (!isolated && override !== undefined) {
    const explicit = resolve(override);
    checkedDirectory(explicit);
    return explicit;
  }
  const target = join(profile, "skydive-account");
  const parent = join(profile, "memory");
  const legacy = join(parent, "local");
  const hasTarget = checkedDirectory(target);
  if (
    checkedDirectory(parent, false) &&
    checkedDirectory(legacy) &&
    readdirSync(legacy).length
  ) {
    if (hasTarget && readdirSync(target).length)
      throw Error("Conflicting preview storage directories");
    // Keep the database, its companion files and any recovery journal
    // together. The preview host owns the single-instance lock.
    renameSync(legacy, target);
  }
  return target;
}

// Keep this allowlist independent of prompt, screenshot and model payloads.
// Missing provider measurements stay absent when serialized. Zero is observed.
export function previewTurnMetrics(fields) {
  const metric = (value) => (Number.isFinite(value) ? value : undefined);
  const flag = (value) => (typeof value === "boolean" ? value : undefined);
  const domain = (value) =>
    ["engine_monotonic_ms", "companion_monotonic_ms"].find((v) => v === value);
  const launchTimeout = (value) =>
    ["app_not_launched", "screenshot_timeout", "target_mismatch"].find(
      (v) => v === value,
    );
  return {
    ok: fields.ok,
    clock_domain: domain(fields.clock_domain),
    ms: fields.total_ms,
    first: fields.first_delta_ms,
    rawFirstDelta: metric(fields.raw_first_delta_ms),
    firstAction: fields.first_action_ms,
    firstReceipt: metric(fields.first_receipt_ms),
    uiEffectConfirmed: metric(fields.ui_effect_confirmed_ms),
    frameAgeAtDispatch: metric(fields.frame_age_at_dispatch_ms),
    frameAgeClockDomain: domain(fields.frame_age_clock_domain),
    speechStoppedMonoMs: metric(fields.speech_stopped_mono_ms),
    finalTranscriptMonoMs: metric(fields.final_transcript_mono_ms),
    planStartMonoMs: metric(fields.plan_start_mono_ms),
    screenReadyMonoMs: metric(fields.screen_ready_mono_ms),
    modelFirstChunkMonoMs: metric(fields.model_first_chunk_mono_ms),
    candidateSelectedMonoMs: metric(fields.candidate_selected_mono_ms),
    nativeDispatchMonoMs: metric(fields.native_dispatch_mono_ms),
    receiptMonoMs: metric(fields.receipt_mono_ms),
    uiEffectConfirmedMonoMs: metric(fields.ui_effect_confirmed_mono_ms),
    launch_timeout_classification: launchTimeout(
      fields.launch_timeout_classification,
    ),
    refresh_frame_only: flag(fields.refresh_frame_only),
    connection_cold: flag(fields.connection_cold),
    empty_action_count: fields.empty_action_count,
    validation_retry_count: fields.validation_retry_count,
    input_tokens: metric(fields.input_tokens),
    cached_input_tokens: metric(fields.cached_input_tokens),
    cache_hit_ratio: metric(fields.cache_hit_ratio),
    compaction_window_index: metric(fields.compaction_window_index),
    compactions: fields.compactions?.map(({ step, window }) => ({
      step: metric(step),
      window: metric(window),
    })),
    long_memory_bytes: metric(fields.long_memory_bytes),
    side_effect_epoch: metric(fields.side_effect_epoch),
    steps: fields.turns,
    cancelled: fields.cancelled,
    actions: fields.commands?.length,
    command_timings: fields.commands?.map(
      ({
        queue_ms,
        execution_ms,
        started_monotonic_ms,
        completed_monotonic_ms,
        clock_domain,
      }) => ({
        queue_ms: metric(queue_ms),
        execution_ms: metric(execution_ms),
        started_monotonic_ms: metric(started_monotonic_ms),
        completed_monotonic_ms: metric(completed_monotonic_ms),
        clock_domain: domain(clock_domain),
      }),
    ),
    parseErrors: fields.parse_errors,
    timings: fields.steps?.map((step) => ({
      source: step.source,
      clock_domain: domain(step.clock_domain),
      screen_unchanged_after_action: flag(step.screen_unchanged_after_action),
      unchanged_steps: metric(step.unchanged_steps),
      alternative_required: flag(step.alternative_required),
      frame: step.frame,
      controls: step.ax_frame,
      replacement: step.replaced_by_frame,
      ready: step.input_ready_ms,
      delta: step.delta_ms,
      raw_first_delta_ms: step.raw_first_delta_ms,
      finish_reason: step.finish_reason,
      raw_response_present: step.raw_response_present,
      reasoning_extraction_count: step.reasoning_extraction_count,
      line: step.line_ms,
      settle: step.settle_ms,
      axWait: step.ax_wait_ms,
      capture: step.capture_after_action_ms,
      count: step.delta_count,
      model: step.model_ms,
      dispatch: step.dispatch_ms,
      receipt: step.receipt_ms,
      screen_ready_mono_ms: metric(step.screen_ready_mono_ms),
      model_first_chunk_mono_ms: metric(step.model_first_chunk_mono_ms),
      candidate_selected_mono_ms: metric(step.candidate_selected_mono_ms),
      native_dispatch_mono_ms: metric(step.native_dispatch_mono_ms),
      receipt_mono_ms: metric(step.receipt_mono_ms),
      ui_effect_confirmed_mono_ms: metric(step.ui_effect_confirmed_mono_ms),
      companion_clock_domain: domain(step.companion_clock_domain),
      companion_started_mono_ms: metric(step.companion_started_mono_ms),
      companion_completed_mono_ms: metric(step.companion_completed_mono_ms),
      frame_age_at_dispatch_ms: metric(step.frame_age_at_dispatch_ms),
      frame_age_clock_domain: domain(step.frame_age_clock_domain),
      launch_timeout_classification: launchTimeout(
        step.launch_timeout_classification,
      ),
      refresh_frame_only: flag(step.refresh_frame_only),
      connection_cold: flag(step.connection_cold),
    })),
  };
}

// The interactive microphone trial has the same allowlist on both sides of
// the speech bridge. Keep the actual recognition, never substitute a fixture.
export function microphoneSample(text) {
  if (
    typeof text !== "string" ||
    text.length > 90 ||
    /[\p{Cc}\p{Default_Ignorable_Code_Point}]/u.test(text)
  )
    return;
  const heard = text
    .normalize("NFKC")
    .trim()
    .replace(/\s+/gu, "")
    .replace(/[.。!]$/u, "");
  return [
    ["launch", /^打开计算器$/u],
    ["compound", /^打开计算器,?计算(?:98|九十八)(?:乘以?|×|\*)(?:98|九十八)$/u],
    [
      "mixed",
      /^打开Calculator,?计算(?:98|九十八)(?:乘以?|×|\*)(?:98|九十八)$/iu,
    ],
    ["operation", /^计算(?:98|九十八)(?:乘以?|×|\*)(?:98|九十八)$/u],
    ["question", /^(?:98|九十八)(?:乘以?|×|\*)(?:98|九十八)等于多少\??$/u],
    ["english", /^open(?:the)?calculator$/iu],
    ["greeting", /^(?:你好|hello|hi)$/iu],
    [
      "retract",
      /^打开(?:计算器)?[,。.]?(?:不[,。.]?)?(?:不要|别)打开(?:计算器)?$/u,
    ],
    ["stop", /^(?:停止|停下|停|stop|cancel)$/iu],
  ].find(([, pattern]) => pattern.test(heard))?.[0];
}

export async function launchPreview({
  SkydiveModule,
  SkydiveModelBridge,
  SkydiveSecretStore,
  ConfigStore,
  EventBus,
  skydiveCodexRuntime,
  PreviewCore,
}) {
  const { app, dialog, Menu, Tray, nativeImage, safeStorage } =
    await import("electron");
  const verify = process.argv.includes("--verify-skydive");
  const acceptance = process.argv.includes("--practice-acceptance");
  const option = (name) =>
    process.argv
      .find((arg) => arg.startsWith(name + "="))
      ?.slice(name.length + 1);
  const run = option("--practice-run");
  const backend = option("--practice-backend");
  const timing = process.argv.includes("--practice-timing");
  const voiceTrial = option("--practice-voice");
  const microphoneTrial = process.argv.includes("--practice-microphone");
  const speechRoute = option("--practice-speech");
  const playbackTrial = process.argv.includes("--practice-playback");
  if (playbackTrial && !microphoneTrial)
    throw Error("Playback checks require an isolated microphone trial");
  if (
    speechRoute !== undefined &&
    (!microphoneTrial || !["off", "local-live"].includes(speechRoute))
  )
    throw Error("Speech checks require an isolated microphone trial");
  if (
    microphoneTrial &&
    (!run || acceptance || !timing || voiceTrial || backend !== "terra")
  )
    throw Error("Microphone checks require an isolated, interactive run");
  if (
    voiceTrial !== undefined &&
    (!run || acceptance || !timing || backend !== "terra")
  )
    throw Error("Acoustic trials require an isolated, single run");
  if (
    (acceptance || run !== undefined || backend !== undefined) &&
    (!timing ||
      verify ||
      !/^[a-f0-9]{8}-(?:[a-f0-9]{4}-){3}[a-f0-9]{12}$/.test(run) ||
      !["terra", "qwen4"].includes(backend))
  )
    throw Error("Invalid practice profile");
  const selected =
    backend === "qwen4"
      ? qwenPractice
      : {
          provider: "codex-cli",
          modelName: run ? "gpt-6.1-terra" : "gpt-6.3-astra",
        };
  const spec = JSON.parse(
    readFileSync(new URL("./preview-build.json", import.meta.url), "utf8"),
  );
  const local = isolatedRuntime(process.resourcesPath, spec.kit);
  app.once("will-quit", () => local.stop());
  process.once("exit", () => local.stop());
  const base = app.getPath("userData");
  const isolated = verify || timing;
  if (
    isolated &&
    base !==
      join(
        app.getPath("appData"),
        "Linger Skydive Codex",
        verify ? "verification" : "lab",
      )
  )
    throw Error("Practice requires isolated lab storage");
  const profile = run ? join(base, "runs", run) : base;
  if (run) {
    checkedDirectory(base, false);
    const runs = join(base, "runs");
    mkdirSync(runs, { recursive: true, mode: 0o700 });
    checkedDirectory(runs);
  }
  mkdirSync(profile, { recursive: !run, mode: 0o700 });
  const storagePath = previewStoragePath(
    profile,
    isolated,
    process.env.SKYDIVE_STORAGE_PATH,
  );
  const log = (event, fields = {}) =>
    appendFileSync(
      join(profile, "verification.jsonl"),
      JSON.stringify({
        time: Date.now(),
        event,
        ...fields,
        ...(run ? { run, pid: process.pid } : {}),
      }) + "\n",
      { mode: 0o600 },
    );
  function acceptedSpeech(text, event) {
    const sample = microphoneSample(text);
    log(event, {
      sample,
      accepted: !!sample,
      chinese: /\p{Script=Han}/u.test(text),
      digits: /\d/u.test(text),
      length: Math.min(200, text?.length ?? 0),
      calculator: /计算器|calculator/iu.test(text),
      numberCount: Math.min(3, (text.match(/98|九十八/gu) ?? []).length),
    });
    return !!sample;
  }
  const previewShortcut = "Command+Shift+Space";
  const config = new ConfigStore(join(profile, "config.json"), {
    skydive: {
      enabled: true,
      ...selected,
      ...(run ? { coordinateSpace: "norm1000" } : {}),
      mode: "drive",
      ...(speechRoute
        ? { voiceMode: speechRoute, voiceModeExplicit: true }
        : {}),
      ...(microphoneTrial ? { spokenRepliesEnabled: true } : {}),
      launcherShortcut: previewShortcut,
      supportsVision: true,
    },
  });
  const bus = new EventBus();
  const runtime = skydiveCodexRuntime();
  app.on("window-all-closed", () => {});
  if (config.unreadable()) {
    if (verify) throw Error("Unreadable verification settings");
    dialog.showErrorBox(
      "Skydive",
      "无法读取验收副本的设置。为保留已选模型，未使用默认值启动。",
    );
    return app.quit();
  }
  const storedVoice = config.get().skydive ?? {};
  if (!Object.hasOwn(storedVoice, "voiceMode")) {
    const voiceMode = initialVoiceMode(
      storedVoice,
      !verify && !voiceTrial && !acceptance && local.hasVoice,
    );
    config.update({ skydive: { ...storedVoice, voiceMode } });
  }
  const viaTerra = process.argv.includes("--practice-terra-ssh");
  const tunnel = process.argv.includes("--practice-ssh");
  const stdin = process.argv.includes("--practice-stdin");
  if (viaTerra && (!acceptance || backend !== "terra" || tunnel || stdin))
    throw Error("unexpected_terra_transport");
  if (tunnel && (stdin || !run)) throw Error("ambiguous_practice_transport");
  const endpoint = tunnel
    ? sshPracticeEndpoint(
        join(process.resourcesPath, "../../.."),
        backend,
        selected,
      )
    : stdin
      ? await practiceEndpoint(backend, selected)
      : undefined;
  let practicePolicy;
  class AcceptanceBridge extends SkydiveModelBridge {
    async refreshModelCatalog(settings) {
      // A pinned trial has no reason to probe unrelated accounts or endpoints.
      if (!run) return super.refreshModelCatalog(settings);
    }
    resolveAdapterConfig(settings) {
      if (
        endpoint &&
        (settings.provider !== selected.provider ||
          settings.modelName !== selected.modelName ||
          settings.baseUrl !== selected.baseUrl)
      )
        throw Error("unexpected_practice_endpoint");
      const cfg = endpoint
        ? { provider: selected.provider, ...endpoint, supportsVision: true }
        : super.resolveAdapterConfig(settings);
      if (!run) return cfg;
      if (
        cfg.provider !== selected.provider ||
        cfg.model !== selected.modelName ||
        cfg.supportsVision === false ||
        (selected.baseUrl && cfg.baseUrl !== selected.baseUrl)
      )
        throw Error("Unexpected practice backend");
      practicePolicy =
        backend === "terra"
          ? {
              reasoningEffort: "low",
              transport: viaTerra ? "codex-ssh" : undefined,
            }
          : {
              enableThinking: false,
              reasoningEffort: undefined,
              transport: tunnel ? "ssh" : "direct",
            };
      return { ...cfg, ...practicePolicy };
    }
    async startSpeech() {
      await local.speech();
      const cfg = await super.resolveVoiceConfigAsync(
        { voiceMode: "local-live" },
        { probeSidecarHealth: true, healthTimeoutMs: 1500 },
      );
      if (!cfg.sttAdapter?.isLocalOnly) throw Error("本地语音识别服务未就绪。");
      if (!cfg.ttsAdapter?.isLocalOnly) throw Error("本地语音播报服务未就绪。");
    }
    async resolveVoiceConfigAsync(settings, options) {
      if (settings.voiceMode !== "local-live")
        return super.resolveVoiceConfigAsync(settings, options);
      const cfg = await resilientLocalVoice(
        () =>
          super.resolveVoiceConfigAsync(settings, {
            ...options,
            probeSidecarHealth: true,
          }),
        () => local.speech(),
      );
      if (!microphoneTrial) return cfg;
      const stt = cfg.sttAdapter,
        tts = cfg.ttsAdapter;
      return {
        ...cfg,
        sttAdapter: {
          ...stt,
          async transcribe(wav, options) {
            const start = Date.now();
            log("lab.asr.start", { bytes: wav.byteLength });
            try {
              const res = await stt.transcribe(wav, options);
              if (options?.signal?.aborted) return { text: "" };
              if (!acceptedSpeech(res?.text ?? "", "lab.asr.recognized"))
                return { text: "" };
              return res;
            } finally {
              log("lab.asr.end", {
                ms: Date.now() - start,
                cancelled: !!options?.signal?.aborted,
              });
            }
          },
        },
        ttsAdapter: {
          ...tts,
          async *synthesizeStream(text, options) {
            let bytes = 0;
            const start = Date.now();
            log("lab.tts.start");
            try {
              for await (const chunk of tts.synthesizeStream(text, options)) {
                if (!bytes && chunk.byteLength)
                  log("lab.tts.first", { ms: Date.now() - start });
                bytes += chunk.byteLength;
                yield chunk;
              }
            } finally {
              log("lab.tts.end", {
                bytes,
                ms: Date.now() - start,
                cancelled: !!options?.signal?.aborted,
              });
            }
          },
        },
      };
    }
    discoverLocalState() {
      const state = bindSpeechModels(super.discoverLocalState());
      const endpoint = local.endpoint;
      return !endpoint
        ? state
        : {
            ...state,
            localModelIds: [{ id: modelId, state: "loaded" }],
            localEndpoints: [endpoint],
            localEndpoint: endpoint,
          };
    }
  }
  const modelBridge = new AcceptanceBridge({
    secretStore: new SkydiveSecretStore(
      join(base, "preview-secrets.enc"),
      safeStorage,
    ),
    codexRuntime: () => runtime,
    stateDir: () => local.stateDir,
  });
  const loaded = await restoreLocalPreferences(
    config,
    { ensure: () => local.ensure(), speech: () => modelBridge.startSpeech() },
    async (kind) => {
      if (verify) throw Error("Local " + kind + " unavailable");
      const vision = kind === "vision";
      const { response } = await dialog.showMessageBox({
        type: "warning",
        message: vision ? "本地模型未能启动" : "本地语音未能启动",
        detail: vision
          ? "可重试或退出。改用 Astra 后，新请求会发送到云端。"
          : "可重试、改用系统听写或退出。模型选择保持不变。",
        buttons: ["重试", vision ? "改用 Astra" : "改用系统听写", "退出"],
        defaultId: 0,
        cancelId: 2,
      });
      return ["retry", "switch", "quit"][response];
    },
  );
  if (!loaded) return app.quit();
  const tray = new Tray(
    nativeImage
      .createFromPath(
        join(
          process.resourcesPath,
          "skydive/LingerSkydive.app/Contents/Resources/linger-skydive.icns",
        ),
      )
      .resize({ width: 18, height: 18 }),
  );
  tray.setTitle("Skydive");
  tray.setToolTip("Linger Skydive · Codex");
  const popup = () => handle(() => showMenu(buildMenu))();
  let nativeBuild, launcher;
  const lifecycle = [];
  const sky = new SkydiveModule({
    executablePath: () =>
      join(
        process.resourcesPath,
        "skydive/LingerSkydive.app/Contents/MacOS/linger-skydive",
      ),
    modelBridge,
    storagePath,
    onOpenSettings: popup,
    onPreviewReady: (build) => {
      launcher = undefined;
      nativeBuild = build;
      log("settings.connected", { build });
    },
    onPreviewState: (value) => {
      launcher = value;
      if (verify) {
        const state = value.working
          ? "working"
          : value.visible
            ? "visible"
            : value.returning
              ? "returning"
              : "closed";
        if (lifecycle.at(-1) !== state) lifecycle.push(state);
      }
    },
    relaunchAfterPermissions: () => {
      void sky
        .requestPermission("screen_recording", "relaunch")
        .then(() => sky.open())
        .catch((error) => dialog.showErrorBox("Skydive", error.message));
    },
    measureLauncher: () => {
      const { x, y, width, height } = tray.getBounds();
      return { x: x + width / 2, y: y + height / 2, diameter: height };
    },
  });
  const handle = (fn) => () => {
    void Promise.resolve()
      .then(fn)
      .catch((e) => dialog.showErrorBox("Skydive", e.message));
  };
  const showLauncher = () => {
    const channel = sky.verificationChannel;
    if (channel?.connected && (launcher?.visible || channel.open())) return;
    // The host's cold-open path also resets live speech and cancels the turn.
    const engine = sky.verificationEngine;
    if (engine?.getStatus().companionConnected) return engine.open();
    return sky.open();
  };
  const openFromHost = () => {
    if (
      !sky.verificationChannel?.connected ||
      (!launcher?.returning && !launcher?.working)
    )
      return showLauncher();
  };
  let viewers = 0;
  let paused;
  async function withHostUI(task, offline) {
    const channel = sky.verificationChannel;
    if (!channel?.connected) {
      if (offline) return offline();
      throw Error("请等待 Skydive 连接");
    }
    if (!viewers++) paused = channel.setHostUI(true);
    try {
      if (!(await paused) || !channel.connected) {
        if (offline) return offline();
        throw Error("尚未暂停采集。请等待窗口重连。");
      }
      return await task();
    } finally {
      if (!--viewers) void channel.setHostUI(false);
    }
  }
  let switching = false;
  async function selectBackend(id, value) {
    const engine = sky.verificationEngine;
    if (switching || engine.planner.isRunning)
      throw Error("请等当前任务或切换完成。");
    switching = true;
    tray.setTitle("Skydive · 切换中");
    try {
      await engine.withBackendChange(() =>
        withHostUI(async () => {
          const selectingLocal =
            id === "modelSelection" &&
            value === "openai-compatible::" + modelId;
          const previous = engine.planner.getModelAdapter();
          const endpoint = local.endpoint;
          if (selectingLocal) await local.ensure();
          if (id === "voiceMode" && value === "local-live")
            await modelBridge.startSpeech();
          if (!sky.verificationChannel?.connected)
            throw Error("设置连接已断开。");
          await sky.updateSetting(id, value);
          // The host normally rebinds only if the provider or model changes.
          // A restarted local service has a new URL even with the same name.
          if (
            selectingLocal &&
            endpoint !== local.endpoint &&
            previous === engine.planner.getModelAdapter()
          ) {
            engine.setModelAdapter(
              modelBridge.createAdapter(engine.getSettingsState()),
            );
          }
          if (
            selectingLocal &&
            (engine.planner.getModelAdapter().model !== modelId ||
              !local.endpoint)
          )
            throw Error("本地模型未就绪。");
        }),
      );
    } catch {
      const s = engine.getSettingsState();
      const voice = s.voiceMode === "local-live" ? "本地实时语音" : "系统听写";
      throw Error(
        "切换失败。当前选择为 " + s.modelName + " 和" + voice + "。请重试。",
      );
    } finally {
      switching = false;
      if (!tray.isDestroyed()) tray.setTitle("Skydive");
    }
  }
  function recoveryMenu() {
    // No settings, task titles or history until the pause is acknowledged.
    return Menu.buildFromTemplate([
      { label: "正在恢复连接", enabled: false },
      { label: "重新打开 Skydive", click: handle(showLauncher) },
      { label: "停止当前任务", click: handle(() => sky.stopSession()) },
      { label: "退出验收副本", click: () => app.quit() },
    ]);
  }
  function showMenu(create) {
    const present = (menu) =>
      new Promise((resolve) => {
        // The selected item may open a dialog on the following event loop.
        menu.once("menu-will-close", () => setImmediate(resolve));
        tray.popUpContextMenu(menu);
      });
    return withHostUI(
      () => present(create()),
      () => present(recoveryMenu()),
    );
  }
  const messageBox = (options) =>
    withHostUI(() => dialog.showMessageBox(options));
  const confirm = async (message, detail, buttons) =>
    (
      await messageBox({
        type: "question",
        message,
        detail,
        buttons,
        defaultId: buttons.length - 1,
        cancelId: buttons.length - 1,
      })
    ).response;
  const practice = (alternate) =>
    handle(async () => {
      const fixture = join(
        process.resourcesPath,
        "../../..",
        "staged/FixtureApp.app",
      );
      await promisify(execFile)("/usr/bin/codesign", [
        "--verify",
        "--deep",
        "--strict",
        fixture,
      ]);
      await promisify(execFile)("/usr/bin/open", [
        "-n",
        fixture,
        "--args",
        "--practice",
        ...(alternate ? ["--alternate"] : []),
      ]);
    });
  function transcript(turns) {
    return turns
      .map((turn) => {
        const replies = [
          ...new Set(
            [...turn.replies, turn.summary].filter((t) => t && t !== "Done"),
          ),
        ];
        const result = turn.pending.length
          ? "上一次操作待核实"
          : ({
              completed: "已完成",
              active: "执行中",
              paused_by_user: "已暂停",
              stopped: "已停止",
            }[turn.outcome] ?? "已中断");
        return [
          "你  " + turn.userText,
          ...(replies.length ? ["Skydive  " + replies.join("\n")] : []),
          "状态  " + result,
        ].join("\n");
      })
      .join("\n\n");
  }
  async function inspectTask(e, task, present = confirm) {
    const expired = () =>
      confirm("任务不可用", "这条记录已过期或已被清理。", ["关闭"]);
    const graphemes = new Intl.Segmenter(undefined, {
      granularity: "grapheme",
    });
    const characters = (text) =>
      Array.from(graphemes.segment(text), ({ segment }) => segment);
    const title = characters(task.title).slice(0, 100).join("");
    const pages = [];
    let index = 0;
    let before;
    while (true) {
      if (index === pages.length) {
        const page = e.memory.historyPage({
          taskId: task.id,
          limit: 4,
          before,
        });
        if (page.unavailable) return expired();
        // Read newest first. A long turn can span multiple dialogs.
        const text = characters(transcript(page.items) || "还没有对话。");
        for (let end = text.length; end > 0; ) {
          let start = end;
          let breaks = 0;
          while (start > 0 && end - start < 480 && breaks < 16) {
            if (text[--start].includes("\n")) breaks++;
          }
          pages.push(text.slice(start, end).join(""));
          end = start;
        }
        before = page.nextBefore;
      }
      const buttons = [
        ...(!e.planner.isRunning && !e.memory.hasPendingActions()
          ? ["继续这个任务"]
          : []),
        ...(index + 1 < pages.length || before ? ["更早的记录"] : []),
        ...(index > 0 ? ["较新的记录"] : []),
        "关闭",
      ];
      const answer = await present(title, pages[index], buttons);
      if (buttons[answer] === "继续这个任务") {
        if (!e.planner.isRunning && !e.memory.hasPendingActions()) {
          try {
            e.activateTask(task.id);
          } catch (error) {
            if (error?.message === "TASK_NOT_FOUND") return expired();
            throw error;
          }
          await sky.open();
        }
        return;
      }
      if (buttons[answer] === "更早的记录") index++;
      else if (buttons[answer] === "较新的记录") index--;
      else return;
    }
  }
  function taskItems(e, tasks, offset = 0) {
    const size = 12;
    const entries = tasks.slice(offset, offset + size).map((t) => ({
      label: t.title.slice(0, 62),
      click: handle(() => inspectTask(e, t)),
    }));
    function page(label, start) {
      entries.push({
        label,
        click: handle(() =>
          showMenu(() => Menu.buildFromTemplate(taskItems(e, tasks, start))),
        ),
      });
    }
    if (offset > 0 || tasks.length > offset + size)
      entries.push({ type: "separator" });
    if (offset > 0) page("较新的任务", offset - size);
    if (tasks.length > offset + size) page("更早的任务", offset + size);
    return entries;
  }
  function pendingDetail(e, tasks, p, index) {
    const [turn] = e.memory.history(1, undefined, p.windowId + 1, "background");
    const title =
      turn?.id === p.windowId
        ? tasks.find((task) => task.id === turn.taskId)?.title
        : undefined;
    const time =
      turn?.id === p.windowId
        ? new Date(turn.timestampMs).toLocaleString("zh-CN", { hour12: false })
        : "";
    const label = "核实操作 " + (index + 1) + " · 记录 " + p.windowId;
    // No typed command payload, replay button or inferred completion.
    const detail = [
      label,
      time,
      title,
      "操作  " + p.summary,
      "请先核对目标窗口。这里不会重复执行。",
    ]
      .filter(Boolean)
      .join("\n");
    return { label, detail };
  }
  function buildMenu() {
    const e = sky.verificationEngine,
      s = e.getSettingsState(),
      pending = e.memory.pendingActions();
    const update = (id, value) => handle(() => sky.updateSetting(id, value));
    const tasks = e.listTasks();
    const menu = [
      { label: "打开 Skydive", click: handle(showLauncher) },
      { label: "收起", click: handle(() => sky.hide()) },
      { label: "停止当前任务", click: handle(() => sky.stopSession()) },
      {
        label: "打开练习窗口",
        submenu: [
          { label: "音乐节登记 · 第一组", click: practice(false) },
          { label: "音乐节登记 · 第二组", click: practice(true) },
        ],
      },
      { type: "separator" },
      {
        label: "工作模式",
        submenu: ["drive", "guide", "background", "dry-run"].map((mode, i) => ({
          label: ["操作", "指引", "后台", "预演"][i],
          type: "radio",
          checked: s.mode === mode,
          click: update("mode", mode),
        })),
      },
      {
        label: "模型 · " + s.modelName,
        enabled: !switching && !e.planner.isRunning,
        submenu: [
          ...["gpt-6.3-astra", "gpt-6.2-sol"].map((model) => ({
            label: model,
            type: "radio",
            checked: s.modelName === model,
            click: handle(() =>
              selectBackend("modelSelection", "codex-cli::" + model),
            ),
          })),
          {
            label: modelId + " · 本机",
            type: "radio",
            checked:
              s.provider === "openai-compatible" && s.modelName === modelId,
            enabled: local.available && !e.planner.isRunning,
            click: handle(() =>
              selectBackend("modelSelection", "openai-compatible::" + modelId),
            ),
          },
        ],
      },
      {
        label: "语音",
        enabled: !switching && !e.planner.isRunning,
        submenu: ["off", "local-live"]
          .map((mode, i) => ({
            label: ["系统听写", "本地实时语音"][i],
            type: "radio",
            checked: s.voiceMode === mode,
            enabled: mode === "off" || local.hasVoice,
            click: handle(() => selectBackend("voiceMode", mode)),
          }))
          .concat([
            {
              label: "朗读回答",
              type: "checkbox",
              checked: s.spokenRepliesEnabled,
              click: update(
                "spokenRepliesEnabled",
                String(!s.spokenRepliesEnabled),
              ),
            },
          ]),
      },
      {
        label: "只观察主屏",
        type: "checkbox",
        checked: s.singleDisplay,
        click: update("singleDisplay", String(!s.singleDisplay)),
      },
      {
        label: "唤起快捷键",
        submenu: [previewShortcut, "Option+Space", "Control+Option+S"].map(
          (key) => ({
            label: key,
            type: "radio",
            checked: s.launcherShortcut === key,
            click: update("launcherShortcut", key),
          }),
        ),
      },
      {
        label: "最近任务",
        enabled: tasks.length > 0,
        submenu: taskItems(e, tasks),
      },
      ...pending.map((p, index) => {
        const { label, detail } = pendingDetail(e, tasks, p, index);
        return {
          label,
          enabled: !e.planner.isRunning && !e.memory.currentTaskId,
          click: handle(async () => {
            const result = await confirm("这次操作已经执行了吗？", detail, [
              "已执行",
              "未执行",
              "稍后核实",
            ]);
            if (
              (result === 0 || result === 1) &&
              !e.planner.isRunning &&
              !e.memory.currentTaskId
            )
              e.memory.resolveAction(
                p.id,
                result === 0 ? "executed" : "not_executed",
              );
          }),
        };
      }),
      {
        label: "清理本机记忆…",
        enabled: !e.planner.isRunning,
        click: handle(async () => {
          if (
            (await confirm(
              "清理此 Mac 上的记忆？",
              "仅删除验收副本内的共享笔记、已完成任务和相关历史。保留未完成、已暂停和待核实的任务及其资料。设置会保留。",
              ["清理", "取消"],
            )) === 0 &&
            !e.planner.isRunning
          )
            e.clearMemory();
        }),
      },
      { type: "separator" },
      {
        label: "使用引导与权限…",
        enabled: !e.planner.isRunning,
        click: handle(async () => {
          await sky.open();
          if (!sky.verificationChannel.showGuide())
            throw Error("请等待 Skydive 窗口连接");
        }),
      },
      {
        label: "运行诊断",
        click: handle(async () => {
          const result = await e.runDryRunCheck();
          await messageBox({
            message: result.ok ? "预演通过" : "预演失败",
            detail:
              "核心 " +
              spec.engineDigest.slice(0, 10) +
              " · 原生 " +
              (nativeBuild || "未连接") +
              "\n" +
              (result.error || ""),
          });
        }),
      },
      { label: "退出验收副本", click: () => app.quit() },
    ];
    return Menu.buildFromTemplate(menu);
  }
  let shutdown;
  const stop = () => (shutdown ??= sky.stop("quit"));
  let stopping = false;
  app.on("before-quit", (event) => {
    if (stopping) return;
    event.preventDefault();
    stopping = true;
    void stop().finally(() => {
      local.stop();
      app.exit(0);
    });
  });
  const routeFallback = (fields) => {
    const reason = ["timeout", "cancelled", "provider_error"].find(
      (v) => v === fields?.reason,
    );
    log("skydive.voice.router_fallback", {
      reason,
      prefetch: fields?.prefetch === true,
      active: fields?.active === true,
    });
  };
  await sky.start({
    config,
    bus,
    log: {
      info: (evt, fields) => {
        if (evt === "skydive.turn_finished")
          log(evt, previewTurnMetrics(fields));
        else if (evt === "skydive.voice.router_fallback") routeFallback(fields);
        else if (
          run &&
          [
            "skydive.voice.speech_release_incomplete",
            "skydive.voice.speech_hold_timeout",
          ].includes(evt)
        )
          log(evt);
      },
      warn: (evt, fields) => {
        // Record the parser category only, never a model line or a prompt.
        if (
          evt === "skydive.parser.rejected_line" &&
          [
            "MALFORMED_QUOTES",
            "UNKNOWN_VERB",
            "WAIT_OUT_OF_RANGE",
            "COORDINATE_OUT_OF_RANGE",
            "INVALID_ARGUMENTS",
          ].includes(fields?.code)
        )
          log(evt, { code: fields.code });
        else if (evt === "skydive.voice.router_fallback") routeFallback(fields);
        else log(evt);
      },
      error: (evt) => log(evt),
    },
  });
  const engine = sky.verificationEngine;
  // A lab trial may keep a Codex login on its original Mac. The adapter,
  // observation, planning, validation and execution still run on this Mac.
  const terra = viaTerra
    ? new PreviewCore.CodexCliModelAdapter({
        model: selected.modelName,
        reasoningEffort: "low",
        appServerClient: terraPracticeClient(
          join(process.resourcesPath, "../../.."),
        ),
      })
    : undefined;
  if (terra) engine.setModelAdapter(terra);
  function actualBackend() {
    const model = engine.planner.getModelAdapter();
    const { coordinateSpace, mode } = engine.getSettingsState();
    return {
      backend,
      coordinateSpace,
      mode,
      ...practicePolicy,
      provider: model.provider,
      model: model.model,
      configured:
        !!practicePolicy &&
        (!terra || model === terra) &&
        model.supportsVision &&
        (backend === "terra"
          ? model instanceof PreviewCore.CodexCliModelAdapter
          : model instanceof PreviewCore.OpenAICompatibleModelAdapter),
    };
  }
  let checkLiveDispatch;
  let sessionStopped = false;
  if (timing) {
    // Identify only accepted fixture requests. Never record arbitrary input.
    const requests = run
      ? JSON.parse(
          readFileSync(
            new URL("./practice-requests.json", import.meta.url),
            "utf8",
          ),
        )
      : undefined;
    const requestName = (text) =>
      requests &&
      [
        ...Object.keys(requests.replies),
        ...Object.keys(requests.live),
        ...Object.keys(requests.tier0),
        "read",
        "mark",
        "claim",
        "move",
        "fill",
        "pay",
        "drag",
        "scroll",
        "timed",
        "hold",
      ].find(
        (name) =>
          text ===
          (requests.pointer[name] ??
            requests.full[name] ??
            requests.replies[name] ??
            requests.tier0[name] ??
            requests.live[name]),
      );
    let frames = 0;
    let submission = 0;
    // Real acoustic checks use the production speech and execution paths.
    // Discard incidental room speech before any history, logging or network
    // use. Never replace recognized words with the requested test phrase.
    if (microphoneTrial) {
      // Play the same neutral reference through the companion on both
      // routes. The interrupting command must arrive through the microphone.
      let armed = true;
      let listening = false;
      if (playbackTrial)
        engine.on("micState", ({ state }) => {
          listening = state === "listening";
          if (state === "off") armed = true;
          if (!armed || !listening) return;
          armed = false;
          setTimeout(() => {
            if (!listening || !engine.server.isClientConnected) return;
            log("lab.microphone.reference");
            engine.server.sendJson("say", {
              text: "We are walking along the river and watching the boats return to the harbor. ".repeat(
                2,
              ),
              speak: true,
            });
          }, 400).unref();
        });
      const emit = engine.server.emit.bind(engine.server);
      engine.server.emit = (event, ...args) => {
        if (event === "message") {
          const { type, data } = args[0] ?? {};
          if (
            type === "input.text" &&
            (data?.source !== "voice" ||
              !acceptedSpeech(data.text, "lab.microphone.final"))
          )
            return false;
          if (
            type === "voice.speculative_pause" &&
            data?.partial_text &&
            !microphoneSample(data.partial_text)
          )
            args[0] = {
              ...args[0],
              data: { ...data, partial_text: undefined },
            };
          if (type === "ui.action" && data?.action === "stop")
            log("lab.microphone.stop");
          if (
            type === "audio.playback.state" ||
            type === "audio.playback_state"
          )
            log("lab.microphone.playback", {
              playing: data?.playing === true || data?.speaking === true,
              speaker: data?.route === "speaker",
              duplex: data?.aec_full_duplex === true,
            });
        }
        return emit(event, ...args);
      };
    }
    if (run)
      engine.on("voiceRouteDecision", (decision) => {
        const intent = [
          "stop",
          "ignore",
          "look",
          "open_app",
          "press_key",
          "dictate",
        ].find((v) => v === decision.intent);
        log("lab.voice.decision", { intent });
      });
    const gameCommands = new Map();
    let confirmation;
    let replyRequest,
      replyParts,
      visibleMessages = 0;
    function markInput(data) {
      // A stop or retraction is an input boundary, not a new task. Keep
      // recording any actual commands and completions independently.
      if (
        microphoneTrial &&
        ["stop", "retract"].includes(microphoneSample(data.text))
      )
        return;
      submission++;
      gameCommands.clear();
      confirmation = undefined;
      replyRequest = requestName(data.text);
      visibleMessages = 0;
      replyParts =
        requests && Object.hasOwn(requests.replies, replyRequest)
          ? []
          : undefined;
      log("practice.submitted", {
        ...sample(),
        request: replyRequest,
        source: data.source === "voice" ? "voice" : "editor",
        targetPid: data.target_pid,
        submittedMs: data.submitted_monotonic_ms,
      });
    }
    if (microphoneTrial)
      engine.on("voiceTranscript", (text) => {
        if (engine.voice.voiceMode === "local-live") {
          if (!acceptedSpeech(text, "lab.microphone.final"))
            throw Error("Unfiltered local trial input");
          markInput({ text, source: "voice" });
        }
      });
    const labelSample = () => {
      if (!requests || !Object.hasOwn(requests.tier0, replyRequest)) return {};
      const frame = engine.frameRing.latestComplete()?.meta;
      const ax = engine.frameRing.latestAx;
      const literal = requests.tier0[replyRequest].split(/["\u201c\u201d]/u)[1];
      return {
        labelProbe: {
          revision: frame?.interruption_revision,
          exclusion: frame?.exclusion_epoch,
          gen: frame?.frame_gen,
          foreground: frame?.capture_bundle_id === frame?.frontmost_bundle_id,
          samePid: ax?.target_pid === frame?.capture_pid,
          truncated: ax?.truncated,
          readable: frame?.can_read_labels,
          count: ax?.elements.length,
          display: frame?.display_id,
          area: frame?.active_display_rect,
          staticHits: literal
            ? ax?.elements
                .filter(
                  (el) => el.role === "AXStaticText" && el.value === literal,
                )
                .map((el) => ({
                  named: !!el.name,
                  enabled: el.enabled,
                  dialog: el.in_dialog,
                }))
            : undefined,
          dialogs: ax?.elements.filter((el) => el.in_dialog).length,
          exact: ax?.elements.filter((el) => el.name === literal).length,
          vision: frame?.visual_labels?.filter((el) => el.text === literal)
            .length,
          resolvable: !!PreviewCore.resolveTier0Command?.({
            frameMeta: frame,
            axElements: ax,
            mode: "drive",
            coordinateSpace: "norm1000",
            userText: requests.tier0[replyRequest],
          }),
        },
      };
    };
    const sample = () => ({
      ...labelSample(),
      frames,
      frame: engine.frameRing.latestComplete()?.seq,
      controls: engine.frameRing.latestAx?.frame_seq,
      ...(run ? { submission, ...actualBackend() } : {}),
    });
    engine.on("frame", () => {
      frames++;
    });
    engine.server.prependListener("message", ({ type, data }) => {
      if (
        run &&
        [
          "mic.state",
          "voice.speech_onset",
          "voice.speech_resumed",
          "voice.speculative_pause",
          "input.audio.start",
          "input.audio.end",
        ].includes(type)
      ) {
        log("lab.voice", {
          kind: type,
          state: [
            "listening",
            "off",
            "muted",
            "unavailable",
            "paused",
            "connecting",
          ].find((v) => v === data?.state),
          commit: typeof data?.commit === "boolean" ? data.commit : undefined,
          seq: Number.isSafeInteger(data?.seq) ? data.seq : undefined,
        });
      }
      if (
        run &&
        type === "ax.elements" &&
        Number.isSafeInteger(data.frame_seq)
      ) {
        // Measure table arrival against the frame, without capturing any AX
        // contents, application identifiers, bounds or screenshots.
        const frame = data.frame_seq;
        queueMicrotask(() => {
          const ax = engine.frameRing.latestAx;
          log("lab.controls", {
            frame,
            current: engine.frameRing.latestComplete()?.seq,
            accepted: ax?.frame_seq === frame && ax.table_id === data.table_id,
            truncated: data.truncated === true,
            elementCount: data.elements?.length,
          });
        });
      }
      if (
        run &&
        type === "media.frame.meta" &&
        Number.isSafeInteger(data.seq)
      ) {
        const ms = data.lab_frame_ms;
        // Include timings only, never paths, labels, coordinates or images.
        if (
          Array.isArray(ms) &&
          ms.length === 5 &&
          ms.every((v) => Number.isFinite(v) && v >= 0)
        ) {
          const [sampleMs, inspectMs, rasterMs, jpegMs, publishMs] = ms.map(
            (v) => Math.round(v * 1000) / 1000,
          );
          log("lab.capture", {
            frame: data.seq,
            gen: data.frame_gen,
            foreground: data.capture_bundle_id === data.frontmost_bundle_id,
            revision: data.interruption_revision,
            exclusion: data.exclusion_epoch,
            launch: data.request_id?.startsWith("launch-") || undefined,
            captureMs: data.capture_monotonic_ms,
            still: data.lab_still === true,
            verifying: !!data.verification_cmd_id,
            sampleMs,
            inspectMs,
            rasterMs,
            jpegMs,
            publishMs,
          });
        }
      }
      if (type === "input.text") markInput(data);
      if (run && type === "confirm.response") {
        log("practice.decision", {
          submission,
          denied:
            data.approved === false &&
            data.source === "cancel" &&
            !!confirmation &&
            data.confirm_id === confirmation.confirm_id &&
            data.cmd_id === confirmation.cmd_id &&
            data.check_id === confirmation.check_id,
        });
        confirmation = undefined;
      }
      if (run && type === "computer.input.nack") {
        log("practice.interruption", {
          submission,
          reason: data.reason,
          scope: data.scope,
          revision: data.interruption_revision,
          interruptedMs: data.interrupt_monotonic_ms,
          released: data.held_released?.filter((key) => /^[wasd]$/i.test(key)),
        });
      }
    });
    if (run) {
      // Observe successful socket writes only. Never retain free-form text,
      // authorization bindings or the content of any keystroke.
      engine.on("commandResult", (result) => {
        const item = gameCommands.get(result.cmd_id);
        if (!item) return;
        gameCommands.delete(result.cmd_id);
        log("practice.game", {
          submission,
          ...item,
          ok: result.ok,
          status: result.status,
          startedMs: result.started_monotonic_ms,
          completedMs: result.completed_monotonic_ms,
          heldCount: result.held_modifiers?.length,
        });
      });
      const send = engine.server.sendJson.bind(engine.server);
      engine.server.sendJson = (type, data, id) => {
        if (
          type === "session.stop" ||
          (type === "audio.clear" && ["escape", "stop"].includes(data?.reason))
        )
          sessionStopped = true;
        if (
          checkLiveDispatch &&
          type === "computer.commands" &&
          !checkLiveDispatch(data)
        )
          return false;
        const sent = send(type, data, id);
        try {
          if (
            sent &&
            type === "computer.label.updated" &&
            [
              "done",
              "error",
              "idle",
              "paused",
              "working",
              "thinking",
              "acting",
              "waiting",
            ].includes(data.state)
          ) {
            log("lab.label", { state: data.state, submission });
          }
          if (
            sent &&
            (type === "say" || (type === "ink.draw" && data.shape === "answer"))
          ) {
            visibleMessages++;
            if (microphoneTrial)
              log("lab.microphone.reply", {
                submission,
                matched: /(?:^|[^0-9])9,?604(?:$|[^0-9])|九千六百零四/u.test(
                  data.text,
                ),
              });
            replyParts?.push(data.text.trim());
          }
          if (microphoneTrial && sent && type === "computer.commands")
            log("lab.microphone.dispatch", {
              submission,
              actions: data.cmds.length,
            });
          if (sent && type === "computer.commands" && data.cmds.length === 1) {
            const cmd = data.cmds[0];
            if (
              replyRequest === "survivor" &&
              ["click", "hold", "wait", "release"].includes(cmd.verb)
            ) {
              const image = engine.frameRing.latestComplete(
                (f) =>
                  f.seq === data.frame_seq && f.frameGen === data.frame_gen,
              );
              gameCommands.set(data.cmd_id, {
                verb: cmd.verb,
                keys: ["hold", "release"].includes(cmd.verb)
                  ? cmd.args.filter(
                      (k) =>
                        typeof k === "string" && /^(?:[wasd]|all)$/i.test(k),
                    )
                  : undefined,
                frame: data.frame_seq,
                revision: image?.meta.interruption_revision,
                resumeReady: image?.meta.resume_ready,
                captureMs: image?.meta.capture_monotonic_ms,
              });
            }
            if (
              requests &&
              Object.hasOwn(requests.live, replyRequest) &&
              ["type", "set_value", "drag", "click", "scroll"].includes(
                cmd.verb,
              )
            ) {
              const ax = engine.frameRing.latestAx;
              const target =
                ax?.table_id === cmd.element?.table_id
                  ? ax?.elements.find((e) => e.n === cmd.element?.index)
                  : undefined;
              const coords = (p) =>
                p && Number.isFinite(p.x) && Number.isFinite(p.y)
                  ? [p.x, p.y]
                  : undefined;
              log("practice.target", {
                submission,
                verb: cmd.verb,
                frame: data.frame_seq,
                role: /^AX[A-Za-z]{2,24}$/.test(target?.role)
                  ? target.role
                  : undefined,
                point: coords(cmd.target),
                end: coords(cmd.end_target),
                delta:
                  cmd.verb === "scroll" &&
                  cmd.args.slice(-2).every(Number.isFinite)
                    ? cmd.args.slice(-2)
                    : undefined,
              });
            }
          }
          if (sent && type === "confirm.request") {
            const { confirm_id, cmd_id, check_id } = data;
            confirmation = { confirm_id, cmd_id, check_id };
            const { verb, target } = data.command;
            log("practice.confirm", {
              submission,
              verb,
              target,
              targetPid: data.input_capture_pid,
            });
          }
          if (sent && type === "ink.draw" && data.shape !== "answer")
            log("practice.mark", {
              submission,
              shape: data.shape,
              rect: data.rect,
            });
        } catch {
          // A failed observation must never cause a second send.
        }
        return sent;
      };
    }
    engine.on("turnCompleted", (result) => {
      // Compare only signed, fixed reply trials against the visible AppKit
      // value. Keep no arbitrary user input or model text in diagnostic logs.
      const body = replyParts?.join("\n").normalize("NFC");
      replyParts = undefined;
      const reply = body
        ? {
            length: body.length,
            digest: createHash("sha256").update(body).digest("hex"),
            matched:
              replyRequest === "hi"
                ? /\b(?:hi|hello|hey|help)\b|你好|您好|嗨/iu.test(body)
                : replyRequest === "math"
                  ? /\b178\b/u.test(body)
                  : body.length >= 360 && body.endsWith("Z8T6"),
            leak: /<\/?think\b/i.test(body),
          }
        : undefined;
      const instantFrame =
        requests && Object.hasOwn(requests.tier0, replyRequest)
          ? engine.frameRing.latestComplete(
              (f) => f.seq === result.telemetry?.steps?.[0]?.frameSeq,
            )
          : undefined;
      log("practice.finished", {
        ...sample(),
        reply,
        visibleMessages,
        turn: result.turnId,
        reason: result.cancelledReason,
        failure: [
          "app_launch_unconfirmed",
          "stale_context",
          "command_failed",
          "no_post_action_frame",
          "no_inspect_frame",
          "capture_target_changed",
          "effect_unknown",
          "command_result_timeout",
          "stagnant_ui_loop",
          "action_mode_required",
          "unverified_result",
          "instant_target_unavailable",
        ].find((v) => v === result.errorCode),
        modelSteps: result.telemetry?.steps?.filter(
          (step) => step.source === "model",
        ).length,
        instantSteps: result.telemetry?.steps?.filter(
          (step) => step.source === "instant",
        ).length,
        ...(requests && Object.hasOwn(requests.tier0, replyRequest)
          ? {
              instantFastPath: result.telemetry?.instantFastPath === true,
              instantUnavailable:
                result.errorCode === "instant_target_unavailable",
              instantFrame: instantFrame?.seq,
              instantCapturedMs: instantFrame?.meta.capture_monotonic_ms,
              instantPid: instantFrame?.meta.capture_pid,
              instantAxFrame: result.telemetry?.steps?.[0]?.axFrameSeq,
              totalSteps: result.telemetry?.steps?.length,
            }
          : {}),
        receipts: result.records.map(
          ({ command, commandResult, executed }) => ({
            verb: command.verb,
            executed,
            ok: commandResult?.ok,
            status: commandResult?.status,
            abortedAt: commandResult?.aborted_at,
            completedMs: commandResult?.completed_monotonic_ms,
            startedMs: commandResult?.started_monotonic_ms,
            focusChanged: commandResult?.post_state?.focus_changed,
            activated:
              command.verb === "open"
                ? !!commandResult?.post_state?.app_activated
                : undefined,
            indexed: command.elementIndex !== undefined,
            failure: [
              "screen_edge",
              "pointer_position_required",
              "missing_target_point",
              "unknown_element",
              "guardian_denied",
              "open_app_failed",
              "stale_context",
              "stale_display_frame",
              "review_in_progress",
              "app_not_found",
              "effect_unknown",
              "unsupported_action",
              "secure_input",
              "target_changed",
              "permission_denied",
            ].find((v) => v === commandResult?.error),
            requestedMs: command.verb === "hold" ? command.waitMs : undefined,
            timedRelease: commandResult?.observed?.timed_release === "space",
            ...(run && requests && replyRequest
              ? {
                  status: commandResult?.status,
                  pixelReview: [
                    "changed",
                    "context",
                    "permission",
                    "timeout",
                    "unavailable",
                  ].find((v) => v === commandResult?.observed?.pixel_check),
                  abortedAt: commandResult?.aborted_at,
                  startedMs: commandResult?.started_monotonic_ms,
                  completedMs: commandResult?.completed_monotonic_ms,
                  skippedBeforeDown:
                    commandResult?.observed?.skipped_before_down ===
                    "image_superseded",
                  via: [
                    "ax-insert",
                    "hid-events",
                    "pid-events",
                    "ax-press",
                    "ax",
                    "dry-run",
                    "stale_context",
                    "micro_batch_guard",
                    "micro_batch_occlusion",
                  ].find((v) => v === commandResult?.observed?.via),
                  indexed: command.elementIndex !== undefined,
                  changed: commandResult?.post_state?.value_changed,
                  queryMatched:
                    command.verb === "type" && replyRequest === "search"
                      ? command.text === "黄仁勋"
                      : undefined,
                  expiredHold:
                    commandResult?.observed?.timed_release ===
                      command.keys?.[0] && command.verb === "hold",
                  keys: command.keys?.filter((k) =>
                    /^(?:[wasd]|left|right|up|down|space|return|enter|all)$/i.test(
                      k,
                    ),
                  ),
                  heldCount: commandResult?.held_modifiers?.length,
                }
              : {}),
          }),
        ),
        ok: result.ok,
        rateLimited: result.telemetry?.rateLimited,
        modelBusy:
          /model[ _-]?busy|practice_http_(?:429|503)\b/i.test(
            result.error ?? "",
          ) || undefined,
        timeout:
          result.cancelledReason === "turn_timeout" ||
          /timed? ?out|timeout/i.test(result.error ?? ""),
        missingImage: result.error === "No complete screen frame available",
        cancelled: !!result.cancelledReason,
        commands: result.records.map(({ command, commandResult }) => [
          command.verb,
          commandResult?.code,
        ]),
      });
    });
  }
  if (verify && engine.getSettingsState().launcherShortcut !== previewShortcut)
    await sky.updateSetting("launcherShortcut", previewShortcut);
  // Build the bounded session snapshot locally. Only relevant text enters a
  // model turn. VFS and history data never go into the diagnostic log.
  const restored = engine.memory.bootstrap();
  log("memory.ready", {
    tasks: restored.tasks.length,
    files: restored.files.length,
    deferred: restored.deferredTasks.length + restored.deferredFiles.length,
  });
  tray.on("click", popup);
  tray.on("right-click", popup);
  app.on("activate", handle(openFromHost));
  app.on("second-instance", handle(openFromHost));
  log("starting", {
    ...spec,
    node: process.versions.node,
    electron: process.versions.electron,
    model: engine.planner.getModelAdapter().model,
  });
  await sky.open();
  const end = Date.now() + 6000;
  while (Date.now() < end && (!nativeBuild || !launcher?.visible))
    await wait(100);
  const permissions = await sky.getPermissions();
  const status = {
    ...(run ? actualBackend() : {}),
    media: sky.getStatus().companionConnected,
    voiceMode: engine.getSettingsState().voiceMode,
    voiceChosen: config.get().skydive?.voiceModeExplicit === true,
    actualVoice: engine.voice.voiceMode,
    stt: engine.voice.hasSttAdapter,
    tts: !!engine.voice.ttsAdapter,
    handsFree: engine.voice.isHandsFree,
    settings: sky.verificationChannel.connected,
    nativeBuild,
    engineDigest: spec.engineDigest,
    nativeDigest: spec.nativeDigest,
    shellDigest: spec.shellDigest,
    fixtureDigest: spec.fixtureDigest,
    visible: launcher?.visible,
    permissions,
    actualAdapter:
      engine.planner.getModelAdapter() instanceof
      PreviewCore.CodexCliModelAdapter,
    sqlite: !!engine.memory?.path,
    core: engine instanceof PreviewCore.SkydiveEngine,
  };
  if (
    microphoneTrial &&
    ((speechRoute && status.voiceMode !== speechRoute) ||
      status.actualVoice !== status.voiceMode ||
      (status.voiceMode === "local-live" &&
        !(status.stt && status.tts && status.handsFree)))
  ) {
    log("lab.microphone.unavailable", {
      voiceMode: status.voiceMode,
      actualVoice: status.actualVoice,
      stt: status.stt,
      tts: status.tts,
    });
    throw Error("Microphone route mismatch");
  }
  log("ready", status);
  if (voiceTrial) {
    try {
      const { runVoiceTrial } = await import("./voice-trial.mjs");
      await runVoiceTrial(engine, voiceTrial, log, permissions);
    } catch {
      log("acoustic", { phase: "error" });
    } finally {
      await stop();
      app.quit();
    }
    return;
  }
  if (run && !acceptance && process.argv.includes("--practice-permissions")) {
    // Let the operator decide in the system dialog. Never change consent,
    // prompt for microphone access or run trials in this process.
    engine.on("permissions", (permissions) =>
      log("permissions", { permissions }),
    );
    for (const name of ["screen_recording", "accessibility"]) {
      if (permissions[name] !== "granted") {
        const current = await engine.requestPermission(name, "prompt");
        log("permission.requested", { name, permissions: current });
        if (current[name] !== "granted" || current.relaunch_required) break;
      }
    }
    return;
  }
  if (acceptance) {
    // LaunchServices attributes the probe and companion to this sealed lab
    // app. Remote login and the regular desktop client need no extra access.
    try {
      const { runPracticeSession } = await import("./practice-runner.mjs");
      const initialSession = engine.sessionId;
      sessionStopped = false;
      const disconnected = () => {
        sessionStopped = true;
      };
      engine.server.once("disconnected", disconnected);
      try {
        await runPracticeSession({
          sessionCurrent: () =>
            !sessionStopped &&
            !!initialSession &&
            engine.sessionId === initialSession &&
            engine.getStatus().companionConnected,
          lab: join(process.resourcesPath, "../../.."),
          run,
          backend,
          identity: spec.signingIdentity,
          openComposer: () => engine.open(),
          clearPracticeInk: () => engine.server.sendJson("ink.clear", {}),
          bindDispatchGuard: (guard) => {
            checkLiveDispatch = guard;
          },
          captureTarget: () => {
            const f = engine.frameRing.latestComplete();
            return (
              f && {
                pid: f.meta.capture_pid,
                generation: f.frameGen,
                seq: f.seq,
              }
            );
          },
          stop,
        });
      } finally {
        engine.server.off("disconnected", disconnected);
      }
    } catch {
      log("practice.aborted");
    } finally {
      app.quit();
    }
    return;
  }
  if (verify && process.argv.includes("--check-local")) {
    await selectBackend("modelSelection", "openai-compatible::" + modelId);
    const previous = engine.planner.getModelAdapter();
    local.stop();
    await selectBackend("modelSelection", "openai-compatible::" + modelId);
    const adapter = engine.planner.getModelAdapter();
    if (adapter === previous) throw Error("Stale local adapter");
    if (adapter.provider !== "openai-compatible" || adapter.model !== modelId)
      throw Error("Local adapter mismatch");
    const start = Date.now();
    let answer = "";
    const signal = AbortSignal.timeout(30000);
    try {
      for await (const piece of adapter.planStream(
        {
          turnId: "verify-local",
          userText: "What is the admission code? Only give the code.",
          mode: "drive",
          coordinateSpace: "norm1000",
          requiresVision: true,
          frameJpeg: readFileSync(join(process.cwd(), "evidence/view-1.jpg")),
          frameMeta: {
            seq: 1,
            frame_gen: 1,
            display_id: 1,
            width: 1120,
            height: 727,
            scale: 2,
            displays: [],
            cursor: { x: 100, y: 100 },
            active_display_rect: [0, 0, 1512, 982],
          },
        },
        signal,
      ))
        answer += piece;
      const elapsed = Date.now() - start;
      await selectBackend("voiceMode", "local-live");
      const cfg = await modelBridge.resolveVoiceConfigAsync({
        ...engine.getSettingsState(),
        voiceMode: "local-live",
      });
      const audioSignal = AbortSignal.timeout(30000);
      const pcm = readFileSync(
        join(process.cwd(), "evidence/generated-stop-24k.pcm"),
      );
      const transcript = await cfg.sttAdapter.transcribe(
        PreviewCore.encodePcm16ToWav(
          PreviewCore.resamplePcm16Bytes(pcm, 24000, 16000),
          16000,
        ),
        { signal: audioSignal },
      );
      let bytes = 0;
      for await (const chunk of cfg.ttsAdapter.synthesizeStream("收到。", {
        signal: audioSignal,
      }))
        bytes += chunk.byteLength;
      const summary = {
        model: adapter.model,
        rebound: adapter !== previous,
        read: answer.includes("Q7M4"),
        ms: elapsed,
        stt: engine.voice.hasSttAdapter && /停[止下]/u.test(transcript.text),
        tts: !!engine.voice.ttsAdapter && bytes > 0,
        bytes,
      };
      log("preview.local", summary);
      console.log(JSON.stringify(summary));
      if (!summary.read || !summary.stt || !summary.tts)
        throw Error("Local model or audio unavailable");
    } finally {
      if (engine.getSettingsState().voiceMode !== "off")
        await selectBackend("voiceMode", "off");
      await selectBackend("modelSelection", "codex-cli::gpt-6.3-astra");
      local.stop();
    }
  }
  if (!verify && !run) sky.verificationChannel.showGuide(true);
  if (verify && process.argv.includes("--check-model")) {
    const model = engine.planner.getModelAdapter();
    const signal = AbortSignal.timeout(40000);
    const frameMeta = {
      seq: 1,
      frame_gen: 1,
      display_id: 1,
      width: 800,
      height: 400,
      scale: 1,
      displays: [],
      cursor: { x: 400, y: 100 },
      active_display_rect: [0, 0, 800, 400],
    };
    const input = {
      turnId: "WHI-1818-host",
      mode: "drive",
      userText:
        "Click the blue Select button once. Output a click command with pixel coordinates.",
      coordinateSpace: "pixels",
      requiresVision: true,
      frameJpeg: readFileSync(join(process.cwd(), "target-1.jpg")),
      frameMeta,
      turnNumber: 1,
      maxTurns: 3,
      visualFollow: true,
    };
    const start = Date.now();
    let first,
      count = 0,
      answer = "";
    try {
      for await (const fragment of model.planStream(input, signal)) {
        first ??= Date.now() - start;
        answer += fragment;
        count++;
      }
      const point = /click\s+(\d+)\s+(\d+)/.exec(answer);
      const ok = !!(
        point &&
        Math.abs(+point[1] - 160) < 82 &&
        Math.abs(+point[2] - 200) < 38
      );
      const evidence = {
        model: model.model,
        first,
        ms: Date.now() - start,
        count,
        point: point?.slice(1, 3),
        ok,
      };
      log("preview.model", evidence);
      console.log(JSON.stringify(evidence));
      if (!ok) throw Error("Preview model missed the synthetic target");
    } finally {
      model.release?.(signal);
      PreviewCore.closeAllCodexAppServers();
    }
  }
  if (verify) {
    const menu = buildMenu();
    const controls = menu.items.filter(
      (item) => item.enabled && item.type !== "separator",
    ).length;
    const diag = await engine.runDryRunCheck();
    const suspended = await sky.verificationChannel.setHostUI(true);
    const resumed = await sky.verificationChannel.setHostUI(false);
    const sample = Array.from({ length: 25 }, (_, i) => ({
      title: "Task " + (i + 1),
    }));
    const pages = [0, 12, 24].map((offset) =>
      Menu.buildFromTemplate(taskItems(engine, sample, offset)).items.map(
        (item) => item.label,
      ),
    );
    const paging =
      pages[0].includes("更早的任务") &&
      pages[1].includes("Task 13") &&
      pages[1].includes("较新的任务") &&
      pages[2].includes("Task 25") &&
      !pages[2].includes("更早的任务");
    const before = engine.history().length;
    const task = engine.memory.requestTask("Preview restart test");
    const marker = engine.memory.beginTurn("Remember the blue square", task.id);
    engine.memory.noteReply("Blue square");
    // Verification profile only. Simulate shutdown between dispatch and
    // receipt without ever issuing the action.
    const pendingId = engine.memory.beforeDispatch(
      "fixture-" + marker.id,
      "type",
    );
    engine.memory.endTurn(marker, "completed", "Fixture");
    let readOnly = false;
    const pending = engine.memory
      .pendingActions()
      .find((p) => p.id === pendingId);
    try {
      if (pending) {
        const { detail } = pendingDetail(engine, [task], pending, 0);
        const history = Menu.buildFromTemplate(taskItems(engine, [task]));
        await inspectTask(engine, task, async (_title, page, buttons) => {
          readOnly =
            history.items[0].enabled &&
            !buttons.includes("继续这个任务") &&
            page.includes("Blue square") &&
            page.includes("待核实") &&
            detail.includes(task.title) &&
            detail.includes(String(marker.id)) &&
            !detail.includes("Remember the blue square");
          return buttons.indexOf("关闭");
        });
      }
    } finally {
      if (pendingId) engine.memory.resolveAction(pendingId, "not_executed");
    }
    lifecycle.length = 0;
    await sky.hide();
    await wait(420);
    const hidden = launcher?.visible === false && launcher.returning === false;
    const reopened = sky.verificationChannel.open();
    await wait(500);
    const shown = launcher?.visible === true && launcher.returning === false;
    await sky.hide();
    await wait(65);
    const rapidOpen = sky.verificationChannel.open();
    await wait(360);
    const stable = launcher?.visible === true && launcher.returning === false;
    const count = engine.history().length;
    const restoredTask = engine.memory
      .bootstrap()
      .tasks.find((t) => t.id === task.id);
    const last = transcript(
      engine.memory.historyPage({ taskId: task.id, limit: 2 }).items,
    ).includes("Blue square");
    // Drop only the optional settings channel after all online checks.
    await sky.hide();
    await wait(420);
    await sky.verificationChannel.close();
    const recovery = await withHostUI(
      () => false,
      async () => {
        const menu = recoveryMenu();
        const actions = menu.items.filter((i) => i.enabled);
        const revision = engine.voice.generation;
        actions[0].click();
        await wait(420);
        return (
          actions.map((i) => i.label).join("|") ===
            "重新打开 Skydive|停止当前任务|退出验收副本" &&
          engine.getStatus().state === "visible" &&
          revision === engine.voice.generation
        );
      },
    );
    const ok = Boolean(
      controls >= 8 &&
      readOnly &&
      recovery &&
      suspended &&
      resumed &&
      paging &&
      status.media &&
      status.settings &&
      status.core &&
      status.sqlite &&
      status.visible &&
      nativeBuild &&
      status.actualAdapter &&
      diag.ok &&
      hidden &&
      reopened &&
      rapidOpen &&
      stable &&
      shown &&
      count === before + 1 &&
      restoredTask &&
      last,
    );
    log("verify", {
      ok,
      readOnly,
      recovery,
      suspended,
      resumed,
      paging,
      lifecycle,
      reopened,
      rapidOpen,
      stable,
      hidden,
      shown,
      before,
      count,
      diag: diag.ok,
      build: spec.engineDigest,
    });
    console.log(
      JSON.stringify({
        status,
        lifecycle,
        reopened,
        rapidOpen,
        stable,
        controls,
        readOnly,
        recovery,
        suspended,
        resumed,
        paging,
        ok,
        before,
        count,
        hidden,
        shown,
        diag: diag.ok,
      }),
    );
    stopping = true;
    await sky.stop("quit");
    app.exit(ok ? 0 : 2);
  }
}
