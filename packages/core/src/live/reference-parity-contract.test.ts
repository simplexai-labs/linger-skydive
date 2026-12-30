import fs from "node:fs";
import http from "node:http";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { DEFAULT_FULL_DUPLEX_TUNING } from "../engine/full-duplex-tuning.js";
import type {
  CompanionToHostMessage,
  HostToCompanionMessage,
} from "../protocol/types.js";
import { DEFAULT_SKYDIVE_SETTINGS } from "../settings/schema.js";
import { SafetyGate } from "../safety/safety-gate.js";
import { EpisodicTimelineVault } from "../storage/episodic-timeline.js";
import { createInMemoryCompanionTransportPair } from "../transport/companion-transport.js";
import { SILERO_VAD_DEFAULT_SPEECH_DBFS } from "../voice/silero-vad.js";
import {
  filterSpeculativeActions,
  isProtectedInstantAppTarget,
  matchSpeculativeTier0,
} from "../voice/speculative-preact.js";
import {
  DEFAULT_STT_REQUEST_TIMEOUT_MS,
  stripSenseVoiceTags,
} from "../voice/stt-adapter.js";
import {
  MIN_VOICED_UTTERANCE_MS,
  VoiceSessionController,
} from "../voice/voice-session.js";
import {
  CompanionExecutor,
  resolveWindowsAppName,
} from "./companion-executor.js";
import { isExplicitRepeatRequest } from "./cycle.js";
import { computeGridDiffRatio } from "./frames.js";
import { parseLiveCommand } from "./grammar.js";
import { LiveHistory, parseRecallDirective } from "./history.js";
import { LiveSkydiveHost } from "./host.js";
import { LiveLedger } from "./ledger.js";
import {
  DEFAULT_LIVE_MODEL_REQUEST_TIMEOUT_MS,
  LiveModelClient,
} from "./model-client.js";
import { LIVE_PARAMS, resolveLiveParams } from "./params.js";
import { SLOW_TOOLS_DESCRIPTION, fastContinuationTurn } from "./prompts.js";
import { matchInstantLiveCommand } from "./triggers.js";
import type { LiveFrame, LiveModel } from "./types.js";

function makeSinePcm16(
  durationMs: number,
  sampleRate = 24_000,
  amplitude = 6_000,
): Uint8Array {
  const samples = Math.floor((sampleRate * durationMs) / 1000);
  const buf = new Int16Array(samples);
  for (let i = 0; i < samples; i += 1) {
    buf[i] = Math.round(
      amplitude * Math.sin((2 * Math.PI * 440 * i) / sampleRate),
    );
  }
  return new Uint8Array(buf.buffer);
}

function makeSilentPcm16(durationMs: number, sampleRate = 24_000): Uint8Array {
  const samples = Math.floor((sampleRate * durationMs) / 1000);
  return new Uint8Array(samples * 2);
}

describe("Reference Architecture 1:1 Parity & Regression Contracts", () => {
  const tempDirs: string[] = [];

  afterEach(() => {
    for (const dir of tempDirs.splice(0)) {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });

  it("enforces parameter, timeout-inequality, prompt-progress, and VAD threshold invariants", () => {
    expect(LIVE_PARAMS.receiptTimeoutMs).toBeGreaterThanOrEqual(5_000);
    expect(LIVE_PARAMS.receiptTimeoutMs).toBeGreaterThan(LIVE_PARAMS.waitMaxMs);
    expect(LIVE_PARAMS.postActionSettleMs).toBe(
      DEFAULT_FULL_DUPLEX_TUNING.postActionSettleMs,
    );
    expect(DEFAULT_STT_REQUEST_TIMEOUT_MS).toBe(15_000);
    expect(DEFAULT_LIVE_MODEL_REQUEST_TIMEOUT_MS).toBe(60_000);
    expect(SILERO_VAD_DEFAULT_SPEECH_DBFS).toBe(-50.0);
    expect(MIN_VOICED_UTTERANCE_MS).toBe(150);
    const continuation = fastContinuationTurn({
      ts: 1_000,
      goal: "Search images",
      frame: { width: 1280, height: 720, seq: 1 },
      step: 4,
      maxSteps: 36,
      burst: 4,
      maxBurst: 12,
      previous: [],
    });
    expect(continuation).toContain("(fast 4/12)");
    expect(SLOW_TOOLS_DESCRIPTION).toContain("roi_zoom");
  });

  it("preserves final STT when trailing speech_resumed or editor pause arrives in server hands-free mode, and logs structured final_discarded on explicit stop", async () => {
    let resolveStt!: (text: string) => void;
    let triggerSttStarted!: () => void;
    const sttStarted = new Promise<void>((r) => {
      triggerSttStarted = r;
    });

    const finals: string[] = [];
    const logs: Array<{
      event: string;
      fields?: Readonly<Record<string, unknown>>;
    }> = [];

    const controller = new VoiceSessionController({
      voiceMode: "local-live",
      handsFree: true,
      useNeuralVad: false,
      sttAdapter: {
        id: "delayed-local-stt",
        transcribe: async (_wav, opts) => {
          triggerSttStarted();
          const text = await new Promise<string>((res, rej) => {
            resolveStt = res;
            opts?.signal?.addEventListener(
              "abort",
              () => rej(new Error("aborted")),
              { once: true },
            );
          });
          return { text, durationMs: 12 };
        },
      },
      logger: {
        info(event, fields) {
          logs.push({ event, fields });
        },
        warn(event, fields) {
          logs.push({ event, fields });
        },
        error(event, fields) {
          logs.push({ event, fields });
        },
      },
      getUserMode: () => "drive",
      isAgentBusy: () => false,
      isMicSuppressed: () => false,
      onSendAudioClear: () => {},
      onTranscript: (t) => finals.push(t),
      onStopRequested: () => {},
    });

    controller.handleAudioStart(24_000, false);
    // Duplicate handleAudioStart in hands-free mode must be idempotent.
    controller.handleAudioStart(24_000, false);

    // Feed 320ms speech + 480ms silence so VAD endpoints at 350ms hangover.
    for (let i = 0; i < 8; i += 1) {
      controller.handleMicPcm16(makeSinePcm16(40), i + 1);
    }
    for (let i = 0; i < 12; i += 1) {
      controller.handleMicPcm16(makeSilentPcm16(40), 10 + i);
    }

    await sttStarted;
    expect(controller.hasInFlightStt).toBe(true);

    // Late RMS `speech_resumed` and non-destructive pause must NEVER abort committed final STT!
    controller.handleSpeechResumed(99);
    await controller.flushActiveUtteranceOnPause();
    expect(controller.hasInFlightStt).toBe(true);

    resolveStt("<|HAPPY|>搜索图片");
    await new Promise((r) => setTimeout(r, 25));
    expect(finals).toEqual(["搜索图片"]);

    // Resume hands-free mic after editor pause before feeding subsequent utterances.
    controller.handleAudioStart(24_000, false);

    // Foreign-script 2-char BGM noise hallucination ("えー") is filtered on final.
    for (let i = 0; i < 8; i += 1) {
      controller.handleMicPcm16(makeSinePcm16(40), 30 + i);
    }
    for (let i = 0; i < 12; i += 1) {
      controller.handleMicPcm16(makeSilentPcm16(40), 40 + i);
    }
    await new Promise((r) => setTimeout(r, 20));
    resolveStt("えー");
    await new Promise((r) => setTimeout(r, 25));
    expect(finals).toEqual(["搜索图片"]);

    // Explicit audio clear logs structured `skydive.voice.final_discarded`.
    for (let i = 0; i < 8; i += 1) {
      controller.handleMicPcm16(makeSinePcm16(40), 60 + i);
    }
    for (let i = 0; i < 12; i += 1) {
      controller.handleMicPcm16(makeSilentPcm16(40), 70 + i);
    }
    await new Promise((r) => setTimeout(r, 20));
    controller.handleAudioClear("stop");
    await new Promise((r) => setTimeout(r, 25));
    expect(logs.some((l) => l.event === "skydive.voice.final_discarded")).toBe(
      true,
    );

    controller.dispose();
    expect(stripSenseVoiceTags("<|BGM|>你好<|Laughter|>")).toBe("你好");
  });

  it("ignores client RMS signals in server hands-free mode, does not starve proactive watch on input.audio.start, and supports 2-tier Escape + late lease NACK ignore", async () => {
    const pair = createInMemoryCompanionTransportPair();
    const companion = pair.createCompanionClient();
    const sentToCompanion: HostToCompanionMessage[] = [];
    companion.on("message", (m: HostToCompanionMessage) =>
      sentToCompanion.push(m),
    );

    let watchCalls = 0;
    let notifyStepStarted!: () => void;
    const stepStarted = new Promise<void>((r) => {
      notifyStepStarted = r;
    });

    const liveModel: LiveModel = {
      async *streamFast(messages, signal) {
        const last = messages[messages.length - 1];
        const text =
          typeof last?.content === "string"
            ? last.content
            : JSON.stringify(last?.content ?? "");
        if (
          text.includes("Trigger: screen change") ||
          text.includes("Proactive") ||
          text.includes("screen watch")
        ) {
          watchCalls += 1;
          yield "noop\n";
          return;
        }
        notifyStepStarted();
        await new Promise<void>((_res, rej) => {
          signal.addEventListener("abort", () => rej(new Error("aborted")), {
            once: true,
          });
        });
        yield 'done "completed"\n';
      },
      async completeSlow() {
        return {
          content: JSON.stringify({
            goal_met: true,
            keep_running: false,
            next_plan: "",
            user_reply: "",
          }),
          elapsedMs: 1,
        };
      },
      async prefill() {},
      async detectMaxModelLen() {
        return 131_072;
      },
    };

    const host = new LiveSkydiveHost({
      transport: pair.hostTransport,
      useNeuralVad: false,
      sttAdapter: {
        id: "stub-stt",
        transcribe: async () => ({ text: "测试", durationMs: 5 }),
      },
      settings: {
        mode: "drive",
        voiceMode: "local-live",
        voiceSttEnabled: true,
      },
      liveModelFactory: () => liveModel,
    });
    await host.start();
    companion.connect();

    const send = (
      type: CompanionToHostMessage["type"],
      data: Record<string, unknown>,
    ): void => {
      companion.sendEnvelope(type, data);
    };

    send("auth", {
      token: host.authToken,
      protocol_version: 1,
      protocol_minor: 1,
      app_version: "1.0.0",
      pid: 9001,
      capabilities: [
        "protocol.v1.1",
        "speech_hold_v2",
        "hold_epoch",
        "mic_control",
        "turn_cancel",
        "audio.playback_gen",
        "hud.capture_excluded",
      ],
    });
    send("permissions.status", {
      screen_recording: "granted",
      accessibility: "granted",
      microphone: "granted",
      relaunch_required: false,
    });
    expect(host.frameStore.nativeSelfExcluded).toBe(true);

    // Hands-free mic opens in silence: must NOT latch userSpeaking = true!
    send("mic.state", { state: "listening" });
    send("input.audio.start", { sample_rate: 24_000, until_release: false });

    const frameB: LiveFrame = {
      seq: 2,
      companionSeq: 2,
      frameGen: 1,
      ts: Date.now() + 2_500,
      width: 1280,
      height: 720,
      jpeg: new Uint8Array([9, 8, 7]),
    };
    expect(host.triggerRouter.onFrame(frameB, 0.35).action).toBe(
      "submitted_watch",
    );
    await new Promise((r) => setTimeout(r, 30));
    expect(watchCalls).toBe(1);

    // Start an active turn: residual client RMS signals in server hands-free mode must be ignored,
    // late stale_lease_epoch NACK must not kill the task, and single-Esc (`user_stop`) must stop
    // the turn while keeping hands-free recording active!
    const turnP = host.runTurn("搜索皮卡丘");
    await stepStarted;

    send("voice.speech_onset", { seq: 77, monotonic_ms: 1000 });
    expect(host.loop.isSoftPaused).toBe(false);
    expect(
      sentToCompanion.some(
        (m) =>
          m.type === "computer.hold" &&
          m.data.speech_seq === 77 &&
          m.data.held === false,
      ),
    ).toBe(true);

    send("voice.speculative_pause", {
      seq: 78,
      pause_ms: 400,
      monotonic_ms: 1400,
    });
    expect(host.loop.isSoftPaused).toBe(false);

    // Late stale_lease_epoch for an already-expired command must not abort the active turn!
    send("computer.input.nack", {
      reason: "stale_lease_epoch",
      cmd_id: "expired-cmd-1",
      held_released: [],
    });
    expect(host.isRunning).toBe(true);

    // Route-only audio.playback_state without playback_gen updates route cleanly.
    send("audio.playback_state", {
      playing: false,
      route: "headphones",
    });

    // Single-Esc (`user_stop`) cancels the active turn WITHOUT turning off hands-free mic!
    const micStopsBefore = sentToCompanion.filter(
      (m) => m.type === "mic.control" && m.data.action === "stop",
    ).length;
    send("computer.input.nack", {
      reason: "user_stop",
      scope: "all",
      held_released: [],
    });
    const turnRes = await turnP;
    expect(turnRes.ok).toBe(false);
    expect(turnRes.cancelledReason).toBe("user_esc");
    const micStopsAfterSingleEsc = sentToCompanion.filter(
      (m) => m.type === "mic.control" && m.data.action === "stop",
    ).length;
    expect(micStopsAfterSingleEsc).toBe(micStopsBefore);
    expect(host.voice.isRecording).toBe(true);

    await host.stop("shutdown");
  });

  it("sends reasoning_effort: 'none' on Fast HTTP calls, strips <think> tags, measures TTFT on visible action tokens, and preserves KV-cache Turn-0 prefix bytes", async () => {
    const capturedBodies: Array<Record<string, unknown>> = [];
    const server = http.createServer((req, res) => {
      let raw = "";
      req.on("data", (c) => {
        raw += String(c);
      });
      req.on("end", () => {
        if (req.url === "/health") {
          res.writeHead(200, { "content-type": "application/json" });
          res.end(JSON.stringify({ ok: true }));
          return;
        }
        capturedBodies.push(JSON.parse(raw) as Record<string, unknown>);
        res.writeHead(200, { "content-type": "text/event-stream" });
        res.write(
          `data: ${JSON.stringify({ choices: [{ delta: { reasoning_content: "hidden reasoning" } }] })}\n\n`,
        );
        setTimeout(() => {
          res.write(
            `data: ${JSON.stringify({ choices: [{ delta: { content: "<think>secret plan</think>click 500 300\n" }, finish_reason: "stop" }] })}\n\n`,
          );
          res.write("data: [DONE]\n\n");
          res.end();
        }, 35);
      });
    });

    await new Promise<void>((resolve) =>
      server.listen(0, "127.0.0.1", resolve),
    );
    const addr = server.address();
    const port = typeof addr === "object" && addr ? addr.port : 0;

    try {
      const localEndpoint = `http://127.0.0.1:${String(port)}/v1`;
      const client = new LiveModelClient({
        provider: "openai",
        model: "gpt-5.4",
        baseUrl: "https://api.openai.com/v1",
        apiKey: "sk-test-local",
        fetchFn: (url, init) => {
          const href =
            typeof url === "string"
              ? url
              : url instanceof URL
                ? url.href
                : url.url;
          return fetch(
            href.replace("https://api.openai.com/v1", localEndpoint),
            init,
          );
        },
        settings: {
          ...DEFAULT_SKYDIVE_SETTINGS,
          provider: "openai",
          supportsVision: true,
        },
        frameDedup: false,
      });

      let output = "";
      for await (const delta of client.streamFast(
        [
          { role: "system", content: "System" },
          { role: "user", content: "[GEAR: REFLEX]\nClick target" },
        ],
        new AbortController().signal,
      )) {
        output += delta;
      }

      expect(capturedBodies).toHaveLength(1);
      expect(capturedBodies[0]?.reasoning_effort).toBe("none");
      expect(output).toBe("click 500 300\n");
      expect(client.lastTtftMs).toBeGreaterThanOrEqual(25);
    } finally {
      await new Promise<void>((resolve) => server.close(() => resolve()));
    }

    // KV-cache Turn-0 prefix stability + `[GEAR:]` boilerplate summary filtering:
    const ledger = new LiveLedger({ systemPrompt: "System" });
    const img = (seq: number) => ({
      seq,
      ts: 1_000 + seq,
      dataUrl: `data:image/jpeg;base64,AA${String(seq)}=`,
      width: 1280,
      height: 720,
    });
    ledger.appendUser(
      "[GEAR: REFLEX]\nInitial pinned task\nActive plan: Step 1 open browser",
      [img(1)],
      { pinned: true },
    );
    ledger.appendAssistant('open_app "Safari"');
    const pinnedMsgBefore = JSON.stringify(ledger.messages()[1]);

    for (let i = 2; i <= 15; i += 1) {
      ledger.appendUser(
        `[GEAR: REFLEX]\nCheck the red crosshair on the newest screenshot\nActive plan: Step ${String(i)} search item`,
        [img(i)],
      );
      ledger.appendAssistant(`click ${String(i * 10)} 200`);
    }

    ledger.stripImagesForRemote(12, 4);
    expect(JSON.stringify(ledger.messages()[1])).toBe(pinnedMsgBefore);
    expect(ledger.turns[0]?.images).toHaveLength(1);
    expect(ledger.needsPrefill).toBe(false);

    // Force compaction and confirm `[GEAR: REFLEX]` boilerplate didn't crowd out `Active plan:`
    const smallLedger = new LiveLedger({
      systemPrompt: "System",
      params: resolveLiveParams({ contextWindowTokens: 2_200 }),
      reserveOutputTokens: 400,
    });
    for (let i = 1; i <= 14; i += 1) {
      smallLedger.appendUser(
        `[GEAR: REFLEX]\nCheck the red crosshair on the newest screenshot\nTimeline window available: 10:00 - 10:05\nActive plan: Locate Pikachu image #${String(i)}`,
      );
      smallLedger.appendAssistant("click 300 400");
    }
    smallLedger.rolloverIfIdle();
    const wireJson = JSON.stringify(smallLedger.messages());
    expect(wireJson).toContain("Active plan: Locate Pikachu image");
  });

  it("enforces DSL TTL ms units, # preservation in strings, box/arrow overlays, Tier-0 protected-app blocklist, cycle repeat detection, recall_history forms, and unmasked bottom-center diffing", async () => {
    // 1. TTL bare >= 100 is milliseconds, bare < 100 is seconds:
    expect(
      parseLiveCommand("circle 500 500 60 color=sky ttl=3000")?.args.ttlMs,
    ).toBe(3_000);
    expect(
      parseLiveCommand("circle 500 500 60 color=sky ttl=3")?.args.ttlMs,
    ).toBe(3_000);
    expect(
      parseLiveCommand("circle 500 500 60 color=sky ttl=1500ms")?.args.ttlMs,
    ).toBe(1_500);

    // 2. `#` in `type` / `say` / single-quoted strings and multiple contractions:
    expect(parseLiveCommand("type C# item #2")?.args.text).toBe("C# item #2");
    expect(parseLiveCommand("type 'hello # world'")?.args.text).toBe(
      "hello # world",
    );
    expect(parseLiveCommand("say Don't say can't")?.args.text).toBe(
      "Don't say can't",
    );

    // 3. `box` and `arrow` overlays:
    expect(
      parseLiveCommand("box 100 200 300 120 color=gold ttl=2500"),
    ).toMatchObject({
      verb: "box",
      kind: "overlay",
      args: { x: 100, y: 200, w: 300, h: 120, color: "gold", ttlMs: 2_500 },
    });
    expect(parseLiveCommand("arrow 100 100 400 300 color=coral")).toMatchObject(
      {
        verb: "arrow",
        kind: "overlay",
        args: { x1: 100, y1: 100, x2: 400, y2: 300, color: "coral" },
      },
    );

    // Up-left arrow wire seam: rect[0..1] MUST preserve start (x1,y1) while end holds (x2,y2)
    // so macOS OverlayUI and Windows overlay.rs never collapse x2 < x1 / y2 < y1 arrows.
    const sentInk: Array<{ type: string; data: unknown }> = [];
    const exec = new CompanionExecutor({
      transport: {
        isClientConnected: true,
        sendJson(type, data) {
          sentInk.push({ type, data });
          return true;
        },
      },
      getCoordinateSpace: () => "norm1000",
    });
    const upLeftArrow = parseLiveCommand("arrow 800 700 200 100 color=coral");
    expect(upLeftArrow).toBeDefined();
    const arrowFrame: LiveFrame = {
      seq: 1,
      companionSeq: 1,
      frameGen: 1,
      ts: 1_000,
      width: 1000,
      height: 1000,
      jpeg: new Uint8Array([1]),
      activeDisplayRect: [0, 0, 1000, 1000],
    };
    const arrowRes = await exec.execute(
      upLeftArrow!,
      arrowFrame,
      new AbortController().signal,
    );
    expect(arrowRes.ok).toBe(true);
    expect(sentInk[0]).toMatchObject({
      type: "ink.draw",
      data: {
        shape: "arrow",
        rect: [800, 700, 0, 0],
        end: [200, 100],
      },
    });

    // 4. Tier-0 instant command must NEVER bypass PROTECTED_APP_BLOCKLIST or destructive guard:
    expect(
      matchInstantLiveCommand("open system settings", "macos"),
    ).toBeUndefined();
    expect(
      matchInstantLiveCommand("帮我打开系统设置", "macos"),
    ).toBeUndefined();
    expect(
      matchInstantLiveCommand("open safari and delete all files", "macos"),
    ).toBeUndefined();
    expect(matchInstantLiveCommand("打开计算器", "macos")?.command.verb).toBe(
      "open_app",
    );

    // 5. `isExplicitRepeatRequest` avoids false positives on "一下" / "3次构建":
    expect(isExplicitRepeatRequest("点一下搜索框")).toBe(false);
    expect(isExplicitRepeatRequest("查看最近3次构建日志")).toBe(false);
    expect(isExplicitRepeatRequest("再点一次确认")).toBe(true);
    expect(isExplicitRepeatRequest("click twice")).toBe(true);

    // 6. `parseRecallDirective` multi-line, bare, date, and entry range + unified `.sqlite3` filename:
    expect(
      parseRecallDirective("recall_history\nThen inspect result"),
    ).toMatchObject({
      mode: "last_duration",
      lastSeconds: 300,
    });
    expect(parseRecallDirective("recall_history 5m")).toMatchObject({
      mode: "last_duration",
      lastSeconds: 300,
    });
    expect(parseRecallDirective("recall_history last 2d")).toMatchObject({
      mode: "last_duration",
      lastSeconds: 172_800,
    });
    expect(parseRecallDirective("recall_history entries 1..10")).toMatchObject({
      mode: "entries",
      entries: [1, 10],
    });
    expect(
      parseRecallDirective('recall_history 2026-12-25 "皮卡丘"'),
    ).toMatchObject({
      mode: "time_range",
      keyword: "皮卡丘",
    });

    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "skydive-history-db-"));
    tempDirs.push(dir);
    const hist = new LiveHistory({ storagePath: dir });
    hist.recordUserInput("test query", "text");
    hist.close();
    expect(fs.existsSync(path.join(dir, "episodic-timeline.sqlite3"))).toBe(
      true,
    );

    // 7. Bottom-center Dock / chat-composer diffing unmasked when `nativeSelfExcluded: true`:
    const g1 = new Uint8Array(64 * 36);
    const g2 = new Uint8Array(64 * 36);
    for (let c = 30; c < 40; c += 1) {
      g2[32 * 64 + c] = 40;
    }
    expect(computeGridDiffRatio(g1, g2, { nativeSelfExcluded: false })).toBe(0);
    expect(
      computeGridDiffRatio(g1, g2, { nativeSelfExcluded: true }),
    ).toBeGreaterThan(0);
  });

  it("unifies protected-app blocking, normalizes Windows display names without .exe, handles 1-digit-hour & cross-midnight recall, and isolates model-client 400 retry / SSE cancel / visible Fast TTFT", async () => {
    // 1. Unified protected-app blocklist + SafetyGate PROTECTED_APP_NAMES:
    const safetyGate = new SafetyGate();
    for (const protectedTarget of [
      "settings",
      "Windows Settings",
      "系统设置",
      "设置",
      "Control Panel",
      "控制面板",
    ]) {
      expect(isProtectedInstantAppTarget(protectedTarget)).toBe(true);
      expect(
        matchInstantLiveCommand(`open ${protectedTarget}`, "windows"),
      ).toBeUndefined();
      expect(
        matchSpeculativeTier0(`open ${protectedTarget}`, "windows"),
      ).toBeUndefined();
      const filtered = filterSpeculativeActions([
        { verb: "open_app", target: protectedTarget },
      ]);
      expect(filtered.allowed).toHaveLength(0);
      expect(filtered.deferred).toHaveLength(1);

      const verdict = safetyGate.assessSync(
        {
          line: `open ${JSON.stringify(protectedTarget)}`,
          verb: "open",
          category: "acting",
          args: [protectedTarget],
          text: protectedTarget,
        },
        { mode: "drive" },
      );
      expect(verdict?.outcome).toBe("block");
      expect(verdict?.rule).toBe("rule2_protected_app");
    }

    // 2. Windows Tier-0 display names (no .exe) + CompanionExecutor #targetOs alias normalization:
    expect(matchSpeculativeTier0("open chrome", "windows")?.action.target).toBe(
      "Google Chrome",
    );
    expect(matchSpeculativeTier0("open edge", "windows")?.action.target).toBe(
      "Microsoft Edge",
    );
    expect(matchSpeculativeTier0("open vscode", "windows")?.action.target).toBe(
      "Visual Studio Code",
    );
    expect(
      matchSpeculativeTier0("open explorer", "windows")?.action.target,
    ).toBe("Explorer");
    expect(
      matchSpeculativeTier0("open calculator", "windows")?.action.target,
    ).toBe("Calculator");
    expect(
      matchSpeculativeTier0("open notepad", "windows")?.action.target,
    ).toBe("Notepad");
    expect(matchSpeculativeTier0("open paint", "windows")?.action.target).toBe(
      "Paint",
    );
    expect(
      matchSpeculativeTier0("open terminal", "windows")?.action.target,
    ).toBe("Windows Terminal");

    expect(resolveWindowsAppName("calc.exe")).toBe("Calculator");
    expect(resolveWindowsAppName("计算器")).toBe("Calculator");
    expect(resolveWindowsAppName("notepad.exe")).toBe("Notepad");
    expect(resolveWindowsAppName("备忘录")).toBe("Notepad");
    expect(resolveWindowsAppName("mspaint.exe")).toBe("Paint");
    expect(resolveWindowsAppName("画板")).toBe("Paint");
    expect(resolveWindowsAppName("explorer.exe")).toBe("Explorer");
    expect(resolveWindowsAppName("访达")).toBe("Explorer");
    expect(resolveWindowsAppName("chrome.exe")).toBe("Google Chrome");
    expect(resolveWindowsAppName("浏览器")).toBe("Google Chrome");
    expect(resolveWindowsAppName("msedge.exe")).toBe("Microsoft Edge");
    expect(resolveWindowsAppName("code.exe")).toBe("Visual Studio Code");
    expect(resolveWindowsAppName("wt.exe")).toBe("Windows Terminal");
    expect(resolveWindowsAppName("终端")).toBe("Windows Terminal");

    const winSent: Array<{ type: string; data: unknown }> = [];
    const winExec = new CompanionExecutor({
      transport: {
        isClientConnected: true,
        sendJson(type, data) {
          winSent.push({ type, data });
          if (type === "computer.commands") {
            const payload = data as { cmd_id: string };
            queueMicrotask(() => {
              winExec.onCommandResult({
                cmd_id: payload.cmd_id,
                ok: true,
              });
            });
          }
          return true;
        },
      },
      targetOs: "windows",
      enableHostDirectOpen: false,
      postOpenFreshMetaTimeoutMs: 1,
    });
    expect("hasPendingReceipt" in winExec).toBe(false);
    const winOpenRes = await winExec.execute(
      parseLiveCommand('open_app "calc.exe"')!,
      undefined,
      new AbortController().signal,
    );
    // A legacy acknowledgement proves dispatch only.
    expect(winOpenRes).toMatchObject({ ok: false, error: "effect_unknown" });
    const sentCmdMsg = winSent.find((m) => m.type === "computer.commands") as
      | { data: { cmds: Array<{ verb: string; args: unknown[] }> } }
      | undefined;
    expect(sentCmdMsg?.data.cmds[0]).toMatchObject({
      verb: "open",
      args: ["Calculator"],
    });
    winExec.dispose();

    // 3. EpisodicTimelineVault 1-digit hour + cross-midnight recall + history.ts invalid range rejection:
    const t915 = new Date(2026, 3, 19, 9, 15, 0, 0).getTime();
    const refAfterMidnight = new Date(2026, 3, 20, 0, 10, 0, 0).getTime();
    const vault = new EpisodicTimelineVault({
      dbPath: ":memory:",
      now: () => refAfterMidnight,
    });
    vault.recordUserInput("morning standup note", "text", t915);
    const morningRecall = vault.recallWindow({
      start: "2026-04-19T9:00",
      end: "2026-04-19 9:30",
    });
    expect(morningRecall.entries).toHaveLength(1);

    const latePrevDay = new Date(2026, 3, 19, 23, 58, 0, 0).getTime();
    const earlyCurrDay = new Date(2026, 3, 20, 0, 3, 0, 0).getTime();
    vault.recordUserInput("before midnight", "text", latePrevDay);
    vault.recordUserInput("after midnight", "text", earlyCurrDay);
    const crossMidnight = vault.recallWindow({
      start: "23:55",
      end: "00:05",
      nowMs: refAfterMidnight,
    });
    expect(crossMidnight.entries.map((e) => e.summary)).toEqual([
      "[text] before midnight",
      "[text] after midnight",
    ]);
    vault.close();

    expect(parseRecallDirective("recall_history 10:00 25:99")).toBeUndefined();
    expect(
      parseRecallDirective("recall_history 2026-02-30 2026-03-01"),
    ).toBeUndefined();
    expect(
      parseRecallDirective("recall_history 10:00 99:99:99:99"),
    ).toBeUndefined();

    // 4. LiveModelClient: reasoning model effort guard, split Fast/Slow effort cache,
    // non-poisoning 400s, all-gear unit temperature fallback, SSE cancel on early break, and visible-only Fast TTFT:
    const o3Bodies: Array<Record<string, unknown>> = [];
    const o3Client = new LiveModelClient({
      provider: "openai",
      model: "o3-mini",
      baseUrl: "https://api.openai.com/v1",
      apiKey: "sk-test",
      frameDedup: false,
      fetchFn: async (_url, init) => {
        const rawBody = typeof init?.body === "string" ? init.body : "{}";
        o3Bodies.push(JSON.parse(rawBody) as Record<string, unknown>);
        return new Response(
          `data: ${JSON.stringify({ choices: [{ delta: { content: "<think>only hidden</think>" }, finish_reason: "stop" }] })}\n\ndata: [DONE]\n\n`,
          { status: 200, headers: { "content-type": "text/event-stream" } },
        );
      },
    });
    let hiddenOnlyOut = "";
    for await (const d of o3Client.streamFast(
      [{ role: "user", content: "hi" }],
      new AbortController().signal,
    )) {
      hiddenOnlyOut += d;
    }
    expect(o3Bodies[0]?.reasoning_effort).toBeUndefined();
    expect(hiddenOnlyOut).toBe("");
    // Zero visible tokens -> lastTtftMs MUST remain undefined!
    expect(o3Client.lastTtftMs).toBeUndefined();

    // Split Fast/Slow reasoning_effort cache + non-poisoning permanent 400 + Fast unit-temp fallback + early break cancel:
    const reqLog: Array<Record<string, unknown>> = [];
    let failAll400 = true;
    let streamCancelled = false;
    const statefulClient = new LiveModelClient({
      provider: "openai",
      model: "gpt-5.4",
      baseUrl: "https://api.openai.com/v1",
      apiKey: "sk-test",
      frameDedup: false,
      fetchFn: async (_url, init) => {
        const rawBody = typeof init?.body === "string" ? init.body : "{}";
        const body = JSON.parse(rawBody) as Record<string, unknown>;
        reqLog.push(body);
        if (failAll400) {
          return new Response("Bad Request: malformed image payload", {
            status: 400,
          });
        }
        if (body.reasoning_effort === "none") {
          return new Response(
            '{"error":{"message":"Unsupported value: reasoning_effort none"}}',
            { status: 400 },
          );
        }
        if (typeof body.temperature === "number" && body.temperature < 1) {
          return new Response(
            '{"error":{"message":"temperature: Only the default (1) value is supported"}}',
            { status: 400 },
          );
        }
        const stream = new ReadableStream<Uint8Array>({
          start(controller) {
            const enc = new TextEncoder();
            controller.enqueue(
              enc.encode(
                `data: ${JSON.stringify({ choices: [{ delta: { content: 'done "ok"\n' } }] })}\n\n`,
              ),
            );
          },
          cancel() {
            streamCancelled = true;
          },
        });
        return new Response(stream, {
          status: 200,
          headers: { "content-type": "text/event-stream" },
        });
      },
    });

    // Unrelated persistent HTTP 400 must NOT poison session capability Sets:
    await expect(async () => {
      for await (const _d of statefulClient.streamFast(
        [{ role: "user", content: "bad" }],
        new AbortController().signal,
      )) {
        // drain
      }
    }).rejects.toThrow(/HTTP 400/);

    failAll400 = false;
    reqLog.length = 0;

    // Next Fast request STILL starts with reasoning_effort: "none" and temperature < 1 (not poisoned!),
    // retries out of both 400s, succeeds, and early `break` cancels the SSE ReadableStream immediately:
    for await (const chunk of statefulClient.streamFast(
      [{ role: "user", content: "go" }],
      new AbortController().signal,
    )) {
      if (chunk.includes("done")) break;
    }
    expect(reqLog[0]?.reasoning_effort).toBe("none");
    expect(reqLog[reqLog.length - 1]?.reasoning_effort).toBeUndefined();
    expect(reqLog[reqLog.length - 1]?.temperature).toBe(1);
    expect(streamCancelled).toBe(true);

    // Slow gear must STILL send reasoning_effort (Fast "none" rejection did NOT poison Slow!):
    reqLog.length = 0;
    failAll400 = true;
    await expect(
      statefulClient.completeSlow(
        [{ role: "user", content: "check" }],
        new AbortController().signal,
      ),
    ).rejects.toThrow(/HTTP 400/);
    expect(reqLog[0]?.reasoning_effort).toBeDefined();
    expect(reqLog[0]?.temperature).toBe(1);
  });
});
