import { EventEmitter } from "node:events";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import {
  EpisodicTimelineVault,
  FullDuplexSessionOrchestrator,
  GeminiLiveVoiceProvider,
  createRealtimeVoiceProvider,
  int16ToBytesLE,
  type CapturedFrame,
  type ChatWireMessage,
  type DualGearActionExecutor,
  type DualGearLedgerMessage,
  type DualGearModelDriver,
  type GeminiLiveSocket,
  type ReflexCommand,
  type ScreenObservation,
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

function makeFrame(
  seq: number,
  timestampMs: number,
  payload = `frame-bytes-${String(seq)}`,
  lumaFill?: number,
): CapturedFrame {
  const bytes = new TextEncoder().encode(payload);
  const lumaGrid =
    lumaFill !== undefined ? new Uint8Array(64 * 36).fill(lumaFill) : undefined;
  return {
    seq,
    bytes,
    width: 1280,
    height: 720,
    timestampMs,
    mimeType: "image/jpeg",
    ...(lumaGrid ? { lumaGrid } : {}),
  };
}

class MockGeminiSocket extends EventEmitter implements GeminiLiveSocket {
  isOpen = true;
  readonly sentJson: Record<string, unknown>[] = [];

  sendText(data: string): void {
    if (!this.isOpen) throw new Error("socket_closed");
    this.sentJson.push(JSON.parse(data) as Record<string, unknown>);
  }

  emitServerJson(payload: Record<string, unknown>): void {
    this.emit("text", JSON.stringify(payload));
  }

  async close(code = 1000): Promise<void> {
    this.isOpen = false;
    this.emit("close", { code });
  }

  abort(): void {
    this.isOpen = false;
  }
}

function makeTestExecutor(
  executedCommands: ReflexCommand[],
  observeFn?: () => ScreenObservation,
): DualGearActionExecutor {
  return {
    execute: async (command) => {
      executedCommands.push(command);
      return { ok: true };
    },
    releaseHeldInputs: () => {},
    observe: async () =>
      observeFn
        ? observeFn()
        : {
            text: "Active window: Workspace",
          },
  };
}

describe("FullDuplexSessionOrchestrator end-to-end integration", () => {
  it("1. restores prior encrypted EpisodicTimelineVault digest into PrefixLedger on cold start", () => {
    const dir = makeTempDir("skydive-fd-restore-");
    const dbPath = path.join(dir, "timeline.sqlite3");

    const priorVault = new EpisodicTimelineVault({ dbPath });
    priorVault.recordUserInput(
      "Draft the Q4 engineering review in Notes",
      "voice",
      10_000,
    );
    priorVault.recordAssistantReply(
      "Created the Q4 engineering review outline in Notes.",
      10_500,
    );
    priorVault.close();

    // Confirm AES-256-GCM encryption at rest: raw disk file contains zero plaintext.
    const rawDiskBytes = readFileSync(dbPath);
    expect(rawDiskBytes.includes("Q4 engineering review")).toBe(false);

    const executed: ReflexCommand[] = [];
    const driver: DualGearModelDriver = {
      async *streamReflex() {
        yield 'say "Ready"\n';
      },
      async evaluateArbiter() {
        return {
          content: JSON.stringify({ verdict: "complete", milestones: [] }),
        };
      },
    };

    const orchestrator = new FullDuplexSessionOrchestrator({
      targetOs: "macos",
      coordSpace: "pixel",
      provider: "local-vllm",
      driver,
      executor: makeTestExecutor(executed),
      vaultOptions: { dbPath },
    });

    try {
      expect(orchestrator.restoredStartupDigest).toContain(
        "Draft the Q4 engineering review in Notes",
      );
      expect(orchestrator.restoredStartupDigest).toContain(
        "Created the Q4 engineering review outline in Notes.",
      );

      const messages = orchestrator.ledger.buildMessages();
      expect(messages[0]?.role).toBe("system");
      const sysContent = messages[0]?.content;
      expect(typeof sysContent).toBe("string");
      if (typeof sysContent === "string") {
        expect(sysContent).toContain("Target Operating System: macOS");
        expect(sysContent.toLowerCase()).not.toContain("android");
      }

      // Restored digest injected as strict alternating user + assistant pair.
      expect(messages[1]?.role).toBe("user");
      const digestContent = messages[1]?.content;
      expect(typeof digestContent).toBe("string");
      if (typeof digestContent === "string") {
        expect(digestContent).toContain(
          "Draft the Q4 engineering review in Notes",
        );
      }
      expect(messages[2]?.role).toBe("assistant");
      expect(orchestrator.ledger.stats().keptTurns).toBe(2);
    } finally {
      orchestrator.close();
    }
  });

  it("2. locks speech-onset anchorFrameSeq across newer frames and prefixes finalized goal with [speech_onset_frame=seq#N]", async () => {
    const executed: ReflexCommand[] = [];
    const seenReflexPrompts: string[] = [];

    const driver: DualGearModelDriver = {
      async *streamReflex(messages) {
        const last = messages[messages.length - 1];
        if (last) seenReflexPrompts.push(last.text);
        yield 'say "Clicked anchored target"\n';
      },
      async evaluateArbiter() {
        return {
          content: JSON.stringify({ verdict: "complete", milestones: [] }),
        };
      },
    };

    const orchestrator = new FullDuplexSessionOrchestrator({
      targetOs: "macos",
      driver,
      executor: makeTestExecutor(executed),
    });

    try {
      orchestrator.onFrameCaptured(makeFrame(10, 1_000));
      orchestrator.onFrameCaptured(makeFrame(11, 1_200));

      const locked = orchestrator.onSpeechOnset(1_260);
      expect(locked?.anchorFrameSeq).toBe(11);
      expect(locked?.annotation).toBe("[speech_onset_frame=seq#11]");
      expect(orchestrator.stats().speculativeSoftPaused).toBe(true);

      // 3 newer frames arrive while user is still speaking — anchor MUST stay locked on seq#11.
      orchestrator.onFrameCaptured(makeFrame(12, 1_400));
      orchestrator.onFrameCaptured(makeFrame(13, 1_600));
      orchestrator.onFrameCaptured(makeFrame(14, 1_800));
      expect(
        orchestrator.onsetTracker.peekCurrentAnchor()?.anchorFrameSeq,
      ).toBe(11);

      const result = await orchestrator.submitGoal("Click that blue button");
      expect(result.status).toBe("complete");
      expect(result.onsetAnchor?.anchorFrameSeq).toBe(11);
      expect(result.anchoredGoal).toBe(
        "[speech_onset_frame=seq#11] Click that blue button",
      );
      expect(seenReflexPrompts[0]).toContain(
        "[speech_onset_frame=seq#11] Click that blue button",
      );
      // Anchor is consumed once and cleared for subsequent goals.
      expect(orchestrator.onsetTracker.peekCurrentAnchor()).toBeUndefined();
    } finally {
      orchestrator.close();
    }
  });

  it("3. executes reversible Tier-0 partial opens on macOS/Windows and blocks destructive partial utterances", async () => {
    const macExecuted: ReflexCommand[] = [];
    const winExecuted: ReflexCommand[] = [];
    const noopDriver: DualGearModelDriver = {
      async *streamReflex() {
        yield "noop\n";
      },
      async evaluateArbiter() {
        return {
          content: JSON.stringify({ verdict: "complete", milestones: [] }),
        };
      },
    };

    const macOrch = new FullDuplexSessionOrchestrator({
      targetOs: "macos",
      driver: noopDriver,
      executor: makeTestExecutor(macExecuted),
    });
    const winOrch = new FullDuplexSessionOrchestrator({
      targetOs: "windows",
      driver: noopDriver,
      executor: makeTestExecutor(winExecuted),
    });

    try {
      const macOpen = await macOrch.onPartialSpeech("open safari");
      expect(macOpen.status).toBe("executed_tier0");
      expect(macOpen.action).toEqual({
        verb: "open_app",
        target: "Safari",
        args: ["Safari"],
      });
      expect(macExecuted).toHaveLength(1);
      expect(macExecuted[0]?.verb).toBe("open_app");
      expect(macExecuted[0]?.text).toBe("Safari");

      const winOpen = await winOrch.onPartialSpeech("open file explorer");
      expect(winOpen.status).toBe("executed_tier0");
      expect(winOpen.action).toEqual({
        verb: "open_app",
        target: "explorer.exe",
        args: ["explorer.exe"],
      });
      expect(winExecuted).toHaveLength(1);
      expect(winExecuted[0]?.verb).toBe("open_app");
      expect(winExecuted[0]?.text).toBe("explorer.exe");

      // Destructive partials MUST be blocked with zero dispatches.
      const d1 = await macOrch.onPartialSpeech("delete all files in desktop");
      const d2 = await macOrch.onPartialSpeech("发送这封邮件");
      const d3 = await winOrch.onPartialSpeech("quit chrome immediately");
      expect(d1.status).toBe("blocked_destructive");
      expect(d2.status).toBe("blocked_destructive");
      expect(d3.status).toBe("blocked_destructive");
      expect(macExecuted).toHaveLength(1);
      expect(winExecuted).toHaveLength(1);
    } finally {
      macOrch.close();
      winOrch.close();
    }
  });

  it("4. runs full Reflex -> Arbiter -> timeline probe (decrypting archived frame) -> complete with auto-delivered say utterance", async () => {
    const executed: ReflexCommand[] = [];
    const replies: string[] = [];
    const arbiterMessagesLog: Array<readonly DualGearLedgerMessage[]> = [];
    let arbiterCallIndex = 0;

    const archivedPayload = "ENCRYPTED_INVOICE_FRAME_SEQ_7_INV-2026-8842";
    const expectedBase64 = Buffer.from(archivedPayload, "utf8").toString(
      "base64",
    );

    const driver: DualGearModelDriver = {
      async *streamReflex() {
        yield 'hand_off "Need earlier frame from timeline vault"\n';
      },
      async evaluateArbiter(messages) {
        arbiterCallIndex += 1;
        arbiterMessagesLog.push(messages);
        if (arbiterCallIndex === 1) {
          return {
            content: JSON.stringify({
              verdict: "probe",
              milestones: ["Recall archived invoice frame seq#7"],
              probe: {
                kind: "timeline",
                seqRange: [7, 7],
                maxImages: 1,
              },
            }),
          };
        }
        return {
          content: JSON.stringify({
            verdict: "complete",
            milestones: ["Verified invoice ID from recalled frame"],
            utterance: "The invoice number was INV-2026-8842.",
          }),
        };
      },
    };

    const orchestrator = new FullDuplexSessionOrchestrator({
      targetOs: "macos",
      driver,
      executor: makeTestExecutor(executed),
      sink: {
        onAssistantReply: (text) => {
          replies.push(text);
        },
      },
    });

    try {
      const rec = orchestrator.onFrameCaptured(
        makeFrame(7, 50_000, archivedPayload),
        undefined,
        "invoice-screen",
      );
      expect(rec.redacted).toBe(false);
      expect(rec.byteCount).toBe(archivedPayload.length);

      const result = await orchestrator.submitGoal(
        "What invoice number was shown earlier?",
      );

      expect(result.status).toBe("complete");
      expect(result.arbiterCalls).toBe(2);
      expect(result.probeRounds).toBe(1);
      expect(result.utterance).toBe("The invoice number was INV-2026-8842.");

      // Verify Arbiter turn 2 received the decrypted base64 image from EpisodicTimelineVault!
      const turn2LastMsg = arbiterMessagesLog[1]?.at(-1);
      expect(turn2LastMsg?.text).toContain("Probe result (timeline)");
      expect(turn2LastMsg?.images).toHaveLength(1);
      expect(turn2LastMsg?.images?.[0]?.base64Data).toBe(expectedBase64);

      // Verify utterance was auto-delivered via `say` command and event sink.
      const sayCmd = executed.find((cmd) => cmd.verb === "say");
      expect(sayCmd?.text).toBe("The invoice number was INV-2026-8842.");
      expect(replies).toContain("The invoice number was INV-2026-8842.");
    } finally {
      orchestrator.close();
    }
  });

  it("5. keeps PrefixLedger untouched on idle proactive noop and preserves outer watches on real alert watchPatch", async () => {
    let nowMs = 10_000;
    const executed: ReflexCommand[] = [];
    const replies: string[] = [];
    let probeCallCount = 0;
    const ephemeralViewsSeen: Array<readonly ChatWireMessage[]> = [];

    const driver: DualGearModelDriver = {
      async *streamReflex() {
        yield "noop\n";
      },
      async evaluateArbiter() {
        return {
          content: JSON.stringify({
            resolved: ["watch build finish"],
            active: ["watch production deploy"],
            keepWatching: true,
          }),
        };
      },
    };

    const orchestrator = new FullDuplexSessionOrchestrator({
      targetOs: "macos",
      provider: "local-vllm",
      driver,
      executor: makeTestExecutor(executed),
      nowMs: () => nowMs,
      watchPostActionCooldownMs: 200,
      watchMinIntervalMs: 200,
      watchMinChangeRatio: 0.03,
      runWatchProbe: async (_frame, _activeWatches, ephemeralMessages) => {
        probeCallCount += 1;
        ephemeralViewsSeen.push(ephemeralMessages);
        if (probeCallCount === 1) {
          return { commands: [{ verb: "noop" }] };
        }
        return {
          commands: [{ verb: "say", text: "Build finished with 0 errors." }],
        };
      },
      sink: {
        onAssistantReply: (text) => {
          replies.push(text);
        },
      },
    });

    try {
      expect(orchestrator.providerProfile.allowProactiveWatchByDefault).toBe(
        true,
      );
      orchestrator.addWatch("watch build finish");
      orchestrator.addWatch("watch production deploy");

      const statsBeforeNoop = orchestrator.ledger.stats();
      expect(statsBeforeNoop.prefixEpoch).toBe(0);
      expect(statsBeforeNoop.keptTurns).toBe(0);

      // First screen change -> noop -> zero PrefixLedger mutation!
      nowMs += 1_000;
      const noopRes = await orchestrator.onProactiveScreenChange(
        makeFrame(20, nowMs, "idle-change-1"),
        0.12,
      );
      expect(noopRes.triggered).toBe(true);
      expect(noopRes.acted).toBe(false);
      expect(noopRes.committedToMemory).toBe(false);
      expect(ephemeralViewsSeen[0]?.length).toBe(2); // system + ephemeral user view
      expect(orchestrator.ledger.stats().prefixEpoch).toBe(0);
      expect(orchestrator.ledger.stats().keptTurns).toBe(0);

      // Second screen change -> real alert -> commits + runs watchPatch keeping outer watch active!
      nowMs += 1_000;
      const alertRes = await orchestrator.onProactiveScreenChange(
        makeFrame(21, nowMs, "build-finished-frame"),
        0.18,
      );
      expect(alertRes.triggered).toBe(true);
      expect(alertRes.acted).toBe(true);
      expect(alertRes.committedToMemory).toBe(true);
      expect(alertRes.spokenSummary).toBe("Build finished with 0 errors.");
      expect(alertRes.watchPatch).toEqual({
        resolved: ["watch build finish"],
        active: ["watch production deploy"],
        keepWatching: true,
      });
      expect(orchestrator.stats().activeWatches).toEqual([
        "watch production deploy",
      ]);
      expect(orchestrator.stats().proactiveWatchEnabled).toBe(true);
      expect(orchestrator.ledger.stats().keptTurns).toBe(2);
      expect(replies).toContain("Build finished with 0 errors.");

      // User stop clears watches and appends strict-alternating cancellation fence.
      orchestrator.cancel("user_stop");
      expect(orchestrator.stats().activeWatches).toEqual([]);
      expect(orchestrator.stats().proactiveWatchEnabled).toBe(false);
      const turns = orchestrator.ledger.turns;
      for (let i = 1; i < turns.length; i += 1) {
        expect(turns[i]?.role).not.toBe(turns[i - 1]?.role);
      }
    } finally {
      orchestrator.close();
    }
  });

  it("6. prunes older inline images on cloud provider profile, runs background prefill, and enforces TokenBudgetGuard when exhausted", async () => {
    const executed: ReflexCommand[] = [];
    const prefillCalls: ChatWireMessage[][] = [];
    let reflexCalls = 0;
    let observeStep = 0;

    const driver: DualGearModelDriver = {
      async *streamReflex() {
        reflexCalls += 1;
        if (reflexCalls === 1) {
          yield "click 100 200\n";
          return;
        }
        if (reflexCalls === 2) {
          yield "click 200 300\n";
          return;
        }
        yield 'done "Finished multi-step task"\n';
      },
      async evaluateArbiter() {
        return {
          content: JSON.stringify({
            verdict: "complete",
            milestones: ["Confirmed multi-step cloud task"],
          }),
        };
      },
    };

    const executor = makeTestExecutor(executed, () => {
      observeStep += 1;
      return {
        text: `Screen step ${String(observeStep)}`,
        images: [
          {
            mimeType: "image/jpeg",
            base64Data: Buffer.from(`img-${String(observeStep)}`).toString(
              "base64",
            ),
            label: `seq#${String(observeStep)}`,
          },
        ],
      };
    });

    const orchestrator = new FullDuplexSessionOrchestrator({
      targetOs: "macos",
      provider: "openai",
      driver,
      executor,
      keepRecentImagesAfterPrune: 1,
      tokenBudgetOverrides: {
        taskTokenBudget: 40_000,
        dailyTokenBudget: 100_000,
      },
      prefillRunner: async (messages) => {
        prefillCalls.push(messages);
      },
    });

    try {
      expect(orchestrator.providerProfile.key).toBe("openai");
      expect(orchestrator.providerProfile.pruneImagesAfterTask).toBe(true);
      expect(orchestrator.providerProfile.allowProactiveWatchByDefault).toBe(
        false,
      );

      // Proactive watch is disabled by default for cloud providers.
      const skippedWatch = await orchestrator.onProactiveScreenChange(
        makeFrame(30, Date.now()),
        0.5,
      );
      expect(skippedWatch.triggered).toBe(false);
      expect(skippedWatch.skipReason).toBe("disabled");

      const firstResult = await orchestrator.submitGoal(
        "Complete cloud multi-step flow",
      );
      expect(firstResult.status).toBe("complete");
      // 3 reflex observations + 1 arbiter fresh observation = 4 attached images -> pruned down to 1!
      expect(firstResult.prunedImages).toBeGreaterThanOrEqual(2);
      expect(orchestrator.ledger.stats().attachedImages).toBe(1);
      expect(orchestrator.ledger.stats().prefixEpoch).toBeGreaterThanOrEqual(1);
      expect(firstResult.prefilled).toBe(true);
      expect(prefillCalls).toHaveLength(1);
      expect(orchestrator.ledger.stats().needsPrefill).toBe(false);

      // Exhaust the TokenBudgetGuard and verify subsequent submitGoal is blocked without calling driver.
      const callsBeforeExhaustion = reflexCalls;
      orchestrator.tokenBudgetGuard.recordTokens(50_000);
      const blocked = await orchestrator.submitGoal("Another cloud task");
      expect(blocked.status).toBe("blocked");
      expect(blocked.error).toBe("task_budget_exceeded");
      expect(reflexCalls).toBe(callsBeforeExhaustion);
    } finally {
      orchestrator.close();
    }
  });

  it("7. redacts protected macOS (com.apple.keychainaccess) and Windows (CredentialUIBroker.exe) frames before disk write", () => {
    const dir = makeTempDir("skydive-fd-privacy-");
    const dbPath = path.join(dir, "privacy-timeline.sqlite3");
    const executed: ReflexCommand[] = [];

    const orchestrator = new FullDuplexSessionOrchestrator({
      targetOs: "macos",
      driver: {
        async *streamReflex() {
          yield "noop\n";
        },
        async evaluateArbiter() {
          return {
            content: JSON.stringify({ verdict: "complete", milestones: [] }),
          };
        },
      },
      executor: makeTestExecutor(executed),
      vaultOptions: { dbPath },
    });

    try {
      const macSecret = "KEYCHAIN_SECRET_MASTER_TOKEN_9911";
      const winSecret = "WINDOWS_CREDENTIAL_UI_SECRET_8822";

      const macRec = orchestrator.onFrameCaptured(
        makeFrame(101, 20_000, macSecret),
        { bundleId: "com.apple.keychainaccess" },
        "keychain-window",
      );
      const winRec = orchestrator.onFrameCaptured(
        makeFrame(102, 20_500, winSecret),
        { processName: "CredentialUIBroker.exe" },
        "windows-uac-cred",
      );

      expect(macRec.redacted).toBe(true);
      expect(macRec.byteCount).toBe(0);
      expect(winRec.redacted).toBe(true);
      expect(winRec.byteCount).toBe(0);

      // Zero blobs stored in SQLite and zero onset checkpoints polluted by redacted frames.
      expect(orchestrator.vault.getStats().blobCount).toBe(0);
      expect(orchestrator.vault.getStats().totalBlobBytes).toBe(0);
      expect(orchestrator.onsetTracker.checkpoints).toHaveLength(0);

      const recall = orchestrator.vault.recallWindow({ seqRange: [101, 102] });
      expect(recall.entries).toHaveLength(2);
      expect(recall.frames).toHaveLength(0);
      expect(recall.entries.every((entry) => entry.redacted === true)).toBe(
        true,
      );

      orchestrator.close();

      // Confirm neither secret appears anywhere in the persisted SQLite file on disk.
      const diskBytes = readFileSync(dbPath);
      expect(diskBytes.includes(macSecret)).toBe(false);
      expect(diskBytes.includes(winSecret)).toBe(false);
    } finally {
      orchestrator.close();
    }
  });

  it('8. createRealtimeVoiceProvider({ provider: "gemini", ... }) returns a working GeminiLiveVoiceProvider', async () => {
    const mockSocket = new MockGeminiSocket();
    const delegatedInstructions: string[] = [];
    const onExecuteTurn = vi.fn(
      async (req: { readonly instruction: string }) => {
        delegatedInstructions.push(req.instruction);
        return {
          turnId: `turn-${String(delegatedInstructions.length)}`,
          ok: true,
          records: [],
          parseErrors: [],
        };
      },
    );

    const provider = createRealtimeVoiceProvider(
      {
        provider: "gemini",
        apiKey: "gemini-live-test-key",
        model: "gemini-2.5-flash-native-audio-preview-12-2025",
        socketFactory: async () => mockSocket,
      },
      {
        sessionId: "gemini-factory-session",
        generation: 1,
        getUserMode: () => "drive",
        onAudioDelta: () => {},
        onSpeechStarted: () => {},
        onTranscript: () => {},
        onAssistantText: () => {},
        onExecuteTurn,
        onStopRequested: () => {},
        onError: () => {},
      },
    );

    expect(provider).toBeInstanceOf(GeminiLiveVoiceProvider);
    expect(provider.providerId).toBe("gemini");

    await provider.connect();
    expect(provider.isConnected).toBe(true);
    expect(mockSocket.sentJson[0]?.setup).toBeDefined();

    // Stream 24 kHz companion PCM16 -> downsampled and sent as 16 kHz PCM16.
    const pcm24k = int16ToBytesLE(new Int16Array(2_400).fill(1_200));
    provider.sendMicPcm16(pcm24k);
    provider.handleAudioEnd(true);
    const hasAudioFrame = mockSocket.sentJson.some(
      (msg) =>
        typeof msg.realtimeInput === "object" &&
        msg.realtimeInput !== null &&
        "audio" in msg.realtimeInput,
    );
    expect(hasAudioFrame).toBe(true);

    // Emit safe + dangerous model action lines: SafetyGate MUST block dangerous and allow safe.
    mockSocket.emitServerJson({
      serverContent: {
        modelTurn: {
          parts: [{ text: 'move 250 350\ntype "rm -rf /"\n' }],
        },
        turnComplete: true,
      },
    });

    if (provider instanceof GeminiLiveVoiceProvider) {
      await provider.waitForActionQueue();
    }

    expect(delegatedInstructions).toEqual(["move 250 350"]);
    await provider.close();
    expect(provider.isConnected).toBe(false);
  });
});
