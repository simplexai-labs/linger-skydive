import net from "node:net";
import { describe, expect, it, vi } from "vitest";
import { startHostIpcServer } from "../host-bridge/host-ipc.js";
import {
  BINARY_KIND_JPEG,
  type ComputerCommandsData,
  type ConfirmRequestData,
  type HostToCompanionMessage,
} from "../protocol/types.js";
import { createInMemoryCompanionTransportPair } from "../transport/companion-transport.js";
import {
  CompanionExecutor,
  interpolateCentripetalCatmullRom,
  resolveMacAppName,
} from "./companion-executor.js";
import { parseLiveCommand } from "./grammar.js";
import { LiveSkydiveHost } from "./host.js";
import { LiveModelClient } from "./model-client.js";
import { LIVE_PARAMS } from "./params.js";
import {
  checkDangerousShellCommand,
  createSafeBashRunner,
} from "./safe-bash.js";

describe("Skydive parity regression tests (WHI-1903)", () => {
  it("resolves Chinese and English macOS application aliases cleanly", () => {
    expect(resolveMacAppName("计算器")).toBe("Calculator");
    expect(resolveMacAppName("calculator")).toBe("Calculator");
    expect(resolveMacAppName("飞书")).toBe("Lark");
    expect(resolveMacAppName("微信")).toBe("WeChat");
    expect(resolveMacAppName("浏览器")).toBe("Google Chrome");
    expect(resolveMacAppName("终端")).toBe("Terminal");
    expect(resolveMacAppName("系统设置")).toBe("System Settings");
    expect(resolveMacAppName("CustomApp")).toBe("CustomApp");
  });

  it("enforces P2 K2/K3 golden defaults for 6-click AX/UIA coalescing and batch-windowed Fast visual context slimming", () => {
    expect(LIVE_PARAMS.fastMaxCoalescedClicks).toBe(6);
    expect(LIVE_PARAMS.fastImageStripThreshold).toBe(128);
    expect(LIVE_PARAMS.fastImageKeepTurns).toBe(16);
    expect(LIVE_PARAMS.localImageStripThreshold).toBe(8);
    expect(LIVE_PARAMS.localImageKeepTurns).toBe(4);
    expect(LIVE_PARAMS.contextWindowTokens).toBe(131_072);
  });

  it("enables chat_template_kwargs on custom BYOK models, compresses frames via linger-blob:// with 409 missingKeys recovery, and warms dual DeepSeek prefill prefixes", async () => {
    const seenBodies: Array<Record<string, unknown>> = [];
    let callCount = 0;
    let trigger409Once = false;
    let missingKeyToRequest = "";

    const fetchFn: typeof fetch = vi.fn(
      async (_input: string | URL | Request, init?: RequestInit) => {
        callCount += 1;
        const rawBody = typeof init?.body === "string" ? init.body : "{}";
        const body = JSON.parse(rawBody) as Record<string, unknown>;
        seenBodies.push(body);

        if (trigger409Once) {
          trigger409Once = false;
          return new Response(
            JSON.stringify({
              error: "missing_frame_blobs",
              missingKeys: [missingKeyToRequest],
            }),
            {
              status: 409,
              headers: { "content-type": "application/json" },
            },
          );
        }

        const sse =
          'data: {"choices":[{"delta":{"content":"done ok"}}],"usage":{"prompt_tokens":100,"completion_tokens":5}}\n\n' +
          "data: [DONE]\n\n";
        return new Response(sse, {
          status: 200,
          headers: { "content-type": "text/event-stream" },
        });
      },
    );

    const client = new LiveModelClient({
      provider: "openai-compatible",
      baseUrl: "http://192.168.10.118:3425/v1",
      model: "custom-vision-alias-35b",
      fetchFn,
      frameDedup: true,
    });

    const dataUrlA = "data:image/jpeg;base64,AAAA";
    const dataUrlB = "data:image/jpeg;base64,BBBB";
    const msgs1 = [
      {
        role: "user" as const,
        content: [
          { type: "text" as const, text: "open calculator" },
          { type: "image_url" as const, image_url: { url: dataUrlA } },
        ],
      },
    ];

    for await (const _chunk of client.streamFast(
      msgs1,
      new AbortController().signal,
    )) {
      // drain turn 1
    }

    const firstImg = (
      seenBodies[0]?.messages as Array<{
        content: Array<{ image_url?: { url: string; blob_key?: string } }>;
      }>
    )[0]?.content[1]?.image_url;
    expect(firstImg?.url).toBe(dataUrlA);
    expect(firstImg?.blob_key).toMatch(/^[0-9a-f]{24}$/);
    const keyA = firstImg!.blob_key!;

    // Turn 2: A is replaced with linger-blob://<keyA>, B is uploaded fresh.
    const msgs2 = [
      ...msgs1,
      {
        role: "user" as const,
        content: [
          { type: "text" as const, text: "next step" },
          { type: "image_url" as const, image_url: { url: dataUrlB } },
        ],
      },
    ];
    for await (const _chunk of client.streamFast(
      msgs2,
      new AbortController().signal,
    )) {
      // drain turn 2
    }

    expect(callCount).toBe(2);
    expect(seenBodies[0]?.chat_template_kwargs).toEqual({
      enable_thinking: false,
    });
    const turn2Msgs = seenBodies[1]?.messages as Array<{
      content: Array<{ image_url?: { url: string; blob_key?: string } }>;
    }>;
    expect(turn2Msgs[0]?.content[1]?.image_url?.url).toBe(
      `linger-blob://${keyA}`,
    );
    const keyB = turn2Msgs[1]?.content[1]?.image_url?.blob_key ?? "";
    expect(keyB).toMatch(/^[0-9a-f]{24}$/);

    // Turn 3: Simulate gateway returning HTTP 409 missing ONLY keyA while keeping keyB cached!
    trigger409Once = true;
    missingKeyToRequest = keyA;
    for await (const _chunk of client.streamFast(
      msgs2,
      new AbortController().signal,
    )) {
      // drain turn 3 (409 + automatic incremental resend)
    }

    expect(callCount).toBe(4);
    const retryMsgs = seenBodies[3]?.messages as Array<{
      content: Array<{ image_url?: { url: string; blob_key?: string } }>;
    }>;
    // keyA re-hydrated as data:image/..., while keyB remained deduplicated as linger-blob://!
    expect(retryMsgs[0]?.content[1]?.image_url?.url).toBe(dataUrlA);
    expect(retryMsgs[0]?.content[1]?.image_url?.blob_key).toBe(keyA);
    expect(retryMsgs[1]?.content[1]?.image_url?.url).toBe(
      `linger-blob://${keyB}`,
    );

    // DeepSeek dual-prefix rollover prefill warms BOTH chat & thinking prefixes in parallel.
    seenBodies.length = 0;
    const dsClient = new LiveModelClient({
      provider: "openai-compatible",
      baseUrl: "http://192.168.10.118:3425/v1",
      model: "deepseek-vl2-reasoner",
      fetchFn,
    });
    await dsClient.prefill(
      [{ role: "system", content: "sys" }],
      new AbortController().signal,
    );
    expect(seenBodies).toHaveLength(2);
    const modes = seenBodies
      .map(
        (b) =>
          (b.chat_template_kwargs as { thinking_mode?: string } | undefined)
            ?.thinking_mode,
      )
      .sort();
    expect(modes).toEqual(["chat", "thinking"]);
    expect(seenBodies.every((b) => b.max_tokens === 1)).toBe(true);
  });

  it("enforces LIVE_PARAMS golden defaults, Drive/Guide 2-mode slimming, Guide per-turn notice with byte-constant System Prompt, and multi-line Heredoc shell directives", async () => {
    expect(LIVE_PARAMS.slowMaxTokens).toBe(6144);
    expect(LIVE_PARAMS.fastTurnMaxActions).toBe(1);
    expect(LIVE_PARAMS.contextWindowTokens).toBe(131_072);

    const { parseShellDirective, sanitizeSlowPlanForFastGear } =
      await import("./slow-gear.js");
    const heredocPlan = [
      "run_shell python3 - <<'PY'",
      "import platform",
      "print(platform.system())",
      "PY",
    ].join("\n");
    expect(parseShellDirective(heredocPlan)).toBe(
      [
        "python3 - <<'PY'",
        "import platform",
        "print(platform.system())",
        "PY",
      ].join("\n"),
    );
    expect(parseShellDirective("bash ls -la ~/Desktop")).toBe(
      "ls -la ~/Desktop",
    );
    expect(parseShellDirective("bash button is on top left")).toBeUndefined();
    // Unexecuted multi-line Heredoc directive must be completely stripped before Fast gear.
    expect(sanitizeSlowPlanForFastGear(heredocPlan)).not.toContain("python3");
    expect(sanitizeSlowPlanForFastGear(heredocPlan)).not.toContain("PY");

    const { hostTransport, createCompanionClient } =
      createInMemoryCompanionTransportPair();
    const seenFastMessages: Array<
      readonly { role: string; content: unknown }[]
    > = [];

    const host = new LiveSkydiveHost({
      transport: hostTransport,
      enableHostDirectOpen: false,
      enableLocalScreenCaptureFallback: false,
      settings: { mode: "drive" },
      liveModel: {
        lastTtftMs: 12,
        lastUsage: { promptTokens: 50, completionTokens: 4, cachedTokens: 40 },
        async *streamFast(messages) {
          seenFastMessages.push(messages);
          yield 'say "Guide or Drive reply"\ndone "ok"\n';
        },
        async completeSlow() {
          return {
            content:
              '{"task_completed":true,"should_continue":false,"next_action_plan":""}',
            elapsedMs: 10,
          };
        },
        async prefill() {},
        async detectMaxModelLen() {
          return 131_072;
        },
      },
    });

    await host.start();
    const companion = createCompanionClient();
    companion.connect();
    companion.sendEnvelope("auth", {
      token: host.authToken,
      protocol_version: 1,
      protocol_minor: 1,
      app_version: "1.0.0-test",
      pid: 7171,
      capabilities: ["protocol.v1.1", "settings"],
    });
    companion.sendEnvelope("permissions.status", {
      screen_recording: "granted",
      accessibility: "granted",
      microphone: "granted",
      relaunch_required: false,
    });

    // User-visible settings expose strictly Drive & Guide.
    const modeControl = host
      .getSettings()
      .flatMap((s) => s.controls)
      .find((c) => c.id === "mode");
    expect(modeControl?.choices?.map((c) => c.value)).toEqual([
      "drive",
      "guide",
    ]);

    // Hidden modes stay out of the toggle without authorizing foreground writes.
    host.updateSetting("mode", "background");
    expect(host.getSettingsState().mode).toBe("background");
    host.updateSetting("mode", "drive");
    expect(host.getSettingsState().mode).toBe("drive");

    // Run 1 turn in Drive mode.
    await host.runTurn("check calculator");

    // Capsule toggle_mode rotates strictly drive -> guide -> drive.
    companion.sendEnvelope("ui.action", { action: "toggle_mode" });
    await vi.waitFor(() => expect(host.getSettingsState().mode).toBe("guide"));

    // Run 1 turn in Guide mode.
    await host.runTurn("point to button 9");

    companion.sendEnvelope("ui.action", { action: "toggle_mode" });
    await vi.waitFor(() => expect(host.getSettingsState().mode).toBe("drive"));

    expect(seenFastMessages.length).toBeGreaterThanOrEqual(2);
    const driveSys = seenFastMessages[0]?.[0]?.content;
    const guideSys = seenFastMessages[1]?.[0]?.content;
    // System prompt MUST stay 100% byte-identical across Drive <-> Guide switches!
    expect(typeof driveSys).toBe("string");
    expect(guideSys).toBe(driveSys);

    const extractTurnText = (rawContent: unknown): string => {
      if (typeof rawContent === "string") return rawContent;
      if (Array.isArray(rawContent)) {
        return rawContent
          .map((p) =>
            typeof (p as { text?: unknown })?.text === "string"
              ? (p as { text: string }).text
              : "",
          )
          .join("\n");
      }
      return "";
    };
    const driveUserText = extractTurnText(
      seenFastMessages[0]?.[seenFastMessages[0].length - 1]?.content,
    );
    const guideUserText = extractTurnText(
      seenFastMessages[1]?.[seenFastMessages[1].length - 1]?.content,
    );
    expect(driveUserText).not.toContain("Active surface mode: GUIDE");
    expect(guideUserText).toContain("Active surface mode: GUIDE (read-only)");

    companion.close();
    await host.stop("shutdown");
  });

  it("unblocks speculative partial pre-act under speech_hold_v2 and emits user.caption", async () => {
    const { hostTransport, createCompanionClient } =
      createInMemoryCompanionTransportPair();
    const sentToCompanion: HostToCompanionMessage[] = [];

    const host = new LiveSkydiveHost({
      transport: hostTransport,
      enableHostDirectOpen: false,
      enableLocalScreenCaptureFallback: false,
      settings: {
        mode: "drive",
        speculativeVoicePrefetch: true,
      },
      modelConfigResolver: () => ({
        provider: "fake",
        model: "fake-v1",
      }),
    });

    await host.start();
    const companion = createCompanionClient();
    companion.on("message", (env: HostToCompanionMessage) => {
      sentToCompanion.push(env);
      if (env.type === "computer.commands") {
        queueMicrotask(() => {
          companion.sendEnvelope("computer.command.results", {
            cmd_id: env.data.cmd_id,
            ok: true,
            status: "succeeded",
            code: "ok",
          });
        });
      }
    });

    companion.connect();
    companion.sendEnvelope("auth", {
      token: host.authToken,
      protocol_version: 1,
      protocol_minor: 1,
      app_version: "1.0.0-test",
      pid: 7070,
      capabilities: ["protocol.v1.1", "speech_hold_v2", "hold_epoch"],
    });
    companion.sendEnvelope("permissions.status", {
      screen_recording: "granted",
      accessibility: "granted",
      microphone: "granted",
      relaunch_required: false,
    });
    host.open();
    companion.sendEnvelope("mic.state", { state: "listening" });

    // Simulate active speech_hold_v2 onset followed by partial transcript.
    companion.sendEnvelope("voice.speech_onset", {
      seq: 1,
      monotonic_ms: 1000,
    });
    companion.sendEnvelope("voice.partial_transcript", {
      seq: 1,
      partial_text: "打开计算器",
      monotonic_ms: 1200,
    });

    await new Promise((r) => setTimeout(r, 50));

    const captionMsg = sentToCompanion.find((m) => m.type === "user.caption");
    expect(captionMsg).toBeDefined();
    if (captionMsg?.type === "user.caption") {
      expect(captionMsg.data).toEqual({
        text: "打开计算器",
        is_final: false,
        source: "voice",
      });
    }

    const openCmd = sentToCompanion.find(
      (m) => m.type === "computer.commands" && m.data.cmds[0]?.verb === "open",
    );
    expect(openCmd).toBeDefined();

    await host.stop("shutdown");
  });

  it("blocks dangerous shell commands and runs safe commands in createSafeBashRunner", async () => {
    expect(checkDangerousShellCommand("rm -rf /")).toBeDefined();
    expect(checkDangerousShellCommand("rm -rf ~")).toBeDefined();
    expect(checkDangerousShellCommand("shutdown -h now")).toBeDefined();
    expect(checkDangerousShellCommand(":(){ :|:& };:")).toBeDefined();
    expect(checkDangerousShellCommand("ls -la /tmp")).toBeUndefined();

    const runner = createSafeBashRunner();
    const blocked = await runner("rm -rf /", {
      timeoutMs: 2_000,
      signal: new AbortController().signal,
    });
    expect(blocked.ok).toBe(false);
    expect(blocked.reason).toBe("blocked_dangerous_command");

    const okRes = await runner("echo skydive_ok", {
      timeoutMs: 2_000,
      signal: new AbortController().signal,
    });
    expect(okRes.ok).toBe(true);
    expect(okRes.stdout?.trim()).toBe("skydive_ok");
  });

  it("normalizes macOS Chinese app alias in CompanionExecutor wire open command", async () => {
    const sent: Array<{ type: string; data: unknown }> = [];
    const executor = new CompanionExecutor({
      transport: {
        isClientConnected: true,
        sendJson(type, data) {
          sent.push({ type, data });
          if (type === "computer.commands") {
            const cmdId = (data as { cmd_id: string }).cmd_id;
            queueMicrotask(() => {
              executor.onCommandResult({ cmd_id: cmdId, ok: true });
            });
          }
          return true;
        },
      },
      targetOs: "macos",
      postOpenFreshMetaTimeoutMs: 2,
      enableHostDirectOpen: false,
    });

    const res = await executor.execute(
      {
        verb: "open_app",
        kind: "gui",
        args: { app: "计算器" },
        raw: 'open_app "计算器"',
      },
      undefined,
      new AbortController().signal,
    );

    // A valid alias alone is no proof of activation.
    expect(res).toMatchObject({ ok: false, error: "effect_unknown" });
    const cmdPayload = sent.find((m) => m.type === "computer.commands")
      ?.data as { cmds: Array<{ verb: string; args: string[] }> };
    expect(cmdPayload.cmds[0]?.args[0]).toBe("Calculator");
    executor.dispose();
  });

  it("keeps hands-free recording active after user_barge_in audio.clear", async () => {
    const { VoiceSessionController } =
      await import("../voice/voice-session.js");
    const ctrl = new VoiceSessionController({
      voiceMode: "local-live",
      handsFree: true,
      useNeuralVad: false,
      sttAdapter: {
        id: "fake",
        async transcribe() {
          return { text: "打开计算器", durationMs: 10 };
        },
      },
      onTranscript: () => {},
      onSendAudioClear: () => {},
      onStopRequested: () => {},
      isAgentBusy: () => false,
    });
    ctrl.handleAudioStart(24_000, false);
    expect(ctrl.isRecording).toBe(true);
    ctrl.handleAudioClear("user_barge_in");
    expect(ctrl.isRecording).toBe(true);
    ctrl.handleAudioClear("stop");
    expect(ctrl.isRecording).toBe(false);
    ctrl.dispose();
  });

  it("normalizes quiet laptop microphone PCM16 utterances before STT without amplifying silence", async () => {
    const { normalizeUtterancePcm16ForStt } =
      await import("../voice/voice-session.js");
    // Quiet speech (~260 peak, -42 dBFS) gets boosted cleanly into SenseVoice's sweet spot.
    const quiet = new Uint8Array(64);
    const qv = new DataView(quiet.buffer);
    for (let i = 0; i < 32; i += 1) {
      qv.setInt16(i * 2, i % 2 === 0 ? 260 : -260, true);
    }
    const boosted = normalizeUtterancePcm16ForStt(quiet);
    const bv = new DataView(boosted.buffer);
    expect(Math.abs(bv.getInt16(0, true))).toBe(260 * 32);

    // Pure ambient silence (<40 peak) stays untouched.
    const silent = new Uint8Array(64);
    const sv = new DataView(silent.buffer);
    sv.setInt16(0, 15, true);
    expect(normalizeUtterancePcm16ForStt(silent)).toBe(silent);
  });

  it("releases false-positive companion speech_hold_v2 locks automatically when server VAD sees no speech", async () => {
    const pair = createInMemoryCompanionTransportPair({
      endpoint: "in-memory://parity-speech-hold-watchdog",
    });
    const host = new LiveSkydiveHost({
      transport: pair.hostTransport,
      storagePath: ":memory:",
      settings: { mode: "drive", voiceMode: "local-live" },
      voiceConfigResolver: () => ({
        voiceMode: "local-live",
        sttAdapter: {
          id: "test-stt",
          async transcribe() {
            return { text: "", durationMs: 10 };
          },
        },
      }),
      liveModel: {
        async *streamFast() {
          yield 'done "ok"\n';
        },
        async completeSlow() {
          return {
            content:
              '{"task_completed":true,"should_continue":false,"next_action_plan":""}',
            elapsedMs: 1,
          };
        },
        async prefill() {},
        async detectMaxModelLen() {
          return 32768;
        },
      },
    });
    await host.start();

    const holds: Array<{
      hold_epoch: number;
      held: boolean;
      speech_seq?: number;
    }> = [];
    const companion = pair.createCompanionClient();
    companion.on("message", (msg) => {
      if (msg.type === "computer.hold") {
        holds.push(
          msg.data as {
            hold_epoch: number;
            held: boolean;
            speech_seq?: number;
          },
        );
      }
    });
    companion.connect();
    companion.sendEnvelope("auth", {
      token: host.authToken,
      protocol_version: 1,
      protocol_minor: 1,
      app_version: "1.0.0-test",
      pid: 9394,
      capabilities: ["protocol.v1.1", "speech_hold_v2", "mic_control"],
    });
    companion.sendEnvelope("mic.state", { state: "listening" });
    companion.sendEnvelope("voice.speech_onset", {
      seq: 42,
      monotonic_ms: 2000,
    });

    // In server hands-free mode, host Silero VAD is the sole speech authority:
    // residual companion RMS speech_onset must NEVER lock held=true and immediately releases speech_hold_v2.
    await vi.waitFor(
      () => {
        expect(holds.some((h) => h.held === false && h.speech_seq === 42)).toBe(
          true,
        );
      },
      { timeout: 1_000 },
    );
    expect(holds.some((h) => h.held === true)).toBe(false);
    expect(holds.some((h) => h.held === true && h.speech_seq === 42)).toBe(
      false,
    );

    await host.stop();
  });

  it("allows 10+ zero-click overlay ellipses in one Fast turn without hitting the GUI 8-action burst cap", async () => {
    const pair = createInMemoryCompanionTransportPair({
      endpoint: "in-memory://parity-overlay-burst",
    });
    const drawn: unknown[] = [];
    const host = new LiveSkydiveHost({
      transport: pair.hostTransport,
      storagePath: ":memory:",
      settings: { mode: "drive" },
      liveModel: {
        async *streamFast() {
          const lines: string[] = [];
          for (let i = 0; i < 12; i += 1) {
            lines.push(
              `# avatar-${String(i + 1)}\nellipse ${String(100 + i * 50)} 200 24 24 0 color=coral width=4`,
            );
          }
          lines.push('done "circled all 12"');
          yield `${lines.join("\n")}\n`;
        },
        async completeSlow() {
          return {
            content:
              '{"task_completed":true,"should_continue":false,"next_action_plan":""}',
            elapsedMs: 1,
          };
        },
        async prefill() {},
        async detectMaxModelLen() {
          return 32768;
        },
      },
    });
    await host.start();

    const companion = pair.createCompanionClient();
    companion.on("message", (msg) => {
      if (msg.type === "ink.draw") {
        drawn.push(msg.data);
      }
    });
    companion.connect();
    companion.sendEnvelope("auth", {
      token: host.authToken,
      protocol_version: 1,
      protocol_minor: 1,
      app_version: "1.0.0-test",
      pid: 9395,
      capabilities: ["protocol.v1.1", "speech_hold_v2"],
    });

    const res = await host.runTurn("把所有头像都圈出来");
    expect(res.ok).toBe(true);
    expect(drawn).toHaveLength(12);

    await host.stop();
  });

  it("includes strict overlay visual grounding and macOS window resize rules in the system prompt", async () => {
    const { buildLiveSystemPrompt, resolutionNote } =
      await import("./prompts.js");
    const prompt = buildLiveSystemPrompt({ os: "macos" });
    expect(prompt).toContain("NEVER extrapolate a row/grid");
    expect(prompt).toContain("re-read every coordinate fresh");
    expect(prompt).toContain("osascript");
    expect(prompt).toContain("WITHOUT emitting `done`");

    // In norm1000 mode, omit raw pixel dimensions so non-thinking vision models
    // never confuse WxH with 0..1000 normalized coordinates.
    const normNote = resolutionNote(
      {
        seq: 24,
        width: 1216,
        height: 622,
        activeDisplayId: 2,
      },
      "norm1000",
    );
    expect(normNote).toContain("normalized 0..1000");
    expect(normNote).not.toContain("1216×622");
  });

  it("auto-selects norm1000 coordinate space for Qwen4-VL and projects 0..1000 clicks & ellipses accurately to global display points", async () => {
    const { resolveEffectiveCoordinateSpace } =
      await import("../display/composition.js");
    expect(
      resolveEffectiveCoordinateSpace(
        "auto",
        "openai-compatible",
        "gpu3-qwen4/qwen4-35b-a3b-ud-q4_k_xl",
      ),
    ).toBe("norm1000");
    expect(
      resolveEffectiveCoordinateSpace(
        "pixels",
        "openai-compatible",
        "gpu3-qwen4/qwen4-35b-a3b-ud-q4_k_xl",
      ),
    ).toBe("pixels");

    const { CompanionExecutor } = await import("./companion-executor.js");
    const { parseLiveCommand } = await import("./grammar.js");
    const sent: Array<{ type: string; data: unknown }> = [];
    const exec = new CompanionExecutor({
      transport: {
        isClientConnected: true,
        sendJson(type, data) {
          sent.push({ type, data });
          if (type === "computer.commands") {
            const cmdId = (data as { cmd_id: string }).cmd_id;
            queueMicrotask(() => {
              exec.onCommandResult({
                cmd_id: cmdId,
                ok: true,
                status: "succeeded",
                code: "ok",
              });
            });
          }
          return true;
        },
      },
      getMode: () => "drive",
      getCoordinateSpace: () => "norm1000",
      shouldSendSessionLease: () => false,
    });

    // Simulate secondary 2560x1440 monitor at x=1470 captured as 1152x648 frame.
    exec.onFrameMeta({
      seq: 10,
      frame_gen: 1,
      display_id: 2,
      width: 1152,
      height: 648,
      scale: 1,
      active_display_rect: [1470, 0, 2560, 1440],
      displays: [
        {
          display_id: 2,
          rect: [1470, 0, 2560, 1440],
          scale: 1,
          is_active: true,
          is_primary: false,
        },
      ],
      cursor: { x: 1600, y: 100 },
      capture_monotonic_ms: 5_000,
    });

    const frame = {
      seq: 10,
      ts: 5_000,
      jpeg: new Uint8Array([0xff, 0xd8, 0xff, 0xd9]),
      width: 1152,
      height: 648,
      companionSeq: 10,
      frameGen: 1,
      captureMonotonicMs: 5_000,
    };

    // Normalized (500, 500) -> center of 2560x1440 monitor at x=1470 => (2750, 720), frame landing (576, 324).
    const clickCmd = parseLiveCommand("click 500 500")!;
    const clickRes = await exec.execute(
      clickCmd,
      frame,
      new AbortController().signal,
    );
    expect(clickRes.ok).toBe(true);
    expect(clickRes.landing).toEqual([576, 324]);
    const cmdPayload = sent.find((m) => m.type === "computer.commands")
      ?.data as { cmds: Array<{ target?: { x: number; y: number } }> };
    expect(cmdPayload.cmds[0]?.target?.x).toBeCloseTo(2750, 0);
    expect(cmdPayload.cmds[0]?.target?.y).toBeCloseTo(720, 0);

    // Normalized ellipse (655, 900, 50, 50) -> center at x=1470+0.655*2560=3146.8, y=0.9*1440=1296.
    const ellipseCmd = parseLiveCommand(
      "ellipse 655 900 50 50 0 color=coral width=4",
    )!;
    const ellipseRes = await exec.execute(
      ellipseCmd,
      frame,
      new AbortController().signal,
    );
    expect(ellipseRes.ok).toBe(true);
    const inkPayload = sent.find((m) => m.type === "ink.draw")?.data as {
      rect: [number, number, number, number];
    };
    expect(inkPayload.rect[0] + inkPayload.rect[2] / 2).toBeCloseTo(3146.8, 0);
    expect(inkPayload.rect[1] + inkPayload.rect[3] / 2).toBeCloseTo(1296, 0);

    exec.dispose();
  });

  it("falls back to raw coordinate click on AX stale_target:outside_window, skips AX snap on right_click and stale frame_seq", async () => {
    const { CompanionExecutor } = await import("./companion-executor.js");
    const { parseLiveCommand } = await import("./grammar.js");
    const dispatched: Array<{
      cmds: Array<{
        verb: string;
        args: unknown[];
        element?: { table_id: string; index: number };
        target?: { x: number; y: number; display?: number };
      }>;
    }> = [];

    const exec = new CompanionExecutor({
      transport: {
        isClientConnected: true,
        sendJson(type, data) {
          if (type === "computer.commands") {
            const payload = data as {
              cmd_id: string;
              cmds: Array<{
                verb: string;
                args: unknown[];
                element?: { table_id: string; index: number };
                target?: { x: number; y: number; display?: number };
              }>;
            };
            dispatched.push({ cmds: payload.cmds });
            const hasAxElement = payload.cmds.some(
              (c) => c.element !== undefined,
            );
            queueMicrotask(() => {
              if (hasAxElement) {
                exec.onCommandResult({
                  cmd_id: payload.cmd_id,
                  ok: false,
                  status: "skipped",
                  code: "stale_context",
                  error: "stale_target:outside_window",
                });
              } else {
                exec.onCommandResult({
                  cmd_id: payload.cmd_id,
                  ok: true,
                  status: "succeeded",
                  code: "ok",
                });
              }
            });
          }
          return true;
        },
      },
      getMode: () => "drive",
      getCoordinateSpace: () => "pixels",
      shouldSendSessionLease: () => false,
    });

    exec.onFrameMeta({
      seq: 20,
      frame_gen: 1,
      display_id: 1,
      width: 1000,
      height: 800,
      scale: 1,
      active_display_rect: [0, 0, 1000, 800],
      displays: [
        {
          display_id: 1,
          rect: [0, 0, 1000, 800],
          scale: 1,
          is_active: true,
          is_primary: true,
        },
      ],
      cursor: { x: 460, y: 450 },
      capture_monotonic_ms: 8_000,
      frontmost_bundle_id: "com.apple.iCal",
      capture_bundle_id: "com.apple.iCal",
      capture_pid: 515,
    });
    exec.onAxElements({
      table_id: "cal-ax-20",
      frame_seq: 20,
      target_bundle_id: "com.apple.iCal",
      target_pid: 515,
      truncated: false,
      elements: [
        {
          n: 4,
          role: "AXButton",
          name: "Background Day Cell",
          bounds: [440, 430, 84, 36], // center (482, 448)
          actions: ["AXPress"],
        },
      ],
    });

    const frame = {
      seq: 20,
      ts: 8_000,
      jpeg: new Uint8Array([0xff, 0xd8, 0xff, 0xd9]),
      width: 1000,
      height: 800,
      companionSeq: 20,
      frameGen: 1,
      captureMonotonicMs: 8_000,
    };

    // 1. Left click hits AX #4, companion rejects with stale_target:outside_window (e.g. popup menu on top),
    //    executor automatically retries as direct coordinate click at (460, 450) and succeeds!
    const clickRes = await exec.execute(
      parseLiveCommand("click 460 450")!,
      frame,
      new AbortController().signal,
    );
    expect(clickRes.ok).toBe(true);
    expect(dispatched).toHaveLength(2);
    expect(dispatched[0]?.cmds[0]?.element).toEqual({
      table_id: "cal-ax-20",
      index: 4,
    });
    expect(dispatched[1]?.cmds[0]?.element).toBeUndefined();
    expect(dispatched[1]?.cmds[0]?.target).toMatchObject({ x: 460, y: 450 });

    // 2. right_click never AX-snaps (lands directly on exact coordinate 460, 450 in 1 attempt).
    dispatched.length = 0;
    const rightClickRes = await exec.execute(
      parseLiveCommand("right_click 460 450")!,
      frame,
      new AbortController().signal,
    );
    expect(rightClickRes.ok).toBe(true);
    expect(dispatched).toHaveLength(1);
    expect(dispatched[0]?.cmds[0]?.element).toBeUndefined();
    expect(dispatched[0]?.cmds[0]?.target).toMatchObject({ x: 460, y: 450 });

    // 3. Stale AX table (frame_seq 20 vs meta.seq 21) never hijacks left click.
    dispatched.length = 0;
    exec.onFrameMeta({
      seq: 21,
      frame_gen: 1,
      display_id: 1,
      width: 1000,
      height: 800,
      scale: 1,
      active_display_rect: [0, 0, 1000, 800],
      displays: [
        {
          display_id: 1,
          rect: [0, 0, 1000, 800],
          scale: 1,
          is_active: true,
          is_primary: true,
        },
      ],
      cursor: { x: 460, y: 450 },
      capture_monotonic_ms: 8_200,
      frontmost_bundle_id: "com.apple.iCal",
      capture_bundle_id: "com.apple.iCal",
      capture_pid: 515,
    });
    const staleAxRes = await exec.execute(
      parseLiveCommand("click 460 450")!,
      { ...frame, seq: 21, companionSeq: 21 },
      new AbortController().signal,
    );
    expect(staleAxRes.ok).toBe(true);
    expect(dispatched).toHaveLength(1);
    expect(dispatched[0]?.cmds[0]?.element).toBeUndefined();
    expect(dispatched[0]?.cmds[0]?.target).toMatchObject({ x: 460, y: 450 });

    exec.dispose();
  });

  it("projects norm1000 clicks inside a multi-display secondary thumbnail onto the secondary monitor", async () => {
    const { CompanionExecutor } = await import("./companion-executor.js");
    const { parseLiveCommand } = await import("./grammar.js");
    const sent: Array<{ type: string; data: unknown }> = [];
    const exec = new CompanionExecutor({
      transport: {
        isClientConnected: true,
        sendJson(type, data) {
          sent.push({ type, data });
          if (type === "computer.commands") {
            const cmdId = (data as { cmd_id: string }).cmd_id;
            queueMicrotask(() => {
              exec.onCommandResult({
                cmd_id: cmdId,
                ok: true,
                status: "succeeded",
                code: "ok",
              });
            });
          }
          return true;
        },
      },
      getMode: () => "drive",
      getCoordinateSpace: () => "norm1000",
      shouldSendSessionLease: () => false,
    });

    // Composite 1000x800 mosaic:
    // - Display 1 (primary 1470x956) occupies [0, 0, 1000, 600]
    // - Display 2 (external 2560x1440 at x=1470) thumbnail occupies [0, 600, 400, 200]
    exec.onFrameMeta({
      seq: 30,
      frame_gen: 1,
      display_id: 1,
      width: 1000,
      height: 800,
      scale: 1,
      active_display_rect: [0, 0, 1470, 956],
      displays: [
        {
          display_id: 1,
          rect: [0, 0, 1470, 956],
          scale: 2,
          is_active: true,
          is_primary: true,
        },
        {
          display_id: 2,
          rect: [1470, 0, 2560, 1440],
          scale: 1,
          is_active: false,
          is_primary: false,
        },
      ],
      cursor: { x: 500, y: 400 },
      capture_monotonic_ms: 9_000,
    });

    const frame = {
      seq: 30,
      ts: 9_000,
      jpeg: new Uint8Array([0xff, 0xd8, 0xff, 0xd9]),
      width: 1000,
      height: 800,
      companionSeq: 30,
      frameGen: 1,
      captureMonotonicMs: 9_000,
    };

    // switch_display 2 peeks Display #2 via computer.inspect.request WITHOUT sending an OS click!
    const execPromise = exec.execute(
      parseLiveCommand("switch_display 2")!,
      frame,
      new AbortController().signal,
    );
    await new Promise((r) => setTimeout(r, 10));
    exec.onFrameMeta({
      seq: 31,
      frame_gen: 2,
      display_id: 2,
      width: 1000,
      height: 800,
      scale: 1,
      active_display_rect: [1470, 0, 2560, 1440],
      displays: [
        {
          display_id: 1,
          rect: [0, 0, 1470, 956],
          scale: 2,
          is_active: false,
          is_primary: true,
        },
        {
          display_id: 2,
          rect: [1470, 0, 2560, 1440],
          scale: 1,
          is_active: true,
          is_primary: false,
        },
      ],
      cursor: { x: 500, y: 400 },
      capture_monotonic_ms: 9_150,
    });
    const res = await execPromise;
    expect(res.ok).toBe(true);
    expect(sent.find((m) => m.type === "computer.commands")).toBeUndefined();
    const inspectPayload = sent.find(
      (m) => m.type === "computer.inspect.request",
    )?.data as { peek_display_id?: number; tier?: string };
    expect(inspectPayload).toMatchObject({
      tier: "standard",
      peek_display_id: 2,
    });

    exec.dispose();
  });

  it("surfaces other-display windows in resolutionNote and switches displays cleanly via switch_display", async () => {
    const { resolutionNote } = await import("./prompts.js");
    const { parseLiveCommand, isLiveSpeculativeSafe } =
      await import("./grammar.js");
    const { CompanionExecutor } = await import("./companion-executor.js");

    const note = resolutionNote(
      {
        seq: 42,
        width: 1084,
        height: 704,
        activeDisplayId: 1,
        displays: [
          {
            display_id: 1,
            rect: [0, 0, 1470, 956],
            scale: 2,
            is_active: true,
          },
          {
            display_id: 2,
            rect: [1470, 0, 1920, 1080],
            scale: 1,
            is_active: false,
          },
        ],
        otherDisplayWindows: [
          {
            display_id: 2,
            app: "Google Chrome",
            title: "Jensen Huang - Google Search",
          },
        ],
      },
      "norm1000",
    );
    expect(note).toContain("Display #2 shows Google Chrome");
    expect(note).toContain("Jensen Huang - Google Search");
    expect(note).toContain("switch_display");

    const switchCmd = parseLiveCommand("switch_display 2")!;
    expect(switchCmd.verb).toBe("switch_display");
    expect(switchCmd.args.display).toBe(2);
    expect(isLiveSpeculativeSafe(switchCmd)).toBe(true);

    const inspectSent: Array<Record<string, unknown>> = [];
    const exec = new CompanionExecutor({
      transport: {
        isClientConnected: true,
        sendJson(type, data) {
          if (type === "computer.inspect.request") {
            inspectSent.push(data as Record<string, unknown>);
            queueMicrotask(() => {
              exec.onFrameMeta({
                seq: 43,
                frame_gen: 2,
                display_id: 2,
                width: 1152,
                height: 648,
                scale: 1,
                active_display_rect: [1470, 0, 1920, 1080],
                displays: [
                  {
                    display_id: 1,
                    rect: [0, 0, 1470, 956],
                    scale: 2,
                    is_active: false,
                  },
                  {
                    display_id: 2,
                    rect: [1470, 0, 1920, 1080],
                    scale: 1,
                    is_active: true,
                  },
                ],
                cursor: { x: 500, y: 400 },
                capture_monotonic_ms: 9_500,
              });
            });
          }
          return true;
        },
      },
      getMode: () => "drive",
      shouldSendSessionLease: () => false,
    });

    exec.onFrameMeta({
      seq: 42,
      frame_gen: 1,
      display_id: 1,
      width: 1084,
      height: 704,
      scale: 2,
      active_display_rect: [0, 0, 1470, 956],
      displays: [
        { display_id: 1, rect: [0, 0, 1470, 956], scale: 2, is_active: true },
        {
          display_id: 2,
          rect: [1470, 0, 1920, 1080],
          scale: 1,
          is_active: false,
        },
      ],
      other_display_windows: [
        {
          display_id: 2,
          app: "Google Chrome",
          title: "Jensen Huang - Google Search",
        },
      ],
      cursor: { x: 500, y: 400 },
      capture_monotonic_ms: 9_000,
    });

    const res = await exec.execute(
      switchCmd,
      undefined,
      new AbortController().signal,
    );
    expect(res.ok).toBe(true);
    expect(inspectSent).toHaveLength(1);
    expect(inspectSent[0]).toMatchObject({
      tier: "standard",
      peek_display_id: 2,
      source_frame_gen: 1,
    });
    exec.dispose();
  });

  it("scales small wheel-notch scroll deltas to pixels and projects norm1000 overlay circle radius by min display axis", async () => {
    const sent: Array<{ type: string; data: unknown }> = [];
    const exec = new CompanionExecutor({
      transport: {
        isClientConnected: true,
        sendJson(type, data) {
          sent.push({ type, data });
          if (type === "computer.commands") {
            const payload = data as { cmd_id?: string };
            if (payload.cmd_id) {
              queueMicrotask(() => {
                exec.onCommandResult({
                  cmd_id: payload.cmd_id!,
                  ok: true,
                  status: "succeeded",
                  code: "ok",
                });
              });
            }
          }
          return true;
        },
      },
      getMode: () => "drive",
      getCoordinateSpace: () => "norm1000",
      shouldSendSessionLease: () => false,
    });

    exec.onFrameMeta({
      seq: 20,
      frame_gen: 1,
      display_id: 2,
      width: 1152,
      height: 648,
      scale: 1,
      active_display_rect: [1470, 0, 1920, 1080],
      displays: [
        { display_id: 1, rect: [0, 0, 1470, 956], scale: 2, is_active: false },
        {
          display_id: 2,
          rect: [1470, 0, 1920, 1080],
          scale: 1,
          is_active: true,
        },
      ],
      cursor: { x: 2430, y: 540 },
      capture_monotonic_ms: 10_000,
    });

    const frame = {
      seq: 20,
      width: 1152,
      height: 648,
      sourceWidth: 1152,
      sourceHeight: 648,
      jpeg: new Uint8Array([0xff, 0xd8, 0xff, 0xd9]),
      ts: 10_000,
      activeDisplayId: 2,
      activeDisplayRect: [1470, 0, 1920, 1080] as const,
    };

    // 1. Small wheel-notch scroll `0 3` should scale to `180` px on macOS,
    //    while explicit pixel scroll `0 360` stays `360` px.
    const notchScroll = {
      kind: "gui",
      verb: "scroll",
      args: { x: 500, y: 500, dx: 0, dy: 3 },
      raw: "scroll 500 500 0 3",
    };
    const pxScroll = {
      kind: "gui",
      verb: "scroll",
      args: { x: 500, y: 500, dx: 0, dy: 360 },
      raw: "scroll 500 500 0 360",
    };
    await exec.execute(
      notchScroll as never,
      frame as never,
      new AbortController().signal,
    );
    await exec.execute(
      pxScroll as never,
      frame as never,
      new AbortController().signal,
    );

    const execPayloads = sent
      .filter((m) => m.type === "computer.commands")
      .map(
        (m) => (m.data as { cmds: Array<{ args: unknown[] }> }).cmds[0]!.args,
      );
    expect(execPayloads[0]).toEqual([2430, 540, 0, 180]);
    expect(execPayloads[1]).toEqual([2430, 540, 0, 360]);

    // 2. norm1000 overlay `circle` should scale radius by min(1920, 1080) = 1080
    //    (r=100 -> gr=108, diameter 216, not 384) and never shrink near x=1000 edge.
    const circleNearEdge = {
      kind: "overlay",
      verb: "circle",
      args: { cx: 960, cy: 500, r: 100, color: "coral", width: 5, ttl: 5000 },
      raw: "circle 960 500 100 color=coral width=5 ttl=5000",
    };
    await exec.execute(
      circleNearEdge as never,
      frame as never,
      new AbortController().signal,
    );

    const ink = sent.find((m) => m.type === "ink.draw")?.data as {
      shape: string;
      rect: number[];
    };
    expect(ink?.shape).toBe("circle");
    expect(ink?.rect[2]).toBe(216);
    expect(ink?.rect[3]).toBe(216);
    exec.dispose();
  });

  it("includes otherDisplayWindows in norm1000 resolutionNote and maps right-edge clicks 1:1 onto the active display without mosaic drift", async () => {
    const { resolutionNote } = await import("./prompts.js");
    const { parseLiveCommand } = await import("./grammar.js");
    const { CompanionExecutor } = await import("./companion-executor.js");

    const note = resolutionNote(
      {
        seq: 50,
        width: 1216,
        height: 768,
        activeDisplayId: 1,
        displays: [
          { display_id: 1, rect: [0, 0, 1470, 956], scale: 2, is_active: true },
          {
            display_id: 2,
            rect: [1470, 0, 1920, 1080],
            scale: 1,
            is_active: false,
          },
        ],
        otherDisplayWindows: [
          {
            display_id: 2,
            app: "Google Chrome",
            title: "Jensen Huang - Google Search",
          },
        ],
      },
      "norm1000",
    );
    expect(note).toContain(
      'Display #2 shows Google Chrome ("Jensen Huang - Google Search")',
    );
    expect(note).toContain("switch_display");
    expect(note).not.toContain("1216");

    const sent: Array<{ type: string; data: unknown }> = [];
    const execRef: { current?: InstanceType<typeof CompanionExecutor> } = {};
    const exec = new CompanionExecutor({
      transport: {
        isClientConnected: true,
        sendJson(type, data) {
          sent.push({ type, data });
          if (type === "computer.commands") {
            const payload = data as { cmd_id: string };
            queueMicrotask(() => {
              execRef.current?.onCommandResult({
                cmd_id: payload.cmd_id,
                ok: true,
                status: "succeeded",
                code: "ok",
              });
            });
          }
          return true;
        },
      },
      getMode: () => "drive",
      getCoordinateSpace: () => "norm1000",
      shouldSendSessionLease: () => false,
    });
    execRef.current = exec;
    exec.onFrameMeta({
      seq: 50,
      frame_gen: 1,
      display_id: 1,
      width: 1216,
      height: 768,
      scale: 2,
      active_display_rect: [0, 0, 1470, 956],
      displays: [
        { display_id: 1, rect: [0, 0, 1470, 956], scale: 2, is_active: true },
        {
          display_id: 2,
          rect: [1470, 0, 1920, 1080],
          scale: 1,
          is_active: false,
        },
      ],
      cursor: { x: 500, y: 400 },
      capture_monotonic_ms: 11_000,
    });

    // Right-side click (x=955, y=240 in norm1000) maps 1:1 onto Display #1 (0.955*1470 = 1403.85) with zero +66px drift
    const clickRes = await exec.execute(
      parseLiveCommand("click 955 240")!,
      undefined,
      new AbortController().signal,
    );
    expect(clickRes.ok).toBe(true);
    const cmdPayload = sent.find((m) => m.type === "computer.commands")
      ?.data as {
      cmds: Array<{ target?: { x: number; y: number; display?: number } }>;
    };
    expect(cmdPayload.cmds[0]?.target?.display).toBe(1);
    expect(cmdPayload.cmds[0]?.target?.x).toBeCloseTo(1403.85, 1);
    expect(cmdPayload.cmds[0]?.target?.y).toBeCloseTo(229.44, 1);
    exec.dispose();
  });

  it("uses space-separated X Y norm1000 prompt templates, parses both bare and parenthesized (X, Y) command forms, strengthens scroll sign, and omits pixel dims in slowReflectTurn", async () => {
    const { buildLiveSystemPrompt, slowReflectTurn } =
      await import("./prompts.js");
    const { parseLiveLine } = await import("./grammar.js");

    const normPrompt = buildLiveSystemPrompt({
      os: "macos",
      coordinateSpace: "norm1000",
    });
    expect(normPrompt).toContain(
      "move X Y | click X Y [left|right|middle] | double_click X Y | right_click X Y",
    );
    expect(normPrompt).toContain(
      "drag X1 Y1 X2 Y2 | mouse_down X Y | mouse_up X Y",
    );
    expect(normPrompt).toContain("scroll X Y DX DY");
    expect(normPrompt).toContain("DY > 0 positive number scrolls DOWN");
    expect(normPrompt).toContain("DY < 0 negative number scrolls UP");
    expect(normPrompt).toContain("circle CX CY R color=…");
    expect(normPrompt).toContain("ellipse CX CY RX RY [ANGLE] color=…");
    expect(normPrompt).toContain('label X Y "text"');

    // Every parenthesized command form parses cleanly through parseLiveLine.
    const samples: Array<{
      line: string;
      verb: string;
      expected: Record<string, unknown>;
    }> = [
      { line: "move (250, 400)", verb: "move", expected: { x: 250, y: 400 } },
      {
        line: "click (500, 300) right",
        verb: "click",
        expected: { x: 500, y: 300, button: "right" },
      },
      {
        line: "double_click (120, 880)",
        verb: "double_click",
        expected: { x: 120, y: 880 },
      },
      {
        line: "right_click (700, 600)",
        verb: "right_click",
        expected: { x: 700, y: 600, button: "right" },
      },
      {
        line: "drag (200, 150) (600, 450)",
        verb: "drag",
        expected: { x1: 200, y1: 150, x2: 600, y2: 450 },
      },
      {
        line: "mouse_down (100, 200)",
        verb: "mouse_down",
        expected: { x: 100, y: 200 },
      },
      {
        line: "mouse_up (300, 400)",
        verb: "mouse_up",
        expected: { x: 300, y: 400 },
      },
      {
        line: "scroll (500, 500) 0 5",
        verb: "scroll",
        expected: { x: 500, y: 500, dx: 0, dy: 5 },
      },
      {
        line: "circle (420, 310) 85 color=coral width=5",
        verb: "circle",
        expected: { cx: 420, cy: 310, r: 85, color: "coral", width: 5 },
      },
      {
        line: "ellipse (420, 310) 90 60 0 color=sky width=5",
        verb: "ellipse",
        expected: {
          cx: 420,
          cy: 310,
          rx: 90,
          ry: 60,
          angle: 0,
          color: "sky",
          width: 5,
        },
      },
      {
        line: 'label (420, 200) "Jensen Huang" color=coral',
        verb: "label",
        expected: { x: 420, y: 200, text: "Jensen Huang", color: "coral" },
      },
      {
        line: 'label ( 500 , 300 ) "Jensen Huang" color=coral',
        verb: "label",
        expected: { x: 500, y: 300, text: "Jensen Huang", color: "coral" },
      },
      {
        line: "stroke (100, 200) (300, 400)",
        verb: "stroke",
        expected: { points: [100, 200, 300, 400] },
      },
      {
        line: "pen (100, 200) (300, 400) color=coral",
        verb: "pen",
        expected: { points: [100, 200, 300, 400], color: "coral" },
      },
      {
        line: "marker (100, 200) (300, 400) color=sky",
        verb: "marker",
        expected: { points: [100, 200, 300, 400], color: "sky" },
      },
    ];
    for (const s of samples) {
      const outcome = parseLiveLine(s.line);
      expect(outcome.type).toBe("command");
      if (outcome.type === "command") {
        expect(outcome.command.verb).toBe(s.verb);
        for (const [k, v] of Object.entries(s.expected)) {
          expect(outcome.command.args[k]).toEqual(v);
        }
      }
    }

    const { resolutionNote } = await import("./prompts.js");
    const normResNote = resolutionNote(
      { seq: 12, width: 1152, height: 648 },
      "norm1000",
    );
    expect(normResNote).toContain("0 0 = top-left");
    expect(normResNote).toContain("1000 1000 = bottom-right");
    expect(normResNote).not.toContain("1152");
    expect(normResNote).not.toContain("648");

    // slowReflectTurn in norm1000 mode must never leak WxH px into the ledger.
    const reflectNorm = slowReflectTurn({
      ts: 1_700_000_000_000,
      goal: "click button",
      step: 2,
      maxSteps: 10,
      executed: [],
      postFrame: { seq: 12, width: 1152, height: 648 },
      warnings: [],
      coordinateSpace: "norm1000",
    });
    expect(reflectNorm).not.toContain("1152");
    expect(reflectNorm).not.toContain("648");
    expect(reflectNorm).not.toContain(" px");
    expect(reflectNorm).toContain("coordinates are normalized 0..1000");

    const reflectPx = slowReflectTurn({
      ts: 1_700_000_000_000,
      goal: "click button",
      step: 2,
      maxSteps: 10,
      executed: [],
      postFrame: { seq: 12, width: 1152, height: 648 },
      warnings: [],
      coordinateSpace: "pixels",
    });
    expect(reflectPx).toContain("1152×648 px");
  });

  it("prefers frame activeDisplayId and activeDisplayRect over newer meta during display switches", async () => {
    const { parseLiveCommand } = await import("./grammar.js");
    const sent: Array<{ type: string; data: unknown }> = [];
    const exec = new CompanionExecutor({
      transport: {
        isClientConnected: true,
        sendJson(type, data) {
          sent.push({ type, data });
          if (type === "computer.commands") {
            const payload = data as { cmd_id?: string };
            if (payload.cmd_id) {
              queueMicrotask(() => {
                exec.onCommandResult({
                  cmd_id: payload.cmd_id!,
                  ok: true,
                  status: "succeeded",
                  code: "ok",
                });
              });
            }
          }
          return true;
        },
      },
      getMode: () => "drive",
      getCoordinateSpace: () => "norm1000",
      shouldSendSessionLease: () => false,
    });

    // Latest meta has already switched to Display #1 [0, 0, 1470, 956],
    // while the command is still executing against a Display #2 frame [1470, 0, 1920, 1080].
    exec.onFrameMeta({
      seq: 31,
      frame_gen: 2,
      display_id: 1,
      width: 1084,
      height: 704,
      scale: 2,
      active_display_rect: [0, 0, 1470, 956],
      displays: [
        { display_id: 1, rect: [0, 0, 1470, 956], scale: 2, is_active: true },
        {
          display_id: 2,
          rect: [1470, 0, 1920, 1080],
          scale: 1,
          is_active: false,
        },
      ],
      cursor: { x: 500, y: 400 },
      capture_monotonic_ms: 12_000,
    });

    const display2Frame = {
      seq: 30,
      width: 1152,
      height: 648,
      sourceWidth: 1152,
      sourceHeight: 648,
      jpeg: new Uint8Array([0xff, 0xd8, 0xff, 0xd9]),
      ts: 11_900,
      activeDisplayId: 2,
      activeDisplayRect: [1470, 0, 1920, 1080] as const,
      displays: [
        { display_id: 1, rect: [0, 0, 1470, 956], scale: 2, is_active: false },
        {
          display_id: 2,
          rect: [1470, 0, 1920, 1080],
          scale: 1,
          is_active: true,
        },
      ],
    };

    const res = await exec.execute(
      parseLiveCommand("click (500, 500)")!,
      display2Frame as never,
      new AbortController().signal,
    );
    expect(res.ok).toBe(true);
    const clickCmd = sent.find((m) => m.type === "computer.commands")?.data as {
      cmds: Array<{ args: number[] }>;
    };
    // Center of Display #2 [1470, 0, 1920, 1080] is (1470 + 960, 540) = (2430, 540),
    // NOT Display #1's (735, 478).
    expect(clickCmd.cmds[0]!.args).toEqual([2430, 540, "left"]);
    exec.dispose();
  });

  it("normalizes norm1000 promptLanding using execution frame dimensions across display switches", async () => {
    const { LiveLoop } = await import("./loop.js");

    const frame1 = {
      seq: 1,
      width: 1152,
      height: 648,
      jpeg: new Uint8Array([0xff, 0xd8, 0xff, 0xd9]),
      ts: 1_000,
      activeDisplayId: 2,
    };
    const frame2 = {
      seq: 2,
      width: 1084,
      height: 704,
      jpeg: new Uint8Array([0xff, 0xd8, 0xff, 0xd9]),
      ts: 1_500,
      activeDisplayId: 1,
    };

    let current = frame1;
    const capturedUserTexts: string[] = [];
    let callCount = 0;

    const model = {
      async *streamFast(
        messages: readonly { role: string; content: unknown }[],
      ) {
        callCount += 1;
        const lastUser = [...messages].reverse().find((m) => m.role === "user");
        const text =
          typeof lastUser?.content === "string"
            ? lastUser.content
            : Array.isArray(lastUser?.content)
              ? lastUser.content
                  .filter(
                    (p: unknown): p is { type: "text"; text: string } =>
                      typeof p === "object" &&
                      p !== null &&
                      (p as { type?: string }).type === "text",
                  )
                  .map((p) => p.text)
                  .join("\n")
              : "";
        capturedUserTexts.push(text);
        if (callCount === 1) {
          yield "click (500, 500)\n";
        } else {
          yield 'done "clicked"\n';
        }
      },
      async completeSlow() {
        return {
          content:
            '{"task_completed": true, "should_continue": false, "next_action_plan": ""}',
          elapsedMs: 10,
        };
      },
      async prefill() {},
      async detectMaxModelLen() {
        return 65536;
      },
    };

    const frames = {
      latest: () => current,
      capture: async () => current,
      waitFresh: async () => {
        current = frame2;
        return { frame: frame2, fresh: true };
      },
    };

    const executor = {
      beginTask: () => {},
      endTask: async () => {},
      releaseAll: async () => {},
      async execute(cmd: { verb: string; raw: string }) {
        return {
          command: cmd,
          ok: true,
          startedAt: 1_100,
          finishedAt: 1_200,
          // Landing in frame1's 1152x648 pixel space (= norm1000 (500, 500)).
          landing: [576, 324] as const,
        };
      },
    };

    const loop = new LiveLoop({
      model,
      executor: executor as never,
      frames: frames as never,
      os: "macos",
      getCoordinateSpace: () => "norm1000",
      params: {
        postActionSettleMs: 0,
        postActionFreshTimeoutMs: 50,
      },
      sleep: async () => {},
    });

    const res = await loop.submitTask("click center");
    await loop.close();
    expect(res.status).toBe("completed");
    expect(capturedUserTexts.length).toBeGreaterThanOrEqual(2);
    // Must normalize [576, 324] against frame1 (1152x648) -> 500 500,
    // NOT against frame2 (1084x704) -> 531 460.
    expect(capturedUserTexts[1]).toContain(
      "Last pointer target: 500 500 (previous action coordinates, no matching crosshair",
    );
  });

  it("redacts API keys and Bearer tokens from createSafeBashRunner stdout/stderr", async () => {
    const runner = createSafeBashRunner();
    const res = await runner(
      'printf "OPENAI_API_KEY=sk-proj-1234567890abcdefghijklmnop\\nAuthorization: Bearer topsecret_token_abcdef123456\\n"',
      { timeoutMs: 5_000, signal: new AbortController().signal },
    );
    expect(res.ok).toBe(true);
    expect(res.stdout).toContain("OPENAI_API_KEY=[REDACTED]");
    expect(res.stdout).toContain("Bearer [REDACTED]");
    expect(res.stdout).not.toContain("sk-proj-1234567890abcdefghijklmnop");
    expect(res.stdout).not.toContain("topsecret_token_abcdef123456");
  });

  it("Track 2: wires SafetyGate <-> CompanionExecutor <-> NativeGuardian Tab confirm.request/response, stale-frame revocation, Calculator Clear exemption, and host-ipc bridge", async () => {
    const pair = createInMemoryCompanionTransportPair({
      endpoint: "in-memory://track2-safety-guardian",
    });

    let scriptedLine = 'open_url "javascript:alert(1)"\n';
    const host = new LiveSkydiveHost({
      transport: pair.hostTransport,
      storagePath: ":memory:",
      enableHostDirectOpen: false,
      settings: { mode: "drive" },
      liveModel: {
        async *streamFast() {
          const line = scriptedLine;
          scriptedLine = 'done "finished"\n';
          yield line;
        },
        async completeSlow() {
          return {
            content:
              '{"task_completed":true,"should_continue":false,"next_action_plan":""}',
            elapsedMs: 2,
          };
        },
        async prefill() {},
        async detectMaxModelLen() {
          return 65536;
        },
      },
    });
    await host.start();

    const ipc = await startHostIpcServer(host, {
      initialProvision: {
        schemaVersion: 1,
        storageDir: "/tmp/track2-ipc-test",
        speech: { enabled: false },
        preferences: { mode: "drive", launcherShortcut: "Option+S" },
      },
    });

    const ipcEvents: Array<{ event?: string; data?: unknown }> = [];
    const ipcClient = net.createConnection(ipc.socketPath);
    let ipcBuf = "";
    ipcClient.setEncoding("utf8");
    ipcClient.on("data", (chunk: string) => {
      ipcBuf += chunk;
      let nl = ipcBuf.indexOf("\n");
      while (nl !== -1) {
        const line = ipcBuf.slice(0, nl);
        ipcBuf = ipcBuf.slice(nl + 1);
        if (line.trim()) {
          ipcEvents.push(
            JSON.parse(line) as { event?: string; data?: unknown },
          );
        }
        nl = ipcBuf.indexOf("\n");
      }
    });
    await new Promise<void>((resolve) => {
      ipcClient.once("connect", () => {
        ipcClient.write(`${ipc.authToken}\n`);
        resolve();
      });
    });

    const companion = pair.createCompanionClient();
    const confirmRequests: ConfirmRequestData[] = [];
    const dispatchedBatches: ComputerCommandsData[] = [];
    let confirmBehavior:
      | "approve_tab"
      | "decline"
      | "swap_frame_gen"
      | "hold_for_ipc" = "approve_tab";

    companion.on("message", (msg: HostToCompanionMessage) => {
      if (msg.type === "confirm.request") {
        confirmRequests.push(msg.data);
        if (confirmBehavior === "approve_tab") {
          queueMicrotask(() => {
            companion.sendEnvelope("confirm.response", {
              confirm_id: msg.data.confirm_id,
              cmd_id: msg.data.cmd_id,
              check_id: msg.data.check_id,
              approved: true,
              source: "tab",
              session_id: msg.data.session_id,
              turn_id: msg.data.turn_id,
              action_id: msg.data.action_id,
            });
          });
        } else if (confirmBehavior === "decline") {
          queueMicrotask(() => {
            companion.sendEnvelope("confirm.response", {
              confirm_id: msg.data.confirm_id,
              cmd_id: msg.data.cmd_id,
              check_id: msg.data.check_id,
              approved: false,
              source: "cancel",
              session_id: msg.data.session_id,
              turn_id: msg.data.turn_id,
              action_id: msg.data.action_id,
            });
          });
        } else if (confirmBehavior === "swap_frame_gen") {
          queueMicrotask(() => {
            companion.sendEnvelope("media.frame.meta", {
              seq: 99,
              frame_gen: msg.data.frame_gen + 1,
              display_id: 1,
              width: 1000,
              height: 800,
              scale: 1,
              active_display_rect: [0, 0, 1000, 800],
              displays: [
                {
                  display_id: 1,
                  rect: [0, 0, 1000, 800],
                  scale: 1,
                  is_active: true,
                },
              ],
              frontmost_bundle_id: "com.apple.Safari",
              frontmost_app: "Safari",
              capture_pid: 777,
              cursor: { x: 100, y: 100 },
              capture_monotonic_ms: 5000,
            });
          });
        }
      } else if (msg.type === "computer.commands") {
        dispatchedBatches.push(msg.data);
        queueMicrotask(() => {
          companion.sendEnvelope("computer.command.results", {
            cmd_id: msg.data.cmd_id,
            ok: true,
            status: "succeeded",
            code: "ok",
            lease_epoch: msg.data.lease_epoch,
          });
        });
      }
    });

    companion.connect();
    companion.sendEnvelope("auth", {
      token: host.authToken,
      protocol_version: 1,
      protocol_minor: 1,
      app_version: "1.0.0-test",
      pid: 5151,
      capabilities: [
        "protocol.v1.1",
        "lease.actuator_epoch",
        "safety_guardian_v1",
      ],
    });
    companion.sendEnvelope("permissions.status", {
      screen_recording: "granted",
      accessibility: "granted",
      microphone: "granted",
      relaunch_required: false,
    });

    const pushDesktopContext = (
      seq: number,
      frameGen: number,
      bundleId: string,
      appName: string,
      buttonName: string,
    ): void => {
      companion.sendEnvelope("media.frame.meta", {
        seq,
        frame_gen: frameGen,
        display_id: 1,
        width: 1000,
        height: 800,
        scale: 1,
        active_display_rect: [0, 0, 1000, 800],
        displays: [
          {
            display_id: 1,
            rect: [0, 0, 1000, 800],
            scale: 1,
            is_active: true,
          },
        ],
        frontmost_bundle_id: bundleId,
        frontmost_app: appName,
        capture_pid: 4321,
        cursor: { x: 100, y: 100 },
        capture_monotonic_ms: 1000 + seq * 100,
      });
      companion.sendBinary(
        BINARY_KIND_JPEG,
        Date.now(),
        seq,
        new Uint8Array([0xff, 0xd8, seq, 0xff, 0xd9]),
      );
      companion.sendEnvelope("ax.elements", {
        table_id: `tbl-${String(seq)}`,
        frame_seq: seq,
        target_bundle_id: bundleId,
        target_pid: 4321,
        truncated: false,
        elements: [
          {
            n: 1,
            role: "AXButton",
            name: buttonName,
            bounds: [450, 380, 100, 40],
            actions: ["AXPress"],
            enabled: true,
          },
        ],
      });
    };

    pushDesktopContext(1, 10, "com.example.chat", "ChatApp", "发送");

    // 1. Hard-block disallowed open_url scheme with 0 wire commands.
    scriptedLine = 'open_url "javascript:alert(1)"\n';
    const blockedRes = await host.runTurn("open bad url");
    expect(dispatchedBatches).toHaveLength(0);
    expect(blockedRes.records[0]?.verdict.outcome).toBe("block");

    // 2. High-risk AXButton ("发送") triggers confirm.request -> Tab approval -> computer.commands with exact 9-field NativeGuardian binding.
    confirmBehavior = "approve_tab";
    scriptedLine = "click 500 400\n";
    const approvedRes = await host.runTurn("click send");
    expect(approvedRes.ok).toBe(true);
    expect(confirmRequests).toHaveLength(1);
    const req = confirmRequests[0]!;
    expect(req.countdown_s).toBe(15);
    expect(req.mode).toBe("drive");
    expect(req.input_capture_pid).toBe(4321);
    expect(req.target_bundle_id).toBeUndefined();
    expect(req.session_id).toBeTruthy();
    expect(req.turn_id).toBeTruthy();
    expect(req.action_id).toBeTruthy();
    expect((req.expires_at_ms ?? 0) > 0).toBe(true);
    expect(dispatchedBatches).toHaveLength(1);
    const batch = dispatchedBatches[0]!;
    expect(batch.cmd_id).toBe(req.cmd_id);
    expect(batch.check_id).toBe(req.check_id);
    expect(batch.input_capture_pid).toBe(req.input_capture_pid);
    expect(batch.target_bundle_id).toBe(req.target_bundle_id);
    expect(batch.frame_seq).toBe(req.frame_seq);
    expect(batch.frame_gen).toBe(req.frame_gen);
    expect(batch.cmds).toEqual([req.command]);

    // 3. Window switch (frame_gen bump) mid-confirmation immediately revokes pending confirmation and dispatches 0 commands.
    confirmBehavior = "swap_frame_gen";
    scriptedLine = "click 500 400\n";
    const staleRes = await host.runTurn("click send while window switches");
    expect(dispatchedBatches).toHaveLength(1);
    expect(
      staleRes.records.some(
        (r) =>
          !r.executed &&
          String(r.verdict.reason).includes("confirm_stale_context"),
      ),
    ).toBe(true);

    // 4. Calculator Clear/Delete ("全部清除") button is exempted in parity with Guardian.swift (0 confirm.request).
    const prevConfirmCount = confirmRequests.length;
    pushDesktopContext(
      100,
      20,
      "com.apple.calculator",
      "Calculator",
      "全部清除",
    );
    scriptedLine = "click 500 400\n";
    const calcRes = await host.runTurn("tap the calculator AC button");
    expect(calcRes.ok).toBe(true);
    expect(confirmRequests).toHaveLength(prevConfirmCount);
    expect(dispatchedBatches).toHaveLength(2);

    // 5. host-ipc.sock receives event.confirm_requested, rejects forged IPC approval when native safety_guardian_v1 owns Tab, and honors IPC cancel.
    pushDesktopContext(
      101,
      21,
      "com.example.chat",
      "ChatApp",
      "Delete Account",
    );
    confirmBehavior = "hold_for_ipc";
    scriptedLine = "click 500 400\n";
    const pendingTurnPromise = host.runTurn("click delete account");
    await vi.waitFor(() => {
      expect(confirmRequests.length).toBe(prevConfirmCount + 1);
      expect(ipcEvents.some((e) => e.event === "event.confirm_requested")).toBe(
        true,
      );
    });
    const heldConfirm = confirmRequests[confirmRequests.length - 1]!;
    // Forged host IPC approval cannot bypass native hardware Tab permit.
    expect(host.respondToConfirmation(heldConfirm.confirm_id, true)).toBe(
      false,
    );
    // Host IPC cancel immediately aborts the pending confirmation.
    ipcClient.write(
      `${JSON.stringify({
        id: "c-cancel",
        method: "confirm.respond",
        params: { confirmId: heldConfirm.confirm_id, approved: false },
      })}\n`,
    );
    await pendingTurnPromise;
    expect(dispatchedBatches).toHaveLength(2);

    ipcClient.destroy();
    await ipc.close();
    await host.stop();
  });

  it("Track 3: interpolates cusp-free centripetal Catmull-Rom waypoints and emits a single continuous drag command for stroke, circle, and ellipse", async () => {
    // 1. Uneven control intervals (1px followed by 120px) stay cusp-free under alpha=0.5 centripetal parameterization.
    const smooth = interpolateCentripetalCatmullRom(
      [
        [100, 200],
        [101, 200],
        [220, 280],
        [340, 200],
      ],
      { stepPx: 10, alpha: 0.5 },
    );
    expect(smooth.length).toBeGreaterThan(15);
    expect(smooth[0]).toEqual([100, 200]);
    expect(smooth[smooth.length - 1]).toEqual([340, 200]);
    for (const [x, y] of smooth) {
      expect(Number.isFinite(x)).toBe(true);
      expect(Number.isFinite(y)).toBe(true);
      // Must not overshoot wildly left of x=99 on the tight 1px knot interval.
      expect(x).toBeGreaterThanOrEqual(99);
    }

    // 2. CompanionExecutor emits ONE single continuous `drag` with `waypoints` (not N-1 separate drags) and releases cleanly (`hasHeldInput === false`).
    const pair = createInMemoryCompanionTransportPair({
      endpoint: "in-memory://track3-waypoints-drag",
    });
    await pair.hostTransport.start();
    const dispatched: ComputerCommandsData[] = [];
    const exec = new CompanionExecutor({
      transport: pair.hostTransport,
      getMode: () => "drive",
      getCoordinateSpace: () => "norm1000",
      shouldSendSessionLease: () => false,
    });
    pair.hostTransport.on("message", (msg) => {
      if (msg.type === "computer.command.results") {
        exec.onCommandResult(msg.data);
      }
    });
    const companion = pair.createCompanionClient();
    companion.on("message", (msg: HostToCompanionMessage) => {
      if (msg.type === "computer.commands") {
        dispatched.push(msg.data);
        queueMicrotask(() => {
          companion.sendEnvelope("computer.command.results", {
            cmd_id: msg.data.cmd_id,
            ok: true,
            status: "succeeded",
            code: "ok",
            lease_epoch: msg.data.lease_epoch,
          });
        });
      }
    });
    companion.connect();
    companion.sendEnvelope("auth", {
      token: pair.hostTransport.authToken,
      protocol_version: 1,
      app_version: "1.0.0-test",
      pid: 6060,
    });
    exec.onFrameMeta({
      seq: 1,
      frame_gen: 1,
      display_id: 1,
      width: 1280,
      height: 800,
      scale: 1,
      active_display_rect: [0, 0, 1280, 800],
      displays: [
        { display_id: 1, rect: [0, 0, 1280, 800], scale: 1, is_active: true },
      ],
      frontmost_bundle_id: "com.apple.freeform",
      frontmost_app: "Freeform",
      cursor: { x: 100, y: 100 },
      capture_monotonic_ms: 1000,
    });

    exec.beginTask();
    const strokeRes = await exec.execute(
      parseLiveCommand("stroke (100, 300) (300, 200) (500, 400) (700, 300)")!,
      undefined,
      new AbortController().signal,
    );
    expect(strokeRes.ok).toBe(true);
    expect(dispatched).toHaveLength(1);
    expect(dispatched[0]!.cmds).toHaveLength(1);
    const strokeItem = dispatched[0]!.cmds[0]!;
    expect(strokeItem.verb).toBe("drag");
    expect(strokeItem.waypoints?.length ?? 0).toBeGreaterThan(20);
    expect(exec.hasHeldInput).toBe(false);

    const circleRes = await exec.execute(
      parseLiveCommand("circle (500, 500) 120")!,
      undefined,
      new AbortController().signal,
    );
    expect(circleRes.ok).toBe(true);
    expect(dispatched).toHaveLength(2);
    expect(dispatched[1]!.cmds).toHaveLength(1);
    const circleItem = dispatched[1]!.cmds[0]!;
    expect(circleItem.verb).toBe("drag");
    // 40 closed segments -> 41 waypoints with closing point == starting point.
    expect(circleItem.waypoints).toHaveLength(41);
    expect(circleItem.waypoints![0]!.x).toBeCloseTo(
      circleItem.waypoints![40]!.x,
      1,
    );
    expect(circleItem.waypoints![0]!.y).toBeCloseTo(
      circleItem.waypoints![40]!.y,
      1,
    );
    expect(exec.hasHeldInput).toBe(false);
    await exec.endTask();
    // Because holdsInput is false, endTask() emits zero extra `release all` batches.
    expect(dispatched).toHaveLength(2);
    exec.dispose();
    await pair.hostTransport.close();
  });

  it("Track 5: enforces [GEAR: REFLEX]/[GEAR: ARBITER] Clean-Room tags, parses goal_met/keep_running/next_plan/user_reply + cleared_items/active_watches/continue_watch, and dispatches user_reply via say", async () => {
    const {
      MODE_FAST,
      MODE_SLOW,
      buildLiveSystemPrompt,
      slowReflectTurn,
      watchCleanupTurn,
    } = await import("./prompts.js");
    const { parseSlowDecisionJson, parseWatchCleanupJson } =
      await import("./slow-gear.js");
    const { LiveLoop } = await import("./loop.js");

    expect(MODE_FAST).toBe("[GEAR: REFLEX]");
    expect(MODE_SLOW).toBe("[GEAR: ARBITER]");

    const sysMacA = buildLiveSystemPrompt({
      os: "macos",
      coordinateSpace: "norm1000",
    });
    const sysMacB = buildLiveSystemPrompt({
      os: "macos",
      coordinateSpace: "norm1000",
    });
    expect(sysMacA).toBe(sysMacB);
    expect(sysMacA).toContain("[GEAR: REFLEX]");
    expect(sysMacA).toContain("[GEAR: ARBITER]");
    expect(sysMacA).toContain('"goal_met"');
    expect(sysMacA).toContain('"keep_running"');
    expect(sysMacA).toContain('"next_plan"');
    expect(sysMacA).toContain('"user_reply"');

    const reflectMsg = slowReflectTurn({
      ts: 1_700_000_000_000,
      goal: "inspect commit count",
      step: 1,
      maxSteps: 10,
      executed: [],
      postFrame: { seq: 1, width: 1280, height: 800 },
      warnings: [],
      coordinateSpace: "norm1000",
    });
    expect(reflectMsg.startsWith("[GEAR: ARBITER]\n")).toBe(true);
    expect(reflectMsg).toContain('"goal_met": bool');

    const watchMsg = watchCleanupTurn({
      ts: 1_700_000_000_000,
      alert: "Build finished",
      watches: ["Notify when build finishes", "Watch deploy"],
    });
    expect(watchMsg.startsWith("[GEAR: ARBITER]\n")).toBe(true);
    expect(watchMsg).toContain('"cleared_items": string[]');

    const decision = parseSlowDecisionJson(
      '{"goal_met": true, "keep_running": false, "next_plan": "", "user_reply": "Found 42 commits on main."}',
    );
    expect(decision).toEqual({
      taskCompleted: true,
      shouldContinue: false,
      nextActionPlan: "",
      userReply: "Found 42 commits on main.",
    });

    const cleanup = parseWatchCleanupJson(
      '{"cleared_items": ["Notify when build finishes"], "active_watches": ["Watch deploy"], "continue_watch": true}',
    );
    expect(cleanup).toEqual({
      resolvedItems: ["Notify when build finishes"],
      remainingActiveWatches: ["Watch deploy"],
      shouldKeepWatching: true,
    });

    // Verify LiveLoop dispatches `user_reply` as a `say "..."` command when Arbiter completes!
    const executedVerbs: Array<{ verb: string; text?: unknown }> = [];
    const seenSystemPrompts = new Set<string>();
    const stubFrame = {
      seq: 1,
      ts: 1_000,
      width: 1280,
      height: 800,
      companionSeq: 1,
      frameGen: 1,
      jpeg: new Uint8Array([0xff, 0xd8, 1, 2, 3, 0xff, 0xd9]),
    };
    const loop = new LiveLoop({
      os: "macos",
      getCoordinateSpace: () => "norm1000",
      frames: {
        latest: () => stubFrame,
        waitFresh: () => Promise.resolve({ frame: stubFrame, fresh: true }),
        capture: () => Promise.resolve(stubFrame),
      },
      executor: {
        beginTask() {},
        endTask: () => Promise.resolve(),
        releaseAll: () => Promise.resolve(),
        execute(cmd) {
          executedVerbs.push({ verb: cmd.verb, text: cmd.args.text });
          return Promise.resolve({
            command: cmd,
            ok: true,
            startedAt: 1_010,
            finishedAt: 1_020,
          });
        },
      },
      model: {
        async *streamFast(messages) {
          if (typeof messages[0]?.content === "string") {
            seenSystemPrompts.add(messages[0].content);
          }
          await Promise.resolve();
          yield 'escalate "check git rev-list count"\n';
        },
        completeSlow(messages) {
          if (typeof messages[0]?.content === "string") {
            seenSystemPrompts.add(messages[0].content);
          }
          return Promise.resolve({
            content:
              '{"goal_met": true, "keep_running": false, "next_plan": "", "user_reply": "Found 42 commits on main."}',
            elapsedMs: 12,
          });
        },
        prefill: () => Promise.resolve(),
        detectMaxModelLen: () => Promise.resolve(131_072),
      },
    });

    const completed = await loop.submitTask("how many commits are on main?");
    expect(completed.status).toBe("completed");
    // System prompt across Reflex and Arbiter calls MUST be 100% byte-identical (1 unique string).
    expect(seenSystemPrompts.size).toBe(1);
    expect(executedVerbs).toEqual([
      { verb: "say", text: "Found 42 commits on main." },
    ]);
    await loop.close();
  });

  it("P0 G1: never marks overlay-only turns completed when any action or stream step was preempted", async () => {
    const { LiveLoop } = await import("./loop.js");
    const stubFrame = {
      seq: 1,
      ts: 1_000,
      width: 1280,
      height: 800,
      companionSeq: 1,
      frameGen: 1,
      jpeg: new Uint8Array([0xff, 0xd8, 1, 2, 3, 0xff, 0xd9]),
    };

    let fastStep = 0;
    let slowCalls = 0;
    let stepPreemptedFlag = false;
    const executedCircles: number[] = [];

    const loop = new LiveLoop({
      os: "macos",
      getCoordinateSpace: () => "norm1000",
      frames: {
        latest: () => stubFrame,
        waitFresh: () => Promise.resolve({ frame: stubFrame, fresh: true }),
        capture: () => Promise.resolve(stubFrame),
      },
      executor: {
        beginTask() {},
        endTask: () => Promise.resolve(),
        releaseAll: () => Promise.resolve(),
        execute(cmd) {
          const cx = Number(cmd.args.cx ?? 0);
          if (fastStep === 1 && cx === 300) {
            return Promise.resolve({
              command: cmd,
              ok: true,
              preempted: true,
              error: "preempted:step_preempted",
              startedAt: 1_010,
              finishedAt: 1_010,
            });
          }
          executedCircles.push(cx);
          return Promise.resolve({
            command: cmd,
            ok: true,
            startedAt: 1_010,
            finishedAt: 1_015,
          });
        },
      },
      model: {
        get lastStepPreempted() {
          return stepPreemptedFlag;
        },
        async *streamFast() {
          fastStep += 1;
          await Promise.resolve();
          if (fastStep === 1) {
            stepPreemptedFlag = false;
            yield "circle 100 100 20 color=coral\n";
            yield "circle 200 100 20 color=coral\n";
            yield "circle 300 100 20 color=coral\n";
            return;
          }
          if (fastStep === 2) {
            // Stream-level preemption (e.g. wait burst cap or finish_reason=length drop)
            stepPreemptedFlag = true;
            yield "circle 300 100 20 color=coral\n";
            return;
          }
          stepPreemptedFlag = false;
          yield "circle 400 100 20 color=coral\n";
          yield "circle 500 100 20 color=coral\n";
          yield 'done "Circled all 5 dates"\n';
        },
        completeSlow() {
          slowCalls += 1;
          if (slowCalls < 3) {
            return Promise.resolve({
              content:
                '{"goal_met": false, "keep_running": true, "next_plan": "Continue circling remaining dates", "user_reply": ""}',
              elapsedMs: 10,
            });
          }
          return Promise.resolve({
            content:
              '{"goal_met": true, "keep_running": false, "next_plan": "", "user_reply": ""}',
            elapsedMs: 10,
          });
        },
        prefill: () => Promise.resolve(),
        detectMaxModelLen: () => Promise.resolve(131_072),
      },
    });

    const completed = await loop.submitTask("Circle 5 dates every 2 seconds");
    expect(completed.status).toBe("completed");
    expect(slowCalls).toBe(2);
    expect(executedCircles).toEqual([100, 200, 300, 400, 500]);
    await loop.close();
  });

  it("P0 overlay burst: allows >2 waits up to 48 in overlay-only turns, drops unterminated finish_reason=length tails, and skips speech_hold during overlay annotation", async () => {
    const jpegJs = await import("jpeg-js");
    const validJpeg = new Uint8Array(
      jpegJs.encode(
        { data: Buffer.alloc(16 * 16 * 4, 210), width: 16, height: 16 },
        70,
      ).data,
    );
    let chatTurn = 0;
    const fetchMock: typeof fetch = vi.fn(
      async (input: string | URL | Request, init?: RequestInit) => {
        const url =
          typeof input === "string"
            ? input
            : input instanceof URL
              ? input.href
              : input.url;
        if (url.endsWith("/models")) {
          return await Promise.resolve(
            Response.json({
              data: [{ id: "qwen4-35b-a3b", max_model_len: 131_072 }],
            }),
          );
        }
        const parsedBody =
          typeof init?.body === "string"
            ? (JSON.parse(init.body) as { max_tokens?: number })
            : {};
        if (parsedBody.max_tokens === 1) {
          return await Promise.resolve(
            new Response("data: [DONE]\n\n", {
              status: 200,
              headers: { "content-type": "text/event-stream" },
            }),
          );
        }
        chatTurn += 1;
        let sseBody: string;
        if (chatTurn === 1) {
          // 5 HUD circles + 4 waits (>2 waits!) + truncated unterminated tail line without color= (would be canvas drag if executed!)
          const content = [
            "circle 150 200 20 color=coral ttl=4000",
            "wait 5",
            "circle 250 200 20 color=coral ttl=4000",
            "wait 5",
            "circle 350 200 20 color=coral ttl=4000",
            "wait 5",
            "circle 450 200 20 color=coral ttl=4000",
            "wait 5",
            "circle 550 200 20 color=coral ttl=4000",
            "circle 580 565 20 3",
          ].join("\n");
          sseBody = [
            `data: ${JSON.stringify({ choices: [{ delta: { content }, finish_reason: "length" }] })}\n\n`,
            "data: [DONE]\n\n",
          ].join("");
        } else if (chatTurn === 2) {
          // Slow reflection sees preemption warning and confirms all 5 requested circles were drawn
          sseBody = [
            `data: ${JSON.stringify({ choices: [{ delta: { content: '{"goal_met":true,"keep_running":false,"next_plan":"","user_reply":""}' }, finish_reason: "stop" }] })}\n\n`,
            "data: [DONE]\n\n",
          ].join("");
        } else {
          sseBody = "data: [DONE]\n\n";
        }
        return await Promise.resolve(
          new Response(sseBody, {
            status: 200,
            headers: { "content-type": "text/event-stream" },
          }),
        );
      },
    );

    const { hostTransport, createCompanionClient } =
      createInMemoryCompanionTransportPair();
    const host = new LiveSkydiveHost({
      transport: hostTransport,
      enableLocalScreenCaptureFallback: false,
      settings: {
        mode: "drive",
        provider: "openai-compatible",
        modelName: "qwen4-35b-a3b",
        baseUrl: "http://127.0.0.1:19999/v1",
      },
      modelConfigResolver: () => ({
        provider: "openai-compatible",
        model: "qwen4-35b-a3b",
        baseUrl: "http://127.0.0.1:19999/v1",
        apiKey: "test",
        fetchFn: fetchMock,
      }),
    });
    host.setProactiveWatchEnabled(false);
    await host.start();
    const companion = createCompanionClient();

    const inkDraws: unknown[] = [];
    const guiCommands: unknown[] = [];
    const holdsSent: Array<{ held: boolean; speech_seq?: number }> = [];
    companion.on("message", (env: HostToCompanionMessage) => {
      if (env.type === "ink.draw") {
        inkDraws.push(env.data);
        if (inkDraws.length === 2) {
          // Mid-overlay speech onset MUST NOT lock computer.hold(true)!
          companion.sendEnvelope("voice.speech_onset", {
            seq: 77,
            monotonic_ms: 5000,
          });
        }
      } else if (env.type === "computer.commands") {
        guiCommands.push(env.data);
      } else if (env.type === "computer.hold") {
        holdsSent.push(env.data);
      }
    });

    companion.connect();
    companion.sendEnvelope("auth", {
      token: host.authToken,
      protocol_version: 1,
      protocol_minor: 1,
      app_version: "1.0.0-test",
      pid: 9401,
      capabilities: [
        "protocol.v1.1",
        "vision",
        "ink",
        "speech_hold_v2",
        "mic_control",
      ],
    });
    companion.sendEnvelope("permissions.status", {
      screen_recording: "granted",
      accessibility: "granted",
      microphone: "granted",
      relaunch_required: false,
    });
    companion.sendEnvelope("mic.state", { state: "listening" });
    companion.sendEnvelope("media.frame.meta", {
      seq: 1,
      frame_gen: 1,
      display_id: 1,
      width: 1280,
      height: 800,
      scale: 2,
      active_display_rect: [0, 0, 1280, 800],
      displays: [
        { display_id: 1, rect: [0, 0, 1280, 800], scale: 2, is_active: true },
      ],
      cursor: { x: 400, y: 300 },
      capture_monotonic_ms: 1000,
    });
    companion.sendBinary(BINARY_KIND_JPEG, 1000, 1, validJpeg);
    await vi.waitFor(() =>
      expect(host.frameRing.latestComplete()?.seq).toBe(1),
    );

    try {
      const res = await host.runTurn("Circle 5 dates every 2 seconds");
      expect(res.ok).toBe(true);
      expect(inkDraws).toHaveLength(5);
      // Truncated tail "circle 580 565 20 3" was dropped, NOT executed as an in-app canvas drag!
      expect(guiCommands).toHaveLength(0);
      // No computer.hold(true) was sent during overlay annotation!
      expect(holdsSent.some((h) => h.held === true)).toBe(false);
      // Slow reflection WAS consulted because finish_reason="length" preempted the truncated tail!
      expect(chatTurn).toBe(2);
    } finally {
      companion.close();
      await host.stop("shutdown");
    }
  });

  it.each(["off", "muted"] as const)(
    "P0 mic-close flush: commits buffered trailing speech via handleAudioEnd(true) when mic.state transitions from listening to %s",
    async (closeState) => {
      const { BINARY_KIND_MIC_PCM16 } = await import("../protocol/types.js");
      const { hostTransport, createCompanionClient } =
        createInMemoryCompanionTransportPair();
      const transcribedCalls: number[] = [];
      const host = new LiveSkydiveHost({
        transport: hostTransport,
        enableLocalScreenCaptureFallback: false,
        settings: {
          mode: "drive",
          provider: "fake",
          voiceMode: "local-live",
          voiceSttEnabled: true,
        },
        useNeuralVad: false,
        neuralVadFactory: false,
        voiceConfigResolver: () => ({
          voiceMode: "local-live",
          handsFree: true,
          useNeuralVad: false,
          neuralVadFactory: false,
          minVoicedMs: 80,
          vadOptions: { startMs: 40, hangoverMs: 600, minDb: -45 },
          sttAdapter: {
            id: "mock-sensevoice",
            transcribe: async (wav) => {
              transcribedCalls.push(wav.byteLength);
              return { text: "打开计算器", durationMs: 400 };
            },
          },
        }),
        modelAdapter: {
          id: "fake",
          provider: "fake",
          model: "fake-v1",
          supportsVision: true,
          async *planStream(input) {
            await Promise.resolve();
            if (input.purpose === "answer_only") {
              yield '{"goal_met":true,"keep_running":false,"next_plan":""}\n';
            } else {
              yield 'say "Opening Calculator"\n';
              yield 'done "Opened"\n';
            }
          },
        },
      });
      host.setProactiveWatchEnabled(false);
      await host.start();
      const companion = createCompanionClient();
      companion.connect();

      const transcripts: string[] = [];
      host.on("voiceTranscript", (t) => transcripts.push(String(t)));

      companion.sendEnvelope("auth", {
        token: host.authToken,
        protocol_version: 1,
        protocol_minor: 1,
        app_version: "1.0.0-test",
        pid: 9402,
        capabilities: [
          "protocol.v1.1",
          "vision",
          "mic_control",
          "audio_pcm16_24k",
        ],
      });
      companion.sendEnvelope("permissions.status", {
        screen_recording: "granted",
        accessibility: "granted",
        microphone: "granted",
        relaunch_required: false,
      });
      companion.sendEnvelope("media.frame.meta", {
        seq: 1,
        frame_gen: 1,
        display_id: 1,
        width: 800,
        height: 600,
        scale: 1,
        active_display_rect: [0, 0, 800, 600],
        displays: [
          { display_id: 1, rect: [0, 0, 800, 600], scale: 1, is_active: true },
        ],
        cursor: { x: 100, y: 100 },
        capture_monotonic_ms: 1000,
      });
      companion.sendBinary(
        BINARY_KIND_JPEG,
        1000,
        1,
        new Uint8Array([0xff, 0xd8, 1, 0xff, 0xd9]),
      );
      companion.sendEnvelope("mic.state", { state: "listening" });
      await vi.waitFor(() =>
        expect(host.frameRing.latestComplete()?.seq).toBe(1),
      );

      try {
        // Send 480ms (12 x 40ms @ 24kHz >= 300ms minVoicedMs) of loud voiced tone without trailing silence
        const samplesPerChunk = 960;
        for (let c = 0; c < 12; c += 1) {
          const buf = new Int16Array(samplesPerChunk);
          for (let i = 0; i < samplesPerChunk; i += 1) {
            buf[i] = Math.round(
              12_000 * Math.sin((2 * Math.PI * 440 * i) / 24_000),
            );
          }
          companion.sendBinary(
            BINARY_KIND_MIC_PCM16,
            1000 + c * 40,
            c + 1,
            new Uint8Array(buf.buffer, buf.byteOffset, buf.byteLength),
          );
        }
        // User immediately clicks mic button -> transitions to "off" or "muted" before VAD hangover expires!
        companion.sendEnvelope("mic.state", { state: closeState });

        await vi.waitFor(() => {
          expect(transcribedCalls.length).toBeGreaterThanOrEqual(1);
          expect(transcripts).toContain("打开计算器");
        });
      } finally {
        companion.close();
        await host.stop("shutdown");
      }
    },
  );

  it("P2 K2: coalesces up to 6 AXButton clicks across AC->C / display digit updates / null titles, waits fail-closed for delayed post-click AX, aborts on modal popup / bounds >2pt / window_id / stale timeout / focus change, and falls back to 1 action without AX or window_id", async () => {
    const jpegJs = await import("jpeg-js");
    const makeJpeg = (fill: number): Uint8Array =>
      new Uint8Array(
        jpegJs.encode(
          { data: Buffer.alloc(16 * 16 * 4, fill), width: 16, height: 16 },
          70,
        ).data,
      );

    const makeKeypadElements = (opts?: {
      readonly acLabel?: string;
      readonly displayVal?: string;
      readonly shiftX?: number;
      readonly windowId?: number | null;
      readonly inDialog?: boolean;
      readonly nullTitles?: boolean;
    }) => {
      const dx = opts?.shiftX ?? 0;
      const widProp =
        opts?.windowId === null ? {} : { window_id: opts?.windowId ?? 4100 };
      return [
        {
          n: 1,
          role: "AXStaticText",
          name: "Display",
          value: opts?.displayVal ?? "0",
          bounds: [100, 100, 300, 40] as const,
          actions: [],
          ...widProp,
        },
        {
          n: 2,
          role: "AXButton",
          name: opts?.nullTitles ? "" : (opts?.acLabel ?? "All Clear"),
          bounds: [100 + dx, 160, 60, 50] as const,
          actions: ["AXPress"],
          ...widProp,
          ...(opts?.inDialog ? { in_dialog: true } : {}),
        },
        {
          n: 3,
          role: "AXButton",
          name: opts?.nullTitles ? "" : "1",
          bounds: [180 + dx, 160, 60, 50] as const,
          actions: ["AXPress"],
          ...widProp,
        },
        {
          n: 4,
          role: "AXButton",
          name: opts?.nullTitles ? "" : "8",
          bounds: [260 + dx, 160, 60, 50] as const,
          actions: ["AXPress"],
          ...widProp,
        },
        {
          n: 5,
          role: "AXButton",
          name: opts?.nullTitles ? "" : "Multiply",
          bounds: [340 + dx, 160, 60, 50] as const,
          actions: ["AXPress"],
          ...widProp,
        },
        {
          n: 6,
          role: "AXButton",
          name: opts?.nullTitles ? "" : "Equals",
          bounds: [420 + dx, 160, 60, 50] as const,
          actions: ["AXPress"],
          ...widProp,
        },
      ];
    };

    let scenario:
      | "coalesce6"
      | "modal_abort"
      | "delayed_modal_abort"
      | "stale_ax_timeout"
      | "missing_window_id"
      | "resize_abort"
      | "focus_abort"
      | "no_ax" = "coalesce6";
    let fastCall = 0;

    const { hostTransport, createCompanionClient } =
      createInMemoryCompanionTransportPair();
    const host = new LiveSkydiveHost({
      transport: hostTransport,
      enableLocalScreenCaptureFallback: false,
      settings: {
        mode: "drive",
        coordinateSpace: "norm1000",
        provider: "openai-compatible",
        modelName: "custom-desktop-vlm",
        baseUrl: "http://127.0.0.1:19999/v1",
      },
      liveModelFactory: () => ({
        lastTtftMs: 12,
        lastUsage: {
          promptTokens: 200,
          completionTokens: 20,
          cachedTokens: 160,
        },
        lastFinishReason: "stop",
        async *streamFast() {
          await Promise.resolve();
          fastCall += 1;
          if (fastCall === 1) {
            if (scenario === "coalesce6") {
              // 7 clicks streamed -> 6 execute across AC->C & display digit updates, 7th capped at 6!
              const pts = [
                "130 185",
                "210 185",
                "290 185",
                "370 185",
                "210 185",
                "290 185",
                "450 185",
              ];
              for (const pt of pts) yield `click ${pt}\n`;
              return;
            }
            yield "click 210 185\nclick 290 185\nclick 370 185\nclick 450 185\n";
            return;
          }
          yield 'done "verified"\n';
        },
        completeSlow() {
          return Promise.resolve({
            content:
              '{"goal_met": true, "keep_running": false, "next_plan": "", "user_reply": ""}',
            elapsedMs: 5,
          });
        },
        prefill: () => Promise.resolve(),
        detectMaxModelLen: () => Promise.resolve(131_072),
      }),
    });
    host.setProactiveWatchEnabled(false);
    await host.start();
    const companion = createCompanionClient();

    let seq = 1;
    let dispatchedClicks: string[] = [];
    const publishSnapshot = (
      bundleId: string,
      pid: number,
      elements: ReturnType<typeof makeKeypadElements> | [],
    ) => {
      seq += 1;
      companion.sendEnvelope("media.frame.meta", {
        seq,
        frame_gen: 1,
        display_id: 1,
        width: 1000,
        height: 1000,
        scale: 1,
        active_display_rect: [0, 0, 1000, 1000],
        displays: [
          {
            display_id: 1,
            rect: [0, 0, 1000, 1000],
            scale: 1,
            is_active: true,
          },
        ],
        frontmost_bundle_id: bundleId,
        capture_bundle_id: bundleId,
        capture_pid: pid,
        cursor: { x: 200, y: 185 },
        capture_monotonic_ms: seq * 100,
      });
      companion.sendBinary(
        BINARY_KIND_JPEG,
        seq * 100,
        seq,
        makeJpeg(seq % 250),
      );
      if (elements.length > 0) {
        companion.sendEnvelope("ax.elements", {
          table_id: `ax-${String(seq)}`,
          frame_seq: seq,
          target_bundle_id: bundleId,
          target_pid: pid,
          truncated: false,
          elements,
        });
      }
    };

    companion.on("message", (env: HostToCompanionMessage) => {
      if (env.type === "computer.commands") {
        const d = env.data;
        dispatchedClicks.push(d.cmds.map((c) => c.line).join(";"));
        // Mutate AX state after Click #1 according to active test scenario!
        if (scenario === "coalesce6") {
          publishSnapshot(
            "com.apple.calculator",
            551,
            makeKeypadElements({
              acLabel: "Clear", // AC -> C title change MUST NOT abort!
              displayVal: String(dispatchedClicks.length * 18), // Display value change MUST NOT abort!
              nullTitles: dispatchedClicks.length % 2 === 0, // Empty button title MUST NOT abort!
              shiftX: 1, // <= 2pt subpixel jitter MUST NOT abort!
            }),
          );
        } else if (scenario === "modal_abort") {
          publishSnapshot(
            "com.apple.calculator",
            551,
            makeKeypadElements(
              dispatchedClicks.length === 2 ? { inDialog: true } : undefined,
            ),
          );
        } else if (scenario === "delayed_modal_abort") {
          // Mimics Windows `runtime.rs` `paint_delay`: receipt arrives immediately,
          // while post-click frame + modal UIA arrive 50 ms later.
          const clickNum = dispatchedClicks.length;
          setTimeout(() => {
            publishSnapshot(
              "com.apple.calculator",
              551,
              makeKeypadElements(
                clickNum === 1 ? { inDialog: true } : undefined,
              ),
            );
          }, 50);
        } else if (scenario === "stale_ax_timeout") {
          // Intentionally emit NO post-click AX update -> Click #2 must fail closed!
        } else if (
          scenario === "resize_abort" &&
          dispatchedClicks.length === 1
        ) {
          // Scientific mode resize shifts keypad > 2pt (shiftX = 28pt) -> abort before Click #2!
          publishSnapshot(
            "com.apple.calculator",
            551,
            makeKeypadElements({ shiftX: 28 }),
          );
        } else if (
          scenario === "focus_abort" &&
          dispatchedClicks.length === 1
        ) {
          publishSnapshot(
            "com.google.Chrome",
            882,
            makeKeypadElements({ windowId: 9900 }),
          );
        } else if (scenario === "no_ax") {
          publishSnapshot("com.apple.calculator", 551, []);
        } else if (scenario === "missing_window_id") {
          publishSnapshot(
            "com.apple.calculator",
            551,
            makeKeypadElements({ windowId: null }),
          );
        }
        companion.sendEnvelope("computer.command.results", {
          cmd_id: d.cmd_id,
          ok: true,
          status: "succeeded",
          code: "ok",
          completed_monotonic_ms: seq * 100,
          post_state: { settled_frame_seq: seq },
        });
      }
    });

    companion.connect();
    companion.sendEnvelope("auth", {
      token: host.authToken,
      protocol_version: 1,
      protocol_minor: 1,
      app_version: "1.0.0-test",
      pid: 9402,
      capabilities: ["speech_hold_v2", "speech_gate_ts_v1"],
    });

    // 1) Coalesces 6 clicks cleanly (capping 7th) despite AC->C, display digit updates, null titles, and 1pt jitter.
    publishSnapshot("com.apple.calculator", 551, makeKeypadElements());
    await vi.waitFor(() =>
      expect(host.frameRing.latestComplete()?.seq).toBe(seq),
    );
    const res6 = await host.runTurn("Click calculator sequence", {
      mode: "drive",
    });
    expect(res6.ok).toBe(true);
    expect(dispatchedClicks).toHaveLength(6);

    // 2) Modal popup after Click #2 aborts Clicks #3 & #4 immediately.
    scenario = "modal_abort";
    fastCall = 0;
    dispatchedClicks = [];
    publishSnapshot("com.apple.calculator", 551, makeKeypadElements());
    await vi.waitFor(() =>
      expect(host.frameRing.latestComplete()?.seq).toBe(seq),
    );
    await host.runTurn("Click 4 buttons with modal", { mode: "drive" });
    expect(dispatchedClicks).toHaveLength(2);

    // 2b) Delayed post-click AX (50 ms AFTER command receipt, matching Windows paint_delay):
    // must wait for fresh AX and catch the modal dialog before Click #2 fires!
    scenario = "delayed_modal_abort";
    fastCall = 0;
    dispatchedClicks = [];
    publishSnapshot("com.apple.calculator", 551, makeKeypadElements());
    await vi.waitFor(() =>
      expect(host.frameRing.latestComplete()?.seq).toBe(seq),
    );
    await host.runTurn("Click 4 buttons with delayed modal", { mode: "drive" });
    expect(dispatchedClicks).toHaveLength(1);

    // 2c) Missing post-click AX update within 250 ms budget MUST fail closed (never reuse pre-click AX!).
    scenario = "stale_ax_timeout";
    fastCall = 0;
    dispatchedClicks = [];
    publishSnapshot("com.apple.calculator", 551, makeKeypadElements());
    await vi.waitFor(() =>
      expect(host.frameRing.latestComplete()?.seq).toBe(seq),
    );
    await host.runTurn("Click 4 buttons with stale AX timeout", {
      mode: "drive",
    });
    expect(dispatchedClicks).toHaveLength(1);

    // 2d) Missing window_id on AX elements fails closed to 1 action/step (never matches undefined === undefined).
    scenario = "missing_window_id";
    fastCall = 0;
    dispatchedClicks = [];
    publishSnapshot(
      "com.apple.calculator",
      551,
      makeKeypadElements({ windowId: null }),
    );
    await vi.waitFor(() =>
      expect(host.frameRing.latestComplete()?.seq).toBe(seq),
    );
    await host.runTurn("Click 4 buttons without window_id", { mode: "drive" });
    expect(dispatchedClicks).toHaveLength(1);

    // 3) Scientific mode resize (>2pt shift) after Click #1 aborts Clicks #2..#4 immediately.
    scenario = "resize_abort";
    fastCall = 0;
    dispatchedClicks = [];
    publishSnapshot("com.apple.calculator", 551, makeKeypadElements());
    await vi.waitFor(() =>
      expect(host.frameRing.latestComplete()?.seq).toBe(seq),
    );
    await host.runTurn("Click 4 buttons with resize", { mode: "drive" });
    expect(dispatchedClicks).toHaveLength(1);

    // 4) Window/app focus loss after Click #1 aborts Clicks #2..#4 immediately.
    scenario = "focus_abort";
    fastCall = 0;
    dispatchedClicks = [];
    publishSnapshot("com.apple.calculator", 551, makeKeypadElements());
    await vi.waitFor(() =>
      expect(host.frameRing.latestComplete()?.seq).toBe(seq),
    );
    await host.runTurn("Click 4 buttons with focus change", { mode: "drive" });
    expect(dispatchedClicks).toHaveLength(1);

    // 5) Without a live aligned AX/UIA snapshot for the current frame, falls back to 1 action/step.
    scenario = "no_ax";
    fastCall = 0;
    dispatchedClicks = [];
    publishSnapshot("com.apple.calculator", 551, []);
    await vi.waitFor(() =>
      expect(host.frameRing.latestComplete()?.seq).toBe(seq),
    );
    await host.runTurn("Click 4 buttons without AX", { mode: "drive" });
    expect(dispatchedClicks).toHaveLength(1);

    companion.close();
    await host.stop("shutdown");
  });

  it("P2 K3: batch-prunes Fast-gear screenshots above fastImageStripThreshold while keeping 9 consecutive tail-append turns prefix-identical and preserving 131k contextWindowTokens", async () => {
    const { LiveLoop } = await import("./loop.js");
    const jpeg = new Uint8Array([0xff, 0xd8, 1, 0xff, 0xd9]);
    let seq = 1;
    const makeLiveFrame = () => ({
      seq: seq++,
      ts: seq * 100,
      jpeg: new Uint8Array([0xff, 0xd8, seq & 0xff, 0xff, 0xd9]),
      width: 1000,
      height: 800,
      companionSeq: seq,
      frameGen: 1,
      captureMonotonicMs: seq * 100,
    });
    let current = makeLiveFrame();
    const seenImageCounts: number[] = [];
    let step = 0;

    const loop = new LiveLoop({
      model: {
        async *streamFast(messages) {
          step += 1;
          let imgs = 0;
          for (const m of messages) {
            if (Array.isArray(m.content)) {
              imgs += m.content.filter((p) => p.type === "image_url").length;
            }
          }
          seenImageCounts.push(imgs);
          if (step < 17) {
            yield `click ${String(100 + step * 10)} 100\n`;
            return;
          }
          yield 'done "finished 17 steps"\n';
        },
        completeSlow() {
          return Promise.resolve({
            content:
              step >= 17
                ? '{"goal_met": true, "keep_running": false, "next_plan": "", "user_reply": ""}'
                : '{"goal_met": false, "keep_running": true, "next_plan": "continue", "user_reply": ""}',
            elapsedMs: 5,
          });
        },
        prefill: () => Promise.resolve(),
        detectMaxModelLen: () => Promise.resolve(131_072),
      },
      executor: {
        beginTask: () => {},
        endTask: () => Promise.resolve(),
        releaseAll: () => Promise.resolve(),
        execute: (cmd) =>
          Promise.resolve({
            command: cmd,
            ok: true,
            startedAt: step * 100,
            finishedAt: step * 100 + 10,
          }),
      },
      frames: {
        latest: () => current,
        capture: () => Promise.resolve(current),
        waitFresh: () => {
          current = makeLiveFrame();
          return Promise.resolve({ frame: current, fresh: true });
        },
      },
      params: {
        postActionSettleMs: 0,
        postActionFreshTimeoutMs: 20,
        fastImageStripThreshold: 14,
        fastImageKeepTurns: 5,
      },
      sleep: () => Promise.resolve(),
    });

    expect(jpeg.length).toBeGreaterThan(0);
    const completed = await loop.submitTask("Run 17-step visual sequence");
    expect(completed.status).toBe("completed");
    expect(loop.ledger.contextWindow).toBe(131_072);
    // Step 15 exceeds the threshold of 14. Only the latest five turns keep images.
    expect(seenImageCounts.slice(0, 14)).toEqual([
      1, 2, 3, 4, 5, 6, 7, 8, 9, 10, 11, 12, 13, 14,
    ]);
    expect(seenImageCounts.slice(14)).toEqual([5, 6, 7]);
    await loop.close();

    // Multi-frame motion turns (5 frames/turn): pruning at threshold=32 must cap kept unpinned images <= 16
    // so the very next 5-frame turn (1 + 15 + 5 = 21 <= 32) does NOT thrash prefixEpoch!
    const { LiveLedger } = await import("./ledger.js");
    const motionLedger = new LiveLedger({ systemPrompt: "sys" });
    motionLedger.appendUser(
      "goal",
      [
        {
          seq: 1,
          ts: 1,
          width: 100,
          height: 100,
          dataUrl: "data:image/jpeg;base64,AA==",
        },
      ],
      { pinned: true },
    );
    motionLedger.appendAssistant("wait 1000");
    for (let t = 2; t <= 8; t += 1) {
      const fiveImgs = Array.from({ length: 5 }, (_, k) => ({
        seq: t * 10 + k,
        ts: t * 100,
        width: 100,
        height: 100,
        dataUrl: "data:image/jpeg;base64,AA==",
      }));
      motionLedger.appendUser(`motion ${String(t)}`, fiveImgs);
      motionLedger.appendAssistant("wait 1000");
    }
    expect(motionLedger.stats().attachedImages).toBe(36); // 1 + 7*5 = 36 > 32
    expect(motionLedger.pruneOldImages(32, 6)).toBeGreaterThan(0);
    const epochAfterBatchPrune = motionLedger.prefixEpoch;
    expect(motionLedger.stats().attachedImages).toBeLessThanOrEqual(17);
    // Next 5-frame turn stays <= 32 -> 0 images pruned, prefixEpoch unchanged!
    motionLedger.appendUser(
      "motion 9",
      Array.from({ length: 5 }, (_, k) => ({
        seq: 90 + k,
        ts: 900,
        width: 100,
        height: 100,
        dataUrl: "data:image/jpeg;base64,AA==",
      })),
    );
    expect(motionLedger.pruneOldImages(32, 6)).toBe(0);
    expect(motionLedger.prefixEpoch).toBe(epochAfterBatchPrune);

    // Budget-scaled pruning on small-window 1280x720 runs: avoids per-turn thrash
    // and prunes before full summary eviction triggers.
    const smallWindowCounts: number[] = [];
    let smallStep = 0;
    const smallLoop = new LiveLoop({
      model: {
        async *streamFast(messages) {
          smallStep += 1;
          let imgs = 0;
          for (const m of messages) {
            if (Array.isArray(m.content)) {
              imgs += m.content.filter((p) => p.type === "image_url").length;
            }
          }
          smallWindowCounts.push(imgs);
          if (smallStep < 15) {
            yield `click ${String(100 + smallStep * 10)} 100\n`;
            return;
          }
          yield 'done "finished small window"\n';
        },
        completeSlow: () =>
          Promise.resolve({
            content:
              smallStep >= 15
                ? '{"goal_met": true, "keep_running": false, "next_plan": "", "user_reply": ""}'
                : '{"goal_met": false, "keep_running": true, "next_plan": "continue", "user_reply": ""}',
            elapsedMs: 5,
          }),
        prefill: () => Promise.resolve(),
        detectMaxModelLen: () => Promise.resolve(32_768),
      },
      executor: {
        beginTask: () => {},
        endTask: () => Promise.resolve(),
        releaseAll: () => Promise.resolve(),
        execute: (cmd) =>
          Promise.resolve({
            command: cmd,
            ok: true,
            startedAt: smallStep * 100,
            finishedAt: smallStep * 100 + 10,
          }),
      },
      frames: {
        latest: () => ({
          ...current,
          width: 1280,
          height: 720,
        }),
        capture: () =>
          Promise.resolve({
            ...current,
            width: 1280,
            height: 720,
          }),
        waitFresh: () => {
          current = { ...makeLiveFrame(), width: 1280, height: 720 };
          return Promise.resolve({ frame: current, fresh: true });
        },
      },
      params: {
        postActionSettleMs: 0,
        postActionFreshTimeoutMs: 20,
      },
      sleep: () => Promise.resolve(),
    });
    const smallDone = await smallLoop.submitTask("Run small-window 720p test");
    expect(smallDone.status).toBe("completed");
    // The 26,624-token input budget caps this run at 11 images, keeping five at step 12.
    expect(smallWindowCounts.slice(0, 11)).toEqual([
      1, 2, 3, 4, 5, 6, 7, 8, 9, 10, 11,
    ]);
    expect(smallWindowCounts.slice(11, 13)).toEqual([5, 6]);
    await smallLoop.close();
  });

  it("calibrates LiveLedger prompt budget from server-reported promptTokens without false mid-run eviction or under-estimation", async () => {
    const { LiveLedger } = await import("./ledger.js");
    const { resolveLiveParams } = await import("./params.js");
    const ledger = new LiveLedger({
      systemPrompt: "System prompt",
      params: resolveLiveParams({
        contextWindowTokens: 131_072,
        evictHighRatio: 0.9,
        rolloverIdleRatio: 0.85,
        localImageStripThreshold: 0,
      }),
    });
    // Push 190 640x352 frames (~97K heuristic at 512/img, ~47K actual on Qwen4 32x32 merge).
    for (let i = 0; i < 38; i += 1) {
      ledger.appendUser(`Step ${String(i)}`, [
        {
          dataUrl: "data:image/jpeg;base64,AA==",
          seq: i * 5 + 1,
          ts: i,
          width: 640,
          height: 352,
        },
        {
          dataUrl: "data:image/jpeg;base64,AA==",
          seq: i * 5 + 2,
          ts: i,
          width: 640,
          height: 352,
        },
        {
          dataUrl: "data:image/jpeg;base64,AA==",
          seq: i * 5 + 3,
          ts: i,
          width: 640,
          height: 352,
        },
        {
          dataUrl: "data:image/jpeg;base64,AA==",
          seq: i * 5 + 4,
          ts: i,
          width: 640,
          height: 352,
        },
        {
          dataUrl: "data:image/jpeg;base64,AA==",
          seq: i * 5 + 5,
          ts: i,
          width: 640,
          height: 352,
        },
      ]);
      ledger.appendAssistant("wait 100");
    }
    const estAtSend = ledger.estimateTokens();
    const epoch = ledger.prefixEpoch;
    expect(estAtSend).toBeGreaterThan(90_000);
    // Real Qwen4 prompt tokens (~0.48x heuristic).
    ledger.recordPromptCalibration(estAtSend, epoch, 47_000);
    expect(ledger.hasPromptCalibration).toBe(true);
    expect(ledger.projectedTokens()).toBe(47_000);

    // Adding 40 more 640x352 frames pushes heuristic > 118K (>0.90*124.9K) but calibrated < 70K.
    for (let i = 38; i < 46; i += 1) {
      ledger.appendUser(`Step ${String(i)}`, [
        {
          dataUrl: "data:image/jpeg;base64,AA==",
          seq: i * 5 + 1,
          ts: i,
          width: 640,
          height: 352,
        },
        {
          dataUrl: "data:image/jpeg;base64,AA==",
          seq: i * 5 + 2,
          ts: i,
          width: 640,
          height: 352,
        },
        {
          dataUrl: "data:image/jpeg;base64,AA==",
          seq: i * 5 + 3,
          ts: i,
          width: 640,
          height: 352,
        },
        {
          dataUrl: "data:image/jpeg;base64,AA==",
          seq: i * 5 + 4,
          ts: i,
          width: 640,
          height: 352,
        },
        {
          dataUrl: "data:image/jpeg;base64,AA==",
          seq: i * 5 + 5,
          ts: i,
          width: 640,
          height: 352,
        },
      ]);
      ledger.appendAssistant("wait 100");
    }
    expect(ledger.estimateTokens()).toBeGreaterThan(0.9 * ledger.inputBudget);
    expect(ledger.projectedTokens()).toBeLessThan(0.65 * ledger.inputBudget);
    expect(ledger.evictIfNeeded()).toBe(false);
    expect(ledger.rolloverIfIdle()).toBe(false);
    expect(ledger.evictions).toBe(0);
    expect(ledger.prefixEpoch).toBe(epoch);

    // Out-of-range bogus measurements (<0.20x or >2.5x) and stale epochs are ignored.
    const curEst = ledger.estimateTokens();
    ledger.recordPromptCalibration(curEst, epoch, 500);
    ledger.recordPromptCalibration(curEst, epoch, curEst * 3);
    ledger.recordPromptCalibration(curEst, epoch - 1, 60_000);
    expect(ledger.projectedTokens()).toBe(47_000 + (curEst - estAtSend));

    // Small window-share Qwen4 frames (~0.25x heuristic) are accepted.
    ledger.recordPromptCalibration(curEst, epoch, Math.floor(curEst * 0.25));
    expect(ledger.hasPromptCalibration).toBe(true);
    expect(ledger.projectedTokens()).toBe(Math.floor(curEst * 0.25));

    // Downward calibration (~0.48x): compaction targets ~50% REAL usage rather than over-evicting to ~24%.
    const downLedger = new LiveLedger({
      systemPrompt: "System prompt",
      params: resolveLiveParams({
        contextWindowTokens: 131_072,
        evictHighRatio: 0.9,
        evictTargetRatio: 0.5,
        localImageStripThreshold: 0,
      }),
    });
    for (let i = 0; i < 40; i += 1) {
      downLedger.appendUser(`D${String(i)}`, [
        {
          dataUrl: "data:image/jpeg;base64,AA==",
          seq: i * 3 + 1,
          ts: i,
          width: 1280,
          height: 720,
        },
        {
          dataUrl: "data:image/jpeg;base64,AA==",
          seq: i * 3 + 2,
          ts: i,
          width: 1280,
          height: 720,
        },
        {
          dataUrl: "data:image/jpeg;base64,AA==",
          seq: i * 3 + 3,
          ts: i,
          width: 1280,
          height: 720,
        },
      ]);
      downLedger.appendAssistant("wait 100");
    }
    const downEst = downLedger.estimateTokens();
    const downActual = Math.ceil(0.92 * downLedger.inputBudget);
    const downScale = downActual / downEst;
    downLedger.recordPromptCalibration(
      downEst,
      downLedger.prefixEpoch,
      downActual,
    );
    expect(downLedger.evictIfNeeded()).toBe(true);
    // Remaining heuristic tokens * downScale should land near 0.5 * inputBudget (not ~0.25x).
    expect(downLedger.estimateTokens() * downScale).toBeGreaterThan(
      0.38 * downLedger.inputBudget,
    );

    // Upward calibration (~2.0x with heuristic < target): compacts to ~50% REAL usage in one pass
    // instead of evicting only 1 pair per turn and thrashing prefixEpoch every step.
    const upLedger = new LiveLedger({
      systemPrompt: "System prompt",
      params: resolveLiveParams({
        contextWindowTokens: 131_072,
        evictHighRatio: 0.9,
        evictTargetRatio: 0.5,
        localImageStripThreshold: 0,
      }),
    });
    for (let i = 0; i < 30; i += 1) {
      upLedger.appendUser(`U${String(i)}`, [
        {
          dataUrl: "data:image/jpeg;base64,AA==",
          seq: i + 1,
          ts: i,
          width: 1280,
          height: 720,
        },
      ]);
      upLedger.appendAssistant("wait 100");
    }
    const upEst = upLedger.estimateTokens();
    expect(upEst).toBeLessThan(0.5 * upLedger.inputBudget);
    const upActual = Math.ceil(0.92 * upLedger.inputBudget);
    const upScale = upActual / upEst;
    upLedger.recordPromptCalibration(upEst, upLedger.prefixEpoch, upActual);
    expect(upLedger.evictIfNeeded()).toBe(true);
    expect(upLedger.hasPromptCalibration).toBe(false);
    expect(upLedger.estimateTokens() * upScale).toBeLessThanOrEqual(
      0.6 * upLedger.inputBudget,
    );

    // AOT compaction watermark respects downward calibration (no premature downscale at ~37% real usage).
    const aotLedger = new LiveLedger({
      systemPrompt: "System prompt",
      params: resolveLiveParams({
        contextWindowTokens: 131_072,
        localImageStripThreshold: 8,
      }),
    });
    for (let i = 0; i < 22; i += 1) {
      aotLedger.appendUser(`A${String(i)}`, [
        {
          dataUrl: "data:image/jpeg;base64,AA==",
          seq: i * 3 + 1,
          ts: i,
          width: 1280,
          height: 720,
        },
        {
          dataUrl: "data:image/jpeg;base64,AA==",
          seq: i * 3 + 2,
          ts: i,
          width: 1280,
          height: 720,
        },
        {
          dataUrl: "data:image/jpeg;base64,AA==",
          seq: i * 3 + 3,
          ts: i,
          width: 1280,
          height: 720,
        },
      ]);
      aotLedger.appendAssistant("wait 100");
    }
    expect(aotLedger.estimateTokens()).toBeGreaterThan(
      0.75 * aotLedger.inputBudget,
    );
    aotLedger.recordPromptCalibration(
      aotLedger.estimateTokens(),
      aotLedger.prefixEpoch,
      Math.floor(0.37 * aotLedger.inputBudget),
    );
    const aotRes = await aotLedger.compactOlderFramesAot({
      minWatermarkRatio: 0.75,
    });
    expect(aotRes.compactedImages).toBe(0);

    // Conservative upward calibration triggers eviction early before server overflow.
    ledger.recordPromptCalibration(
      curEst,
      epoch,
      Math.ceil(0.92 * ledger.inputBudget),
    );
    expect(ledger.evictIfNeeded()).toBe(true);
    expect(ledger.hasPromptCalibration).toBe(false);
    expect(ledger.prefixEpoch).toBeGreaterThan(epoch);
  });

  it("wires LiveLoop calibrated pruning (skips text-heavy thrash, batch-prunes image-heavy with hysteresis) and SlowGear calibration", async () => {
    const { LiveLoop } = await import("./loop.js");
    const { ContextOverflowError } = await import("./model-client.js");
    const makeFrame = (seq: number) => ({
      seq,
      companionSeq: seq,
      frameGen: 1,
      ts: seq * 100,
      width: 1280,
      height: 720,
      jpeg: new Uint8Array([0xff, 0xd8, 0xff, 0xd9]),
      dataUrl: "data:image/jpeg;base64,/9j/2Q==",
      sha256: `f-${String(seq)}`,
      displayId: 1,
    });

    // 1. Text-heavy session with calibrated > 72% real usage and only 5 images (<20% image share)
    // must NOT thrash pruneOldImages.
    let seq = 1;
    let textStep = 0;
    const textCounts: number[] = [];
    let fastUsage:
      | { promptTokens: number; completionTokens: number }
      | undefined;
    const textLoop = new LiveLoop({
      model: {
        get lastUsage() {
          return fastUsage;
        },
        async *streamFast(messages) {
          textStep += 1;
          let imgs = 0;
          for (const m of messages) {
            if (Array.isArray(m.content)) {
              imgs += m.content.filter((p) => p.type === "image_url").length;
            }
          }
          textCounts.push(imgs);
          fastUsage = { promptTokens: 20_000, completionTokens: 10 };
          yield textStep < 5
            ? `click ${String(100 + textStep * 40)} ${String(100 + textStep * 20)}\n`
            : 'done "ok"\n';
        },
        completeSlow: () =>
          Promise.resolve({
            content:
              textStep >= 5
                ? '{"goal_met": true, "keep_running": false, "next_plan": "", "user_reply": ""}'
                : '{"goal_met": false, "keep_running": true, "next_plan": "continue", "user_reply": ""}',
            elapsedMs: 5,
            usage: { promptTokens: 20_000, completionTokens: 20 },
          }),
        prefill: () => Promise.resolve(),
        detectMaxModelLen: () => Promise.resolve(32_768),
      },
      executor: {
        beginTask: () => {},
        endTask: () => Promise.resolve(),
        releaseAll: () => Promise.resolve(),
        execute: (cmd) =>
          Promise.resolve({
            command: cmd,
            ok: true,
            startedAt: textStep * 10,
            finishedAt: textStep * 10 + 1,
          }),
      },
      frames: {
        latest: () => makeFrame(seq),
        capture: () => Promise.resolve(makeFrame(seq)),
        waitFresh: () => {
          seq += 1;
          return Promise.resolve({ frame: makeFrame(seq), fresh: true });
        },
      },
      params: { postActionSettleMs: 0, postActionFreshTimeoutMs: 20 },
      sleep: () => Promise.resolve(),
    });
    // Seed large text history (~17K text tokens on 26,624 budget) plus 1 calibration call.
    textLoop.ledger.appendUser("T".repeat(60_000), [makeFrame(0)]);
    textLoop.ledger.appendAssistant("ok");
    textLoop.ledger.recordPromptCalibration(
      textLoop.ledger.estimateTokens(),
      textLoop.ledger.prefixEpoch,
      Math.floor(0.75 * textLoop.ledger.inputBudget),
    );
    await textLoop.submitTask("Small text-heavy check");
    expect(textLoop.ledger.hasPromptCalibration).toBe(true);
    expect(textCounts).toEqual([2, 3, 4, 5, 6]);
    await textLoop.close();

    // 2. SlowGear records calibration on success and resets calibration on ContextOverflowError retry.
    const { SlowGear } = await import("./slow-gear.js");
    const { LiveLedger } = await import("./ledger.js");
    const { LiveHistory } = await import("./history.js");
    const slowLedger = new LiveLedger({ systemPrompt: "sys" });
    slowLedger.appendUser("S", [
      {
        dataUrl: "data:image/jpeg;base64,AA==",
        seq: 1,
        ts: 1,
        width: 1280,
        height: 720,
      },
      {
        dataUrl: "data:image/jpeg;base64,AA==",
        seq: 2,
        ts: 2,
        width: 1280,
        height: 720,
      },
    ]);
    let slowAttempts = 0;
    const sg = new SlowGear({
      ledger: slowLedger,
      history: new LiveHistory(),
      model: {
        async *streamFast() {
          yield "";
        },
        completeSlow: () => {
          slowAttempts += 1;
          if (slowAttempts === 1) {
            return Promise.reject(new ContextOverflowError(400, "overflow"));
          }
          return Promise.resolve({
            content:
              '{"goal_met": false, "keep_running": true, "next_plan": "go", "user_reply": ""}',
            elapsedMs: 5,
            usage: { promptTokens: 1200, completionTokens: 20 },
          });
        },
        prefill: () => Promise.resolve(),
        detectMaxModelLen: () => Promise.resolve(131_072),
      },
    });
    const slowRes = await sg.reflect({
      goal: "check",
      step: 1,
      maxSteps: 10,
      executed: [],
      warnings: [],
      postFrame: makeFrame(2),
      signal: new AbortController().signal,
    });
    expect(slowRes.decision.nextActionPlan).toBe("go");
    expect(slowAttempts).toBe(2);
    expect(slowLedger.hasPromptCalibration).toBe(true);
    expect(slowLedger.projectedTokens()).toBeGreaterThan(1200);
    expect(slowLedger.projectedTokens()).toBeLessThan(1300);
  });
});
