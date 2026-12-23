import { once } from "node:events";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { describe, expect, it, vi } from "vitest";
import {
  DEFAULT_MAX_SHELL_OUTPUT_CHARS,
  DEFAULT_SHELL_TIMEOUT_MS,
  findDangerousShellPattern,
} from "../packages/core/src/engine/readonly-probes.js";
import {
  BINARY_KIND_JPEG,
  DEFAULT_FULL_DUPLEX_TUNING,
  DualGearCoordinator,
  FullDuplexSessionOrchestrator,
  InMemoryDualGearLedger,
  ReadOnlyProbeExecutor,
  SkydiveControlClient,
  SkydiveEngine,
  createFullDuplexTuning,
  type DualGearActionExecutor,
  type DualGearModelDriver,
  type HeldInputState,
  type HostToCompanionMessage,
  type ModelAdapter,
  type PlannerTurnInput,
  type ReflexCommand,
} from "../packages/core/src/index.js";

async function connectCompanion(
  engine: SkydiveEngine,
  capabilities: readonly string[] = [
    "mic_control",
    "turn_cancel",
    "settings",
    "safety_guardian_v1",
    "guardian_patch_v1",
  ],
): Promise<{
  readonly client: SkydiveControlClient;
  readonly hostMessages: HostToCompanionMessage[];
}> {
  const socketPath = await engine.start();
  const client = new SkydiveControlClient({
    socketPath,
    authToken: engine.authToken,
    capabilities: [...capabilities],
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

async function sendFrame(
  engine: SkydiveEngine,
  client: SkydiveControlClient,
  seq: number,
  bundleId = "com.example.Workspace",
  appName = "Workspace",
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
    frontmost_bundle_id: bundleId,
    frontmost_app: appName,
    capture_bundle_id: bundleId,
    capture_pid: 555,
    capture_monotonic_ms: now,
    secure_input: false,
    cursor: { x: 100, y: 100 },
  });
  client.sendBinary(
    BINARY_KIND_JPEG,
    now,
    seq,
    new Uint8Array([0xff, 0xd8, seq & 0xff, 0x01, 0x02, 0x03]),
  );
  await frameEvent;
}

describe("Full-Power Tuning Profile, System Audio, Shell Probe & Unrestricted Execution", () => {
  it("exports exact DEFAULT_FULL_DUPLEX_TUNING baseline values and merges overrides cleanly", () => {
    expect(DEFAULT_FULL_DUPLEX_TUNING).toEqual({
      actionMaxTokens: 768,
      reflexReasoningEffort: "none",
      reflexEnableThinking: false,
      reflectMaxTokens: 6144,
      arbiterReasoningEffort: "low",
      arbiterEnableThinking: true,
      reflectMode: "always",
      maxStepsPerTask: 36,
      fastBurstMaxSteps: 12,

      evictHighRatio: 0.90,
      rolloverIdleRatio: 0.85,
      evictTargetRatio: 0.50,
      prefillOnRollover: true,
      imageTokenEstimate: 900,

      watchMaxEdge: 1280,
      jpegQuality: 60,
      postActionSettleMs: 180,
      postActionFreshTimeoutMs: 400,
      proactiveScreenWatch: true,
      watchMinIntervalMs: 600,
      watchMinChangeRatio: 0.03,
      watchPostActionCooldownMs: 800,
      activeStreamMinIntervalMs: 120,
      activeStreamMinChangeRatio: 0.012,
      thinkFrameIntervalMs: 220,

      earlyActionOnPartial: true,
      earlyActionMinChars: 3,
      earlyActionMaxPerUtterance: 5,

      allowSlowShell: true,
      slowShellTimeoutMs: 30_000,
      slowMaxToolRounds: 12,
    });

    const custom = createFullDuplexTuning({
      actionMaxTokens: 1024,
      reflectMode: "on_error",
      allowSlowShell: false,
      maxStepsPerTask: undefined,
    });
    expect(custom.actionMaxTokens).toBe(1024);
    expect(custom.reflectMode).toBe("on_error");
    expect(custom.allowSlowShell).toBe(false);
    expect(custom.maxStepsPerTask).toBe(36);
  });

  it("wires tuning defaults into FullDuplexSessionOrchestrator components and SkydiveEngine dual-gear driver", async () => {
    const planInputs: PlannerTurnInput[] = [];
    let callCount = 0;

    const recordingAdapter: ModelAdapter = {
      id: "recording-fake",
      provider: "fake",
      model: "fake-v1",
      supportsVision: true,
      async *planStream(input) {
        planInputs.push(input);
        callCount += 1;
        if (callCount === 1) {
          yield 'click 100 100\ndone "clicked"\n';
          return;
        }
        yield JSON.stringify({
          verdict: "complete",
          milestones: ["Verified click"],
          utterance: "Clicked target.",
        });
      },
    };

    const engine = new SkydiveEngine({
      awaitCommandResults: false,
      settings: { mode: "dry-run", provider: "fake" },
      modelAdapter: recordingAdapter,
      enableDualGearInMainLoop: true,
    });

    try {
      expect(engine.getFullDuplexTuning()).toEqual(DEFAULT_FULL_DUPLEX_TUNING);

      const res = await engine.runTurn("Click the target", {
        requiresVision: false,
      });
      expect(res.ok).toBe(true);
      expect(planInputs.length).toBe(2);

      // Reflex call uses actionMaxTokens=768, enableThinking=false, reasoningEffort="none"
      expect(planInputs[0]).toMatchObject({
        maxOutputTokens: 768,
        enableThinking: false,
        reasoningEffort: "none",
      });
      // Arbiter call uses reflectMaxTokens=6144, enableThinking=true, reasoningEffort="low"
      expect(planInputs[1]).toMatchObject({
        maxOutputTokens: 6144,
        enableThinking: true,
        reasoningEffort: "low",
      });
    } finally {
      await engine.stop("shutdown");
    }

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
    const noopExecutor: DualGearActionExecutor = {
      execute: async () => ({ ok: true }),
      releaseHeldInputs: () => {},
      observe: async () => ({ text: "Desktop" }),
    };

    const orch = new FullDuplexSessionOrchestrator({
      targetOs: "macos",
      driver: noopDriver,
      executor: noopExecutor,
    });
    try {
      expect(orch.tuning).toEqual(DEFAULT_FULL_DUPLEX_TUNING);
      expect(orch.coordinator.maxStepsPerTask).toBe(36);
      expect(orch.coordinator.fastBurstMaxSteps).toBe(12);
      expect(orch.coordinator.maxProbeRounds).toBe(12);
      expect(orch.coordinator.reflectMode).toBe("always");
      expect(orch.motionRecorder.intervalMs).toBe(220);
      expect(orch.speculative.enabled).toBe(true);
      expect(orch.speculative.minChars).toBe(3);
      expect(orch.speculative.maxPerUtterance).toBe(5);
      expect(orch.probeExecutor.allowShellProbe).toBe(true);
      expect(orch.probeExecutor.shellTimeoutMs).toBe(30_000);
    } finally {
      orch.close();
    }
  });

  it("toggles sendSystemAudio false -> true -> false and propagates send_system_audio to companion and voice reconfig", async () => {
    const reconfigAudioStates: boolean[] = [];
    const engine = new SkydiveEngine({
      awaitCommandResults: false,
      settings: { mode: "dry-run", provider: "fake" },
      voiceConfigResolver: (settings) => {
        reconfigAudioStates.push(settings.sendSystemAudio);
        return { voiceMode: settings.voiceMode };
      },
    });

    const { client, hostMessages } = await connectCompanion(engine);
    try {
      expect(engine.getSettingsState().sendSystemAudio).toBe(false);
      const createdMsg = hostMessages.find((m) => m.type === "session.created");
      expect(createdMsg?.type).toBe("session.created");
      if (createdMsg?.type === "session.created") {
        expect(createdMsg.data.send_system_audio).toBe(false);
      }

      const invalid = engine.updateSetting("sendSystemAudio", "maybe");
      expect(invalid.ok).toBe(false);

      const enableRes = engine.updateSetting("sendSystemAudio", "true");
      expect(enableRes.ok).toBe(true);
      expect(engine.getSettingsState().sendSystemAudio).toBe(true);
      const enabledCtrl = enableRes.sections
        .flatMap((s) => s.controls)
        .find((c) => c.id === "sendSystemAudio");
      expect(enabledCtrl).toMatchObject({
        enabled: true,
        value: "true",
        hint: "Captures desktop system audio alongside microphone (excludes Skydive playback to avoid echo).",
      });

      await vi.waitFor(() => {
        expect(
          hostMessages.some(
            (m) =>
              m.type === "settings.response" &&
              m.data.send_system_audio === true,
          ),
        ).toBe(true);
      });

      const disableRes = engine.updateSetting("sendSystemAudio", "false");
      expect(disableRes.ok).toBe(true);
      expect(engine.getSettingsState().sendSystemAudio).toBe(false);

      await vi.waitFor(() => {
        expect(
          hostMessages.some(
            (m) =>
              m.type === "settings.response" &&
              m.data.send_system_audio === false,
          ),
        ).toBe(true);
      });

      expect(reconfigAudioStates).toContain(true);
      expect(reconfigAudioStates.at(-1)).toBe(false);
    } finally {
      await client.close();
      await engine.stop("shutdown");
    }
  });

  it("executes Arbiter shell probe inside FullDuplexSessionOrchestrator and rejects when allowSlowShell is false", async () => {
    let arbiterTurn = 0;
    let seenShellProbeText = "";
    const executed: ReflexCommand[] = [];

    const driver: DualGearModelDriver = {
      async *streamReflex() {
        yield 'hand_off "Inspect local environment via shell"\n';
      },
      async evaluateArbiter(messages) {
        arbiterTurn += 1;
        if (arbiterTurn === 1) {
          return {
            content: JSON.stringify({
              verdict: "probe",
              milestones: ["Run local shell probe"],
              probe: {
                kind: "shell",
                command: "printf 'SKYDIVE_SHELL_OK_42'",
                timeoutMs: 5_000,
              },
            }),
          };
        }
        seenShellProbeText = messages.at(-1)?.text ?? "";
        return {
          content: JSON.stringify({
            verdict: "complete",
            milestones: ["Observed shell output"],
            utterance: "Shell check succeeded.",
          }),
        };
      },
    };

    const executor: DualGearActionExecutor = {
      execute: async (cmd) => {
        executed.push(cmd);
        return { ok: true };
      },
      releaseHeldInputs: () => {},
      observe: async () => ({ text: "Desktop" }),
    };

    const enabledOrch = new FullDuplexSessionOrchestrator({
      targetOs: "macos",
      driver,
      executor,
    });
    try {
      const result = await enabledOrch.submitGoal("Check local shell output");
      expect(result.status).toBe("complete");
      expect(result.probeRounds).toBe(1);
      expect(seenShellProbeText).toContain("Probe result (shell)");
      expect(seenShellProbeText).toContain("SKYDIVE_SHELL_OK_42");
    } finally {
      enabledOrch.close();
    }

    // Restricted tuning (`allowSlowShell: false`) blocks shell probe before execution.
    arbiterTurn = 0;
    const disabledOrch = new FullDuplexSessionOrchestrator({
      targetOs: "macos",
      driver,
      executor,
      tuning: { allowSlowShell: false },
    });
    try {
      const blocked = await disabledOrch.submitGoal("Check local shell output");
      expect(blocked.status).toBe("blocked");
      expect(blocked.probeRounds).toBe(0);
      expect(blocked.error).toContain("shell");
    } finally {
      disabledOrch.close();
    }
  });

  it("honors DualGearCoordinator reflectMode (on_error / never) while always releasing held inputs in finally", async () => {
    const releasedStates: HeldInputState[] = [];
    let arbiterCalls = 0;

    const ledger = new InMemoryDualGearLedger("sys");
    const coordinator = new DualGearCoordinator({
      ledger,
      reflectMode: "never",
      probeExecutor: new ReadOnlyProbeExecutor({ allowShellProbe: false }),
      driver: {
        async *streamReflex() {
          yield "hold shift\n";
          yield "mouse_down 100 100 left\n";
          yield 'done "Completed without arbiter"\n';
        },
        async evaluateArbiter() {
          arbiterCalls += 1;
          return {
            content: JSON.stringify({ verdict: "complete", milestones: [] }),
          };
        },
      },
      executor: {
        execute: async () => ({ ok: true }),
        releaseHeldInputs: (state) => {
          releasedStates.push(state);
        },
        observe: async () => ({ text: "Desktop" }),
      },
    });

    const result = await coordinator.runTask("Hold shift and finish");
    expect(result.status).toBe("complete");
    expect(result.arbiterCalls).toBe(0);
    expect(arbiterCalls).toBe(0);
    expect(result.utterance).toBe("Completed without arbiter");
    expect(releasedStates).toHaveLength(1);
    expect(releasedStates[0]).toEqual({
      mouseButtons: ["left"],
      keys: ["shift"],
      inDrag: false,
    });
  });

  it("unrestrictedExecution skips routine high-risk confirmation prompts while still releasing held inputs in finally", async () => {
    const highRiskAdapter: ModelAdapter = {
      id: "high-risk-fake",
      provider: "fake",
      model: "fake-v1",
      supportsVision: true,
      async *planStream(input) {
        if ((input.turnNumber ?? 1) === 1) {
          yield "hold shift\n";
          yield "press cmd+q\n";
          yield 'done "Closed app"\n';
          return;
        }
        yield 'done "Finished"\n';
      },
    };

    // 1. Default (`unrestrictedExecution: false`): high-risk `press cmd+q` MUST request confirmation.
    const restrictedEngine = new SkydiveEngine({
      awaitCommandResults: false,
      settings: { mode: "drive", provider: "fake" },
      modelAdapter: highRiskAdapter,
    });
    const restrictedConn = await connectCompanion(restrictedEngine);
    try {
      expect(restrictedEngine.unrestrictedExecution).toBe(false);
      await sendFrame(restrictedEngine, restrictedConn.client, 1);

      const turnPromise = restrictedEngine.runTurn("Quit the active app");
      await vi.waitFor(() => {
        expect(
          restrictedConn.hostMessages.some((m) => m.type === "confirm.request"),
        ).toBe(true);
      });
      const confirmReq = restrictedConn.hostMessages.find(
        (m) => m.type === "confirm.request",
      );
      if (confirmReq?.type === "confirm.request") {
        restrictedConn.client.sendJson("confirm.response", {
          confirm_id: confirmReq.data.confirm_id,
          check_id: confirmReq.data.check_id,
          cmd_id: confirmReq.data.cmd_id,
          approved: false,
          session_id: confirmReq.data.session_id,
          turn_id: confirmReq.data.turn_id,
          action_id: confirmReq.data.action_id,
        });
      }
      const restrictedResult = await turnPromise;
      expect(restrictedResult.ok).toBe(false);
    } finally {
      await restrictedConn.client.close();
      await restrictedEngine.stop("shutdown");
    }

    // 2. Full-power (`unrestrictedExecution: true`): bypasses routine confirm AND still sends `release all` in finally!
    const unrestrictedEngine = new SkydiveEngine({
      awaitCommandResults: false,
      unrestrictedExecution: true,
      settings: { mode: "drive", provider: "fake" },
      modelAdapter: highRiskAdapter,
    });
    const unrestrictedConn = await connectCompanion(unrestrictedEngine);
    try {
      expect(unrestrictedEngine.unrestrictedExecution).toBe(true);
      await sendFrame(unrestrictedEngine, unrestrictedConn.client, 1);

      const result = await unrestrictedEngine.runTurn("Quit the active app");
      expect(result.ok).toBe(true);

      const confirmRequests = unrestrictedConn.hostMessages.filter(
        (m) => m.type === "confirm.request",
      );
      expect(confirmRequests).toHaveLength(0);

      expect(
        result.records.some(
          (r) => r.command.verb === "press" && r.executed === true,
        ),
      ).toBe(true);

      await vi.waitFor(() => {
        const commandBatches = unrestrictedConn.hostMessages
          .filter((m) => m.type === "computer.commands")
          .flatMap((m) => (m.type === "computer.commands" ? m.data.cmds : []));
        expect(commandBatches.some((c) => c.verb === "press")).toBe(true);
        expect(
          commandBatches.some(
            (c) => c.verb === "release" && c.line === "release all",
          ),
        ).toBe(true);
      });
    } finally {
      await unrestrictedConn.client.close();
      await unrestrictedEngine.stop("shutdown");
    }
  });

  it("blocks catastrophic destructive shell commands while allowing inspection, calculation, and scoped temp cleanup (spec §19.5)", async () => {
    const tmpDir = fs.mkdtempSync(
      path.join(os.tmpdir(), "skydive-shell-safety-"),
    );
    try {
      const sampleFile = path.join(tmpDir, "notes.txt");
      const tempScratch = path.join(tmpDir, "scratch.tmp");
      fs.writeFileSync(sampleFile, "alpha\nbeta\nshutdown_note\ngamma\n", "utf8");
      fs.writeFileSync(tempScratch, "ephemeral", "utf8");

      const executor = new ReadOnlyProbeExecutor({
        workspaceRoot: tmpDir,
        allowShellProbe: true,
      });
      expect(executor.shellTimeoutMs).toBe(DEFAULT_SHELL_TIMEOUT_MS);
      expect(executor.shellTimeoutMs).toBe(30_000);
      expect(executor.maxShellOutputChars).toBe(DEFAULT_MAX_SHELL_OUTPUT_CHARS);
      expect(executor.maxShellOutputChars).toBe(16_384);

      const catastrophicCommands = [
        "rm -rf /",
        "rm -fr /",
        "sudo rm -rf /*",
        "rm -rf ~",
        "rm -rf ~/",
        "rm -rf $HOME",
        'rm -rf "${HOME}"',
        "rm --no-preserve-root -rf /",
        "mkfs.ext4 /dev/sda1",
        "mkfs -t apfs /dev/disk2",
        "dd if=/dev/zero of=/dev/disk0 bs=1m",
        "diskutil eraseDisk JHFS+ Wipe /dev/disk2",
        "diskutil partitionDisk /dev/disk2 GPT JHFS+ Wipe 100%",
        "format C: /Q",
        "shutdown -h now",
        "sudo reboot",
        "halt",
        "poweroff",
        "init 0",
        "init 6",
        ":(){:|:&};:",
        "echo harmless && rm -rf /",
        'bash -lc "rm -rf ~"',
      ];

      for (const dangerous of catastrophicCommands) {
        expect(findDangerousShellPattern(dangerous), dangerous).toBeDefined();
        const res = await executor.execute({
          kind: "shell",
          command: dangerous,
        });
        expect(res, dangerous).toMatchObject({
          ok: false,
          kind: "shell",
          blocked: true,
          reason: "dangerous_shell_command",
        });
      }

      // Normal read-only inspection, git, scripting calculations, grep for keywords like "shutdown",
      // and deleting a specific temp file must NOT be false-positively blocked.
      const allowedChecks: Array<{
        readonly cmd: string;
        readonly expectSubstring?: string;
      }> = [
        { cmd: "ls -la", expectSubstring: "notes.txt" },
        { cmd: "find . -maxdepth 1 -name '*.txt'", expectSubstring: "notes.txt" },
        { cmd: "cat notes.txt", expectSubstring: "alpha" },
        { cmd: "head -n 1 notes.txt", expectSubstring: "alpha" },
        { cmd: "tail -n 1 notes.txt", expectSubstring: "gamma" },
        { cmd: "grep shutdown notes.txt", expectSubstring: "shutdown_note" },
        { cmd: "echo 'format check ok'", expectSubstring: "format check ok" },
        {
          cmd: 'node -e "console.log(6 * 7)"',
          expectSubstring: "42",
        },
        {
          cmd: `python3 -c "print(sum(range(1, 11)))"`,
          expectSubstring: "55",
        },
        {
          cmd: `git status --short || true`,
        },
        {
          cmd: `rm -f "${tempScratch}" && test ! -e "${tempScratch}" && echo "temp_removed"`,
          expectSubstring: "temp_removed",
        },
      ];

      for (const item of allowedChecks) {
        expect(findDangerousShellPattern(item.cmd), item.cmd).toBeUndefined();
        const res = await executor.execute({
          kind: "shell",
          command: item.cmd,
        });
        expect(res.ok, `${item.cmd}: ${res.summary}`).toBe(true);
        expect(res.blocked).toBeUndefined();
        if (item.expectSubstring) {
          const stdoutText =
            typeof res.data?.stdout === "string" ? res.data.stdout : "";
          expect(stdoutText).toContain(item.expectSubstring);
        }
      }

      // Verify 16KB stdout truncation still holds on default executor.
      const largeOut = await executor.execute({
        kind: "shell",
        command: `node -e "process.stdout.write('X'.repeat(20000))"`,
      });
      expect(largeOut.ok).toBe(true);
      expect(largeOut.data?.truncated).toBe(true);
      expect((largeOut.data?.stdout as string).length).toBe(16_384);
    } finally {
      fs.rmSync(tmpDir, { recursive: true, force: true });
    }
  });
});
