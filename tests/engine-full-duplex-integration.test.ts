import { randomBytes } from "node:crypto";
import { once } from "node:events";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import {
  BINARY_KIND_JPEG,
  FakeModelAdapter,
  SkydiveControlClient,
  SkydiveEngine,
  type CapturedFrame,
  type DualGearModelDriver,
  type HostToCompanionMessage,
  type ModelAdapter,
  type PlannerTurnInput,
  type SkydiveLogger,
} from "../packages/core/src/index.js";

const tempDirs: string[] = [];

function makeTempDir(prefix: string): string {
  const dir = mkdtempSync(path.join(os.tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

afterEach(() => {
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop();
    if (dir) {
      rmSync(dir, { recursive: true, force: true });
    }
  }
});

interface RecordedLogEntry {
  readonly level: "debug" | "info" | "warn" | "error";
  readonly event: string;
  readonly fields?: Record<string, unknown>;
}

function createRecordingLogger(): {
  readonly logger: SkydiveLogger;
  readonly entries: RecordedLogEntry[];
} {
  const entries: RecordedLogEntry[] = [];
  const logger: SkydiveLogger = {
    debug(event, fields) {
      entries.push({ level: "debug", event, fields });
    },
    info(event, fields) {
      entries.push({ level: "info", event, fields });
    },
    warn(event, fields) {
      entries.push({ level: "warn", event, fields });
    },
    error(event, fields) {
      entries.push({ level: "error", event, fields });
    },
  };
  return { logger, entries };
}

async function connectCompanion(engine: SkydiveEngine): Promise<{
  readonly client: SkydiveControlClient;
  readonly hostMessages: HostToCompanionMessage[];
}> {
  const socketPath = await engine.start();
  const client = new SkydiveControlClient({
    socketPath,
    authToken: engine.authToken,
    capabilities: [
      "mic_control",
      "turn_cancel",
      "speech_hold_v2",
      "speculative_pause",
    ],
  });
  const hostMessages: HostToCompanionMessage[] = [];
  client.on("message", (msg: HostToCompanionMessage) => {
    hostMessages.push(msg);
  });
  await client.connect(true);
  await new Promise((r) => setTimeout(r, 20));
  client.sendJson("permissions.status", {
    screen_recording: "granted",
    accessibility: "granted",
    microphone: "granted",
    relaunch_required: false,
  });
  await new Promise((r) => setTimeout(r, 15));
  return { client, hostMessages };
}

async function sendCompleteFrame(
  engine: SkydiveEngine,
  client: SkydiveControlClient,
  seq: number,
  payload: Uint8Array,
  frontmostBundleId = "com.example.Workspace",
  frontmostApp = "Workspace",
): Promise<void> {
  const frameEvent = once(engine, "frame");
  const now = Date.now();
  client.sendJson("media.frame.meta", {
    seq,
    frame_gen: 1,
    display_id: 1,
    width: 1280,
    height: 720,
    scale: 2,
    active_display_rect: [0, 0, 1280, 720],
    displays: [],
    frontmost_bundle_id: frontmostBundleId,
    frontmost_app: frontmostApp,
    capture_bundle_id: frontmostBundleId,
    capture_pid: 555,
    capture_monotonic_ms: now,
    secure_input: false,
    cursor: { x: 100, y: 100 },
  });
  client.sendBinary(BINARY_KIND_JPEG, now, seq, payload);
  await frameEvent;
}

describe("SkydiveEngine full-duplex & cloud realtime voice integration", () => {
  it("validates voiceCloudProvider setting, triggers voice reconfig, exposes reused key hints, and formats Gemini/OpenAI voice errors", async () => {
    let reusedProvider: "xai" | "openai" | "gemini" | undefined = "gemini";
    let configErrorToReturn: string | undefined = "gemini_missing_api_key";
    const resolvedProviders: string[] = [];

    const engine = new SkydiveEngine({
      awaitCommandResults: false,
      settings: { mode: "dry-run", provider: "fake", voiceMode: "off" },
      getReusedVoiceKeyProvider: () => reusedProvider,
      voiceConfigResolver: (settings) => {
        resolvedProviders.push(`${settings.voiceMode}:${settings.voiceCloudProvider}`);
        return {
          voiceMode: settings.voiceMode,
          handsFree: settings.voiceMode === "xai-live",
          ...(settings.voiceMode === "xai-live" && configErrorToReturn
            ? { configError: configErrorToReturn }
            : {}),
        };
      },
    });

    const { client, hostMessages } = await connectCompanion(engine);
    try {
      expect(engine.getSettingsState().voiceCloudProvider).toBe("auto");

      const findControl = (id: string) =>
        engine
          .getSettings()
          .flatMap((section) => section.controls)
          .find((ctrl) => ctrl.id === id);

      const voiceModeCtrlOff = findControl("voiceMode");
      const xaiLiveChoice = voiceModeCtrlOff?.choices?.find(
        (c) => c.value === "xai-live",
      );
      expect(xaiLiveChoice?.label).toBe(
        "Cloud Realtime (xAI / GPT-Live / Gemini)",
      );

      const cloudProviderOff = findControl("voiceCloudProvider");
      expect(cloudProviderOff?.enabled).toBe(false);
      expect(cloudProviderOff?.choices?.map((c) => c.value)).toEqual([
        "auto",
        "xai",
        "openai",
        "gemini",
      ]);

      // Reject unknown voiceCloudProvider values.
      const invalidRes = engine.updateSetting("voiceCloudProvider", "unknown");
      expect(invalidRes.ok).toBe(false);
      expect(invalidRes.error).toContain("Invalid voiceCloudProvider");

      // Switch to xai-live and verify voiceCloudProvider becomes enabled and Gemini hint renders.
      const modeRes = engine.updateSetting("voiceMode", "xai-live");
      expect(modeRes.ok).toBe(true);
      expect(findControl("voiceCloudProvider")?.enabled).toBe(true);
      expect(findControl("voiceMode")?.hint).toContain(
        "[Reusing Linger Voice Key]",
      );
      expect(findControl("voiceMode")?.hint).toContain("Google Gemini");

      // Verify reused OpenAI and xAI hints as well.
      reusedProvider = "openai";
      expect(findControl("voiceMode")?.hint).toContain("OpenAI");
      reusedProvider = "xai";
      expect(findControl("voiceMode")?.hint).toContain("xAI");

      // Changing voiceCloudProvider triggers voiceConfigResolver reconfiguration and surfaces Gemini error label.
      const beforeReconfigCount = resolvedProviders.length;
      const updateGemini = engine.updateSetting("voiceCloudProvider", "gemini");
      expect(updateGemini.ok).toBe(true);
      expect(engine.getSettingsState().voiceCloudProvider).toBe("gemini");

      await vi.waitFor(() => {
        expect(resolvedProviders.length).toBeGreaterThan(beforeReconfigCount);
      });
      expect(resolvedProviders.at(-1)).toBe("xai-live:gemini");

      await vi.waitFor(() => {
        expect(
          hostMessages.some(
            (m) =>
              m.type === "computer.label.updated" &&
              m.data.state === "error" &&
              m.data.label.includes("Google Gemini"),
          ),
        ).toBe(true);
      });

      // Switch to OpenAI with openai_missing_api_key and verify OpenAI error label surfaces.
      configErrorToReturn = "openai_missing_api_key";
      const updateOpenAi = engine.updateSetting("voiceCloudProvider", "openai");
      expect(updateOpenAi.ok).toBe(true);
      expect(engine.getSettingsState().voiceCloudProvider).toBe("openai");

      await vi.waitFor(() => {
        expect(
          hostMessages.some(
            (m) =>
              m.type === "computer.label.updated" &&
              m.data.state === "error" &&
              m.data.label.includes("OpenAI"),
          ),
        ).toBe(true);
      });
    } finally {
      await client.close();
      await engine.stop("shutdown");
    }
  });

  it("deduplicates frames, records thinking-phase motion samples, and recovers encrypted episodic vault digest across engine restart", async () => {
    const tmpDir = makeTempDir("skydive-engine-vault-");
    const vaultPath = path.join(tmpDir, "timeline.sqlite3");
    const vaultKey = randomBytes(32);
    const { logger, entries } = createRecordingLogger();

    let releaseThinking: (() => void) | undefined;
    let thinkingStartedResolve: (() => void) | undefined;
    const thinkingStarted = new Promise<void>((resolve) => {
      thinkingStartedResolve = resolve;
    });

    const slowAdapter: ModelAdapter = {
      id: "slow-thinking-fake",
      provider: "fake",
      model: "fake-v1",
      supportsVision: true,
      async *planStream() {
        thinkingStartedResolve?.();
        await new Promise<void>((resolve) => {
          releaseThinking = resolve;
        });
        yield 'say "Saved project milestone alpha-9821"\n';
        yield 'done "Milestone alpha-9821 recorded"\n';
      },
    };

    const engine1 = new SkydiveEngine({
      awaitCommandResults: false,
      logger,
      targetOs: "macos",
      episodicVaultPath: vaultPath,
      episodicVaultKey: vaultKey,
      settings: { mode: "dry-run", provider: "fake" },
      modelAdapter: slowAdapter,
    });

    const { client } = await connectCompanion(engine1);
    try {
      const staticBytes = new Uint8Array([0xff, 0xd8, 1, 2, 3, 4, 5, 6]);
      await sendCompleteFrame(engine1, client, 1, staticBytes);
      const afterFirst = engine1.getFullDuplexRuntimeSnapshot();
      expect(afterFirst.targetOs).toBe("macos");
      expect(afterFirst.vaultEnabled).toBe(true);
      expect(afterFirst.framesIngested).toBe(1);
      expect(afterFirst.framesDeduped).toBe(0);
      expect(afterFirst.vaultRecordCount).toBe(1);

      // Identical JPEG payload on seq 2 must be deduplicated without adding a duplicate vault blob entry.
      await sendCompleteFrame(engine1, client, 2, staticBytes);
      const afterDedup = engine1.getFullDuplexRuntimeSnapshot();
      expect(afterDedup.framesIngested).toBe(2);
      expect(afterDedup.framesDeduped).toBe(1);
      expect(afterDedup.vaultRecordCount).toBe(1);

      // Start a turn and push two distinct frames while the planner is thinking.
      const turnPromise = engine1.runTurn(
        "Remember project codename Cobalt-741",
        { requiresVision: false },
      );
      await thinkingStarted;

      await sendCompleteFrame(
        engine1,
        client,
        3,
        new Uint8Array([0xff, 0xd8, 10, 20, 30, 40]),
      );
      await sendCompleteFrame(
        engine1,
        client,
        4,
        new Uint8Array([0xff, 0xd8, 50, 60, 70, 80]),
      );

      releaseThinking?.();
      const turnRes = await turnPromise;
      expect(turnRes.ok).toBe(true);

      const snap1 = engine1.getFullDuplexRuntimeSnapshot();
      expect(snap1.framesIngested).toBe(4);
      expect(snap1.framesDeduped).toBe(1);
      expect(snap1.motionSamplesRecorded).toBeGreaterThanOrEqual(2);
      expect(snap1.vaultRecordCount).toBeGreaterThanOrEqual(5);
      expect(snap1.prefixLedgerMessages).toBeGreaterThanOrEqual(3);

      const finishedLog = entries.find(
        (e) => e.event === "skydive.turn_finished",
      );
      expect(finishedLog?.fields?.full_duplex).toMatchObject({
        targetOs: "macos",
        framesIngested: 4,
        framesDeduped: 1,
        vaultEnabled: true,
      });
    } finally {
      await client.close();
      await engine1.stop("shutdown");
    }

    // Verify encrypted SQLite file on disk never stores plaintext user text.
    const rawDiskBytes = readFileSync(vaultPath);
    expect(rawDiskBytes.includes(Buffer.from("Cobalt-741"))).toBe(false);
    expect(rawDiskBytes.includes(Buffer.from("alpha-9821"))).toBe(false);

    // Wrong key must fail closed with AES-256-GCM authentication failure.
    expect(
      () =>
        new SkydiveEngine({
          episodicVaultPath: vaultPath,
          episodicVaultKey: randomBytes(32),
        }),
    ).toThrow(/authenticate|INVALID_TIMELINE_KEY/i);

    // Restart with a fresh SkydiveEngine pointing at the same sqlite file + key.
    const seenInputs: PlannerTurnInput[] = [];
    const engine2 = new SkydiveEngine({
      awaitCommandResults: false,
      targetOs: "macos",
      episodicVaultPath: vaultPath,
      episodicVaultKey: vaultKey,
      settings: { mode: "dry-run", provider: "fake" },
      modelAdapter: new FakeModelAdapter({
        scriptedLines: (input) => {
          seenInputs.push(input);
          return ['done "Recovered"'];
        },
      }),
    });

    try {
      const bootSnap = engine2.getFullDuplexRuntimeSnapshot();
      expect(bootSnap.vaultEnabled).toBe(true);
      expect(bootSnap.vaultRecordCount).toBeGreaterThanOrEqual(5);
      // Startup digest is restored into PrefixLedger (system + pinned user/assistant).
      expect(bootSnap.prefixLedgerMessages).toBeGreaterThanOrEqual(3);

      const turn2 = await engine2.runTurn("Continue working on the milestone", {
        requiresVision: false,
      });
      expect(turn2.ok).toBe(true);
      expect(seenInputs[0]?.sessionContext).toContain("Cobalt-741");
      expect(seenInputs[0]?.sessionContext).toContain("alpha-9821");
    } finally {
      await engine2.stop("shutdown");
    }
  });

  it("locks onset frame anchor on speech onset and runs speculative partial controller on partial transcripts", async () => {
    const { logger, entries } = createRecordingLogger();
    const seenInputs: PlannerTurnInput[] = [];

    const engine = new SkydiveEngine({
      awaitCommandResults: false,
      logger,
      settings: {
        mode: "dry-run",
        provider: "fake",
        speculativeVoicePrefetch: true,
      },
      modelAdapter: new FakeModelAdapter({
        scriptedLines: (input) => {
          seenInputs.push(input);
          return ['done "Anchored"'];
        },
      }),
    });

    const { client } = await connectCompanion(engine);
    try {
      await sendCompleteFrame(
        engine,
        client,
        10,
        new Uint8Array([0xff, 0xd8, 10, 11, 12]),
      );

      // Companion reports voice speech onset -> locks seq#10.
      client.sendJson("voice.speech_onset", { seq: 1 });
      await vi.waitFor(() => {
        expect(
          engine.getFullDuplexRuntimeSnapshot().onsetAnchorsLocked,
        ).toBe(1);
      });
      expect(
        entries.some(
          (e) =>
            e.event === "skydive.full_duplex.onset_anchored" &&
            e.fields?.anchor_frame_seq === 10,
        ),
      ).toBe(true);

      // Partial transcript via speculative pause triggers SpeculativePartialController.
      client.sendJson("voice.speculative_pause", {
        seq: 1,
        pause_ms: 400,
        partial_text: "open calculator",
      });
      await vi.waitFor(() => {
        expect(
          engine.getFullDuplexRuntimeSnapshot().speculativePrefetches,
        ).toBe(1);
      });
      expect(
        entries.some(
          (e) =>
            e.event === "skydive.full_duplex.speculative" &&
            e.fields?.action_verb === "open_app",
        ),
      ).toBe(true);

      // Destructive partial must be blocked and must NOT increment speculativePrefetches.
      client.sendJson("voice.speculative_pause", {
        seq: 2,
        pause_ms: 400,
        partial_text: "delete all my files",
      });
      await vi.waitFor(() => {
        expect(
          entries.some(
            (e) =>
              e.event === "skydive.full_duplex.speculative" &&
              e.fields?.status === "blocked_destructive",
          ),
        ).toBe(true);
      });
      expect(engine.getFullDuplexRuntimeSnapshot().speculativePrefetches).toBe(
        1,
      );

      // Even after a newer frame arrives, the finalized turn receives the onset anchor seq#10.
      await sendCompleteFrame(
        engine,
        client,
        11,
        new Uint8Array([0xff, 0xd8, 99, 98, 97]),
      );
      const res = await engine.runTurn("Click that button", {
        requiresVision: false,
      });
      expect(res.ok).toBe(true);
      expect(seenInputs[0]?.sessionContext).toContain(
        "[speech_onset_frame=seq#10]",
      );
    } finally {
      await client.close();
      await engine.stop("shutdown");
    }
  });

  it("evaluates proactive watch with zero-pollution noop and cleanupWatchState resolution", async () => {
    const { logger, entries } = createRecordingLogger();
    let clockMs = 10_000;
    let watchStep = 0;

    const watchDriver: DualGearModelDriver = {
      async *streamReflex() {
        watchStep += 1;
        if (watchStep === 1) {
          yield "noop\n";
          return;
        }
        yield 'say "Build finished!"\n';
      },
      async evaluateArbiter() {
        return {
          content: JSON.stringify({
            resolved: ["watch build"],
            active: ["watch deploy"],
            keepWatching: true,
          }),
        };
      },
    };

    const engine = new SkydiveEngine({
      awaitCommandResults: false,
      logger,
      dualGearDriver: watchDriver,
      nowMs: () => clockMs,
      settings: { mode: "dry-run", provider: "fake" },
    });

    try {
      const ledgerBefore =
        engine.getFullDuplexRuntimeSnapshot().prefixLedgerMessages;
      const frame1: CapturedFrame = {
        seq: 1,
        bytes: new Uint8Array([1, 2, 3]),
        width: 1280,
        height: 720,
        timestampMs: clockMs,
        mimeType: "image/jpeg",
      };

      // Step 1: noop probe -> zero ledger pollution.
      const noopRes = await engine.evaluateProactiveWatch({
        frame: frame1,
        diffRatio: 0.25,
        activeWatches: ["watch build", "watch deploy"],
      });
      expect(noopRes.triggered).toBe(true);
      expect(noopRes.acted).toBe(false);
      expect(noopRes.committedToMemory).toBe(false);
      expect(
        engine.getFullDuplexRuntimeSnapshot().prefixLedgerMessages,
      ).toBe(ledgerBefore);
      expect(engine.getFullDuplexRuntimeSnapshot().proactiveWatchChecks).toBe(
        1,
      );

      // Step 2: advance clock past minIntervalMs, alert fires and resolves only "watch build".
      clockMs += 2_000;
      const frame2: CapturedFrame = {
        seq: 2,
        bytes: new Uint8Array([4, 5, 6]),
        width: 1280,
        height: 720,
        timestampMs: clockMs,
        mimeType: "image/jpeg",
      };
      const alertRes = await engine.evaluateProactiveWatch({
        frame: frame2,
        diffRatio: 0.5,
      });
      expect(alertRes.triggered).toBe(true);
      expect(alertRes.acted).toBe(true);
      expect(alertRes.committedToMemory).toBe(true);
      expect(alertRes.spokenSummary).toBe("Build finished!");
      expect(alertRes.watchPatch).toEqual({
        resolved: ["watch build"],
        active: ["watch deploy"],
        keepWatching: true,
      });
      expect(engine.getFullDuplexRuntimeSnapshot().proactiveWatchChecks).toBe(
        2,
      );
      expect(
        entries.filter((e) => e.event === "skydive.full_duplex.watch_evaluated")
          .length,
      ).toBe(2);
    } finally {
      await engine.stop("shutdown");
    }
  });

  it("automatically switches to fallback adapter via FailoverModelAdapter on transient primary failure", async () => {
    const { logger, entries } = createRecordingLogger();

    const failingPrimary: ModelAdapter = {
      id: "primary-unstable",
      provider: "openai",
      model: "gpt-primary",
      supportsVision: true,
      // eslint-disable-next-line require-yield
      async *planStream() {
        const err = Object.assign(new Error("503 Service Unavailable"), {
          status: 503,
        });
        throw err;
      },
    };

    const fallbackAdapter = new FakeModelAdapter({
      model: "fallback-reliable",
      scriptedLines: ['say "Fallback succeeded"', 'done "Recovered via fallback"'],
    });

    const engine = new SkydiveEngine({
      awaitCommandResults: false,
      logger,
      settings: { mode: "dry-run", provider: "fake" },
      modelAdapter: failingPrimary,
      fallbackModelAdapters: [fallbackAdapter],
    });

    try {
      const result = await engine.runTurn("Check deployment status", {
        requiresVision: false,
      });
      expect(result.ok).toBe(true);
      expect(result.doneSummary).toBe("Recovered via fallback");
      expect(engine.getFullDuplexRuntimeSnapshot().failoverSwitches).toBe(1);
      expect(
        entries.some(
          (e) =>
            e.event === "skydive.full_duplex.failover" &&
            e.fields?.from === "primary-unstable",
        ),
      ).toBe(true);
    } finally {
      await engine.stop("shutdown");
    }
  });

  it("executes real DualGearCoordinator turn through SkydiveEngine.runTurn when enableDualGearInMainLoop is enabled", async () => {
    const { logger, entries } = createRecordingLogger();
    let reflexCalls = 0;

    const dualGearDriver: DualGearModelDriver = {
      async *streamReflex() {
        reflexCalls += 1;
        yield "move 320 240\n";
        yield "click 320 240\n";
        yield 'say "Clicked the submit button"\n';
        yield 'done "Dual gear submit complete"\n';
      },
      async evaluateArbiter() {
        return {
          content: JSON.stringify({
            verdict: "complete",
            utterance: "Dual gear submit complete",
            milestones: ["clicked submit"],
          }),
        };
      },
    };

    const engine = new SkydiveEngine({
      awaitCommandResults: false,
      logger,
      targetOs: "windows",
      settings: { mode: "dry-run", provider: "fake" },
      dualGearDriver,
      enableDualGearInMainLoop: true,
    });

    try {
      const result = await engine.runTurn("Click the submit button", {
        requiresVision: false,
      });
      expect(result.ok).toBe(true);
      expect(reflexCalls).toBe(1);
      expect(result.doneSummary).toBe("Dual gear submit complete");
      expect(result.records.length).toBeGreaterThanOrEqual(2);
      expect(result.records.some((r) => r.command.verb === "click")).toBe(true);

      const snap = engine.getFullDuplexRuntimeSnapshot();
      expect(snap.targetOs).toBe("windows");
      expect(snap.dualGearTurns).toBe(1);
      expect(snap.prefixLedgerMessages).toBeGreaterThanOrEqual(3);

      const finishedLog = entries.find(
        (e) => e.event === "skydive.turn_finished",
      );
      expect(finishedLog?.fields?.full_duplex).toMatchObject({
        targetOs: "windows",
        dualGearTurns: 1,
      });
    } finally {
      await engine.stop("shutdown");
    }
  });

  it("allows trusted host settings updates during secure_input privacy hold while keeping untrusted updates locked", async () => {
    const storagePath = path.join(
      makeTempDir("skydive-trusted-settings-"),
      "acct",
    );
    const engine = new SkydiveEngine({
      storagePath,
      awaitCommandResults: false,
      settings: { mode: "drive", provider: "fake", voiceMode: "off" },
    });
    const { client, hostMessages } = await connectCompanion(engine);
    try {
      client.sendJson("computer.input.nack", {
        reason: "secure_input",
        held_released: [],
      });
      await vi.waitFor(() => {
        expect(engine.updateSetting("voiceMode", "local-live").ok).toBe(false);
      });

      const trusted = engine.updateSetting("voiceMode", "local-live", {
        fromTrustedHost: true,
      });
      expect(trusted.ok).toBe(true);
      expect(engine.getSettingsState().voiceMode).toBe("local-live");
      await vi.waitFor(() => {
        expect(
          hostMessages.some(
            (m) =>
              m.type === "computer.commands" &&
              m.data.cmds.some((c) => c.verb === "inspect"),
          ),
        ).toBe(true);
      });
    } finally {
      await client.close();
      await engine.stop("shutdown");
    }
  });

  it("passes full-duplex fast-gear tuning into PlannerLoop and attaches lease_epoch on DualGear drive commands", async () => {
    const seenInputs: PlannerTurnInput[] = [];
    const plannerEngine = new SkydiveEngine({
      awaitCommandResults: false,
      settings: { mode: "dry-run", provider: "fake" },
      tuning: {
        actionMaxTokens: 768,
        reflexEnableThinking: false,
        reflexReasoningEffort: "none",
      },
      modelAdapter: new FakeModelAdapter({
        scriptedLines: (input) => {
          seenInputs.push(input);
          return ['done "Fast tuned"'];
        },
      }),
    });
    try {
      const res = await plannerEngine.runTurn("Ping", {
        requiresVision: false,
      });
      expect(res.ok).toBe(true);
      expect(seenInputs[0]?.maxOutputTokens).toBe(768);
      expect(seenInputs[0]?.enableThinking).toBe(false);
      expect(seenInputs[0]?.reasoningEffort).toBe("none");
    } finally {
      await plannerEngine.stop("shutdown");
    }

    const dualGearEngine = new SkydiveEngine({
      awaitCommandResults: false,
      settings: { mode: "drive", provider: "fake" },
      enableDualGearInMainLoop: true,
      dualGearDriver: {
        async *streamReflex() {
          yield 'open_app "Calculator"\n';
          yield 'done "Opened"\n';
        },
        async evaluateArbiter() {
          return {
            content: JSON.stringify({
              verdict: "complete",
              utterance: "Opened",
              milestones: ["open"],
            }),
          };
        },
      },
    });
    const { client, hostMessages } = await connectCompanion(dualGearEngine);
    try {
      const res = await dualGearEngine.runTurn("Open Calculator", {
        requiresVision: false,
      });
      expect(res.ok).toBe(true);
      await vi.waitFor(() => {
        expect(
          hostMessages.some(
            (m) =>
              m.type === "computer.commands" &&
              m.data.cmds.some((c) => c.verb === "open"),
          ),
        ).toBe(true);
      });
      const sentCmd = hostMessages.find(
        (m) =>
          m.type === "computer.commands" &&
          m.data.cmds.some((c) => c.verb === "open"),
      );
      expect(sentCmd?.type).toBe("computer.commands");
      if (sentCmd?.type === "computer.commands") {
        expect(typeof sentCmd.data.lease_epoch).toBe("number");
        expect(sentCmd.data.coordinate_space).toBeDefined();
        expect(typeof sentCmd.data.frame_seq).toBe("number");
        expect(typeof sentCmd.data.frame_gen).toBe("number");
      }
    } finally {
      await client.close();
      await dualGearEngine.stop("shutdown");
    }
  });
});
