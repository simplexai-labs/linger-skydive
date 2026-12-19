// Isolated desktop acceptance profile with the shipping Linger Skydive module.
// No Linger login cookies, installed keys or user history are copied.
import { app, dialog, Menu, Tray, nativeImage, safeStorage } from "electron";
import { join } from "node:path";
import { execFile } from "node:child_process";
import { promisify } from "node:util";
import { mkdirSync, readFileSync, appendFileSync } from "node:fs";
import { setTimeout as wait } from "node:timers/promises";
import {
  isolatedRuntime,
  bindSpeechModels,
  modelId,
  resilientLocalVoice,
  restoreLocalPreferences,
} from "./local-runtime.mjs";
export async function launchPreview({
  SkydiveModule,
  SkydiveModelBridge,
  SkydiveSecretStore,
  ConfigStore,
  EventBus,
  skydiveCodexRuntime,
  PreviewCore,
}) {
  const verify = process.argv.includes("--verify-skydive");
  const spec = JSON.parse(
    readFileSync(new URL("./preview-build.json", import.meta.url), "utf8"),
  );
  const local = isolatedRuntime(process.resourcesPath, spec.kit);
  app.once("will-quit", () => local.stop());
  process.once("exit", () => local.stop());
  const profile = app.getPath("userData");
  mkdirSync(profile, { recursive: true, mode: 0o700 });
  const log = (event, fields = {}) =>
    appendFileSync(
      join(profile, "verification.jsonl"),
      JSON.stringify({ time: Date.now(), event, ...fields }) + "\n",
      { mode: 0o600 },
    );
  const previewShortcut = "Command+Shift+Space";
  const config = new ConfigStore(join(profile, "config.json"), {
    skydive: {
      enabled: true,
      provider: "codex-cli",
      modelName: "gpt-6.3-astra",
      mode: "drive",
      voiceMode: "off",
      voiceModeExplicit: true,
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
  class AcceptanceBridge extends SkydiveModelBridge {
    async startSpeech() {
      await local.speech();
      const cfg = await super.resolveVoiceConfigAsync(
        { voiceMode: "local-live" },
        { probeSidecarHealth: true, healthTimeoutMs: 1500 },
      );
      if (!cfg.sttAdapter?.isLocalOnly) throw Error("本地语音识别服务未就绪。");
    }
    async resolveVoiceConfigAsync(settings, options) {
      if (settings.voiceMode !== "local-live")
        return super.resolveVoiceConfigAsync(settings, options);
      return resilientLocalVoice(
        () =>
          super.resolveVoiceConfigAsync(settings, {
            ...options,
            probeSidecarHealth: true,
          }),
        () => local.speech(),
      );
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
      join(profile, "preview-secrets.enc"),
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
    storagePath: join(profile, "memory", "local"),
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
  let stopping = false;
  app.on("before-quit", (event) => {
    if (stopping) return;
    event.preventDefault();
    stopping = true;
    void sky.stop("quit").finally(() => {
      local.stop();
      app.exit(0);
    });
  });
  await sky.start({
    config,
    bus,
    log: {
      info: (evt, fields) => {
        if (evt === "skydive.turn_finished")
          log(evt, {
            ok: fields.ok,
            ms: fields.total_ms,
            first: fields.first_delta_ms,
            steps: fields.turns,
            cancelled: fields.cancelled,
            actions: fields.commands?.length,
            parseErrors: fields.parse_errors,
            timings: fields.steps?.map((step) => ({
              source: step.source,
              frame: step.frame,
              controls: step.ax_frame,
              replacement: step.replaced_by_frame,
              ready: step.input_ready_ms,
              delta: step.delta_ms,
              line: step.line_ms,
              settle: step.settle_ms,
              axWait: step.ax_wait_ms,
              capture: step.capture_after_action_ms,
              count: step.delta_count,
              model: step.model_ms,
              dispatch: step.dispatch_ms,
              receipt: step.receipt_ms,
            })),
          });
      },
      warn: (evt) => log(evt),
      error: (evt) => log(evt),
    },
  });
  const engine = sky.verificationEngine;
  if (process.argv.includes("--practice-timing")) {
    let frames = 0;
    const sample = () => ({
      frames,
      frame: engine.frameRing.latestComplete()?.seq,
      controls: engine.frameRing.latestAx?.frame_seq,
    });
    engine.on("frame", () => {
      frames++;
    });
    engine.server.on("message", (message) => {
      if (message.type === "input.text") log("practice.submitted", sample());
    });
    engine.on("turnCompleted", (result) => {
      log("practice.finished", {
        ...sample(),
        ok: result.ok,
        rateLimited: result.telemetry?.rateLimited,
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
    media: sky.getStatus().companionConnected,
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
  log("ready", status);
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
  if (!verify) sky.verificationChannel.showGuide(true);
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
