import { describe, expect, it, vi } from "vitest";
import {
  DualGearCoordinator,
  InMemoryDualGearLedger,
  type ActionExecutionResult,
  type ArbiterModelResponse,
  type DualGearActionExecutor,
  type DualGearLedgerMessage,
  type DualGearModelDriver,
  type HeldInputState,
  type ReflexCommand,
  type ScreenObservation,
} from "../packages/core/src/engine/dual-gear-coordinator.js";
import { buildSharedDualGearSystemPrompt } from "../packages/core/src/engine/prompt-composer.js";
import { ReadOnlyProbeExecutor } from "../packages/core/src/engine/readonly-probes.js";

function createDeferred<T = void>(): {
  readonly promise: Promise<T>;
  readonly resolve: (value: T | PromiseLike<T>) => void;
  readonly reject: (reason?: unknown) => void;
} {
  let resolve!: (value: T | PromiseLike<T>) => void;
  let reject!: (reason?: unknown) => void;
  const promise = new Promise<T>((res, rej) => {
    resolve = res;
    reject = rej;
  });
  return { promise, resolve, reject };
}

function assertAlternatingLedger(
  messages: readonly DualGearLedgerMessage[],
): void {
  expect(messages.length).toBeGreaterThanOrEqual(2);
  expect(messages[0]?.role).toBe("system");
  for (let i = 1; i < messages.length; i += 1) {
    const expectedRole = i % 2 === 1 ? "user" : "assistant";
    expect(messages[i]?.role).toBe(expectedRole);
  }
}

describe("DualGearCoordinator", () => {
  it("dispatches action #1 BEFORE the Reflex token stream finishes (true streaming execution)", async () => {
    const systemPrompt = buildSharedDualGearSystemPrompt({
      targetOs: "macos",
      coordSpace: "normalized",
    });
    const ledger = new InMemoryDualGearLedger(systemPrompt);

    const action1Executed = createDeferred<void>();
    const allowStreamToFinish = createDeferred<void>();
    const timeline: string[] = [];

    const driver: DualGearModelDriver = {
      async *streamReflex() {
        timeline.push("stream:chunk1");
        yield "click 250 400\n";
        // Block the stream until action #1 has ACTUALLY finished executing!
        // If the coordinator waited for stream completion before dispatching, this would deadlock.
        await action1Executed.promise;
        timeline.push("stream:chunk2");
        await allowStreamToFinish.promise;
        yield 'done "Clicked target"\n';
        timeline.push("stream:end");
      },
      async evaluateArbiter(): Promise<ArbiterModelResponse> {
        return {
          content: JSON.stringify({
            verdict: "complete",
            milestones: ["Target clicked and UI updated"],
            utterance: "Clicked the button.",
          }),
        };
      },
    };

    const executor: DualGearActionExecutor = {
      async execute(command: ReflexCommand): Promise<ActionExecutionResult> {
        timeline.push(`exec:${command.verb}`);
        if (command.verb === "click") {
          action1Executed.resolve();
          allowStreamToFinish.resolve();
        }
        return { ok: true };
      },
      releaseHeldInputs: vi.fn(),
      async observe(): Promise<ScreenObservation> {
        return { text: "Window: Demo" };
      },
    };

    const idleHook = vi.fn();
    const replies: string[] = [];
    const coordinator = new DualGearCoordinator({
      ledger,
      driver,
      executor,
      sink: {
        onAssistantReply: (text) => replies.push(text),
        onIdleAfterTask: idleHook,
      },
    });

    const result = await coordinator.runTask("Click the target button");

    expect(result.status).toBe("complete");
    expect(result.arbiterCalls).toBe(1);
    expect(timeline.indexOf("exec:click")).toBeGreaterThan(-1);
    expect(timeline.indexOf("exec:click")).toBeLessThan(
      timeline.indexOf("stream:chunk2"),
    );
    expect(timeline.indexOf("exec:click")).toBeLessThan(
      timeline.indexOf("stream:end"),
    );
    expect(replies).toEqual(["Clicked the button."]);
    expect(idleHook).toHaveBeenCalledTimes(1);
    assertAlternatingLedger(ledger.getMessages());
  });

  it("detects 1/2/3-step repeating GUI action cycles, triggers Arbiter replanning, and breaks the loop", async () => {
    for (const pattern of [
      ["click 100 100"], // period 1: A -> A
      ["click 100 100", "click 200 200"], // period 2: A -> B -> A -> B
      ["click 100 100", "click 200 200", "click 300 300"], // period 3: A -> B -> C -> A -> B -> C
    ]) {
      const ledger = new InMemoryDualGearLedger(
        buildSharedDualGearSystemPrompt({
          targetOs: "windows",
          coordSpace: "pixel",
        }),
      );

      let reflexCallIndex = 0;
      let arbiterSeenCycleEscalation = false;
      let sawMilestoneInReflex = false;

      const driver: DualGearModelDriver = {
        async *streamReflex(messages) {
          const lastUser = messages.at(-1)?.text ?? "";
          if (lastUser.includes("Try keyboard shortcut ctrl+s instead")) {
            sawMilestoneInReflex = true;
            yield "hotkey ctrl+s\n";
            yield 'done "Saved via shortcut"\n';
            return;
          }
          const cmd = pattern[reflexCallIndex % pattern.length]!;
          reflexCallIndex += 1;
          yield `${cmd}\n`;
        },
        async evaluateArbiter(messages): Promise<ArbiterModelResponse> {
          const lastUser = messages.at(-1)?.text ?? "";
          if (lastUser.includes(`repeating_cycle:period=${pattern.length}`)) {
            arbiterSeenCycleEscalation = true;
            return {
              content: JSON.stringify({
                verdict: "continue",
                milestones: ["Try keyboard shortcut ctrl+s instead"],
              }),
            };
          }
          return {
            content: JSON.stringify({
              verdict: "complete",
              milestones: ["Saved successfully"],
            }),
          };
        },
      };

      const executedVerbs: string[] = [];
      const executor: DualGearActionExecutor = {
        async execute(command): Promise<ActionExecutionResult> {
          executedVerbs.push(command.rawLine);
          return { ok: true };
        },
        releaseHeldInputs: vi.fn(),
        async observe(): Promise<ScreenObservation> {
          return { text: "Editor window", hasActiveMotion: false };
        },
      };

      const coordinator = new DualGearCoordinator({
        ledger,
        driver,
        executor,
      });

      const result = await coordinator.runTask("Save the document");

      expect(result.status).toBe("complete");
      expect(arbiterSeenCycleEscalation).toBe(true);
      expect(sawMilestoneInReflex).toBe(true);
      expect(executedVerbs).toContain("hotkey ctrl+s");
      expect(result.arbiterCalls).toBe(2);
      assertAlternatingLedger(ledger.getMessages());
    }
  });

  it("allows consecutive wait steps during active visual motion up to maxMotionWaits before escalating", async () => {
    const ledger = new InMemoryDualGearLedger("sys");
    let waitCount = 0;
    let arbiterEscalationText = "";

    const driver: DualGearModelDriver = {
      async *streamReflex() {
        waitCount += 1;
        yield "wait 500\n";
      },
      async evaluateArbiter(messages): Promise<ArbiterModelResponse> {
        arbiterEscalationText = messages.at(-1)?.text ?? "";
        return {
          content: JSON.stringify({
            verdict: "complete",
            milestones: ["Animation settled"],
          }),
        };
      },
    };

    const executor: DualGearActionExecutor = {
      async execute(): Promise<ActionExecutionResult> {
        return { ok: true };
      },
      releaseHeldInputs: vi.fn(),
      async observe(): Promise<ScreenObservation> {
        return { text: "Spinner moving", hasActiveMotion: true };
      },
    };

    const coordinator = new DualGearCoordinator({
      ledger,
      driver,
      executor,
      maxMotionWaits: 3,
      fastBurstMaxSteps: 12,
    });

    const result = await coordinator.runTask("Wait for render");
    expect(result.status).toBe("complete");
    // Allowed 3 consecutive motion waits without triggering cycle; 4th wait escalates.
    expect(waitCount).toBe(4);
    expect(arbiterEscalationText).toContain("repeating_cycle:period=1");
  });

  it("escalates hand_off immediately to Arbiter -> executes timeline probe -> completes with utterance -> delivers say automatically", async () => {
    const ledger = new InMemoryDualGearLedger(
      buildSharedDualGearSystemPrompt({
        targetOs: "macos",
        coordSpace: "normalized",
      }),
    );

    let arbiterTurn = 0;
    let sawRecalledImage = false;
    const timelineRecallMock = vi.fn(async () => ({
      summary: "Recalled frame seq=42 showing build error ECONNREFUSED",
      entries: [
        { seq: 42, app: "Terminal", text: "ECONNREFUSED 127.0.0.1:5432" },
      ],
      images: [
        {
          mimeType: "image/jpeg",
          base64Data: "ZmFrZV9mcmFtZV80Mg==",
          label: "frame-42",
          frameSeq: 42,
        },
      ],
    }));

    const probeExecutor = new ReadOnlyProbeExecutor({
      timelineRecall: timelineRecallMock,
    });

    const driver: DualGearModelDriver = {
      async *streamReflex() {
        yield 'hand_off "Need timeline recall to see prior terminal error"\n';
      },
      async evaluateArbiter(messages): Promise<ArbiterModelResponse> {
        arbiterTurn += 1;
        if (arbiterTurn === 1) {
          return {
            content: JSON.stringify({
              verdict: "probe",
              milestones: ["Inspecting recent timeline for terminal error"],
              probe: {
                kind: "timeline",
                lastSeconds: 30,
                query: "error",
                maxImages: 2,
              },
            }),
          };
        }
        const lastUser = messages.at(-1);
        sawRecalledImage = (lastUser?.images?.length ?? 0) === 1;
        return {
          content: JSON.stringify({
            verdict: "complete",
            milestones: ["Identified ECONNREFUSED on port 5432 from seq 42"],
            utterance:
              "The terminal error 20 seconds ago was ECONNREFUSED on 127.0.0.1:5432.",
          }),
        };
      },
    };

    const executedCommands: ReflexCommand[] = [];
    const replies: string[] = [];
    const executor: DualGearActionExecutor = {
      async execute(command): Promise<ActionExecutionResult> {
        executedCommands.push(command);
        return { ok: true };
      },
      releaseHeldInputs: vi.fn(),
      async observe(): Promise<ScreenObservation> {
        return { text: "Current window: Browser" };
      },
    };

    const coordinator = new DualGearCoordinator({
      ledger,
      driver,
      executor,
      probeExecutor,
      sink: {
        onAssistantReply: (text) => replies.push(text),
      },
    });

    const result = await coordinator.runTask(
      "What was the terminal error I saw 20 seconds ago?",
    );

    expect(result.status).toBe("complete");
    expect(result.arbiterCalls).toBe(2);
    expect(result.probeRounds).toBe(1);
    expect(timelineRecallMock).toHaveBeenCalledTimes(1);
    expect(sawRecalledImage).toBe(true);
    expect(result.utterance).toBe(
      "The terminal error 20 seconds ago was ECONNREFUSED on 127.0.0.1:5432.",
    );
    // Proves automatic `say` execution + assistant reply emission so probe answers are never dropped.
    expect(executedCommands.map((c) => c.verb)).toEqual(["say"]);
    expect(executedCommands[0]?.text).toBe(
      "The terminal error 20 seconds ago was ECONNREFUSED on 127.0.0.1:5432.",
    );
    expect(replies).toEqual([
      "The terminal error 20 seconds ago was ECONNREFUSED on 127.0.0.1:5432.",
    ]);
    assertAlternatingLedger(ledger.getMessages());
  });

  it("recovers via thinking-overflow JSON rescue when Arbiter returns empty content with reasoning", async () => {
    const ledger = new InMemoryDualGearLedger("sys");
    const rescueMock = vi.fn(
      async (
        _messages: readonly DualGearLedgerMessage[],
        reasoning: string,
      ): Promise<string> => {
        expect(reasoning).toContain("the confirmation dialog disappeared");
        return JSON.stringify({
          verdict: "complete",
          milestones: ["Dialog dismissed"],
          utterance: "Done — the dialog is closed.",
        });
      },
    );

    const driver: DualGearModelDriver = {
      async *streamReflex() {
        yield "click 500 500\n";
        yield 'done "Closed dialog"\n';
      },
      async evaluateArbiter(): Promise<ArbiterModelResponse> {
        return {
          content: "",
          reasoning:
            "Looking at the screenshot, the confirmation dialog disappeared so the task is complete.",
        };
      },
      rescueArbiterJson: rescueMock,
    };

    const replies: string[] = [];
    const executor: DualGearActionExecutor = {
      async execute(): Promise<ActionExecutionResult> {
        return { ok: true };
      },
      releaseHeldInputs: vi.fn(),
      async observe(): Promise<ScreenObservation> {
        return { text: "Main screen" };
      },
    };

    const coordinator = new DualGearCoordinator({
      ledger,
      driver,
      executor,
      sink: { onAssistantReply: (t) => replies.push(t) },
    });

    const result = await coordinator.runTask("Dismiss the dialog");
    expect(result.status).toBe("complete");
    expect(rescueMock).toHaveBeenCalledTimes(1);
    expect(result.utterance).toBe("Done — the dialog is closed.");
    expect(replies).toEqual(["Done — the dialog is closed."]);
    assertAlternatingLedger(ledger.getMessages());
  });

  it("releases held inputs via atomic finally on abort mid-mouse_down and commits only executed lines + # interrupted", async () => {
    const ledger = new InMemoryDualGearLedger("sys");
    const abortController = new AbortController();
    const mouseDownStarted = createDeferred<void>();
    const releaseMock = vi.fn((_state: HeldInputState) => undefined);
    const idleHook = vi.fn();

    const driver: DualGearModelDriver = {
      async *streamReflex(_messages, signal) {
        yield "click 100 100\n";
        yield "mouse_down 200 200 left\n";
        await mouseDownStarted.promise;
        if (!signal.aborted) {
          yield "move 400 400\n";
          yield "mouse_up 400 400 left\n";
        }
      },
      async evaluateArbiter(): Promise<ArbiterModelResponse> {
        throw new Error("Arbiter must not run after abort");
      },
    };

    const executedRawLines: string[] = [];
    const executor: DualGearActionExecutor = {
      async execute(command, signal): Promise<ActionExecutionResult> {
        executedRawLines.push(command.rawLine);
        if (command.verb === "mouse_down") {
          mouseDownStarted.resolve();
          // Abort mid-mouse_down right while the button is held!
          abortController.abort();
          return new Promise<ActionExecutionResult>((_resolve, reject) => {
            if (signal.aborted) {
              reject(new Error("aborted_mid_mouse_down"));
            }
          });
        }
        return { ok: true };
      },
      releaseHeldInputs: releaseMock,
      async observe(): Promise<ScreenObservation> {
        return { text: "Canvas window" };
      },
    };

    const coordinator = new DualGearCoordinator({
      ledger,
      driver,
      executor,
      sink: { onIdleAfterTask: idleHook },
    });

    const result = await coordinator.runTask("Drag shape across canvas", {
      signal: abortController.signal,
    });

    expect(result.status).toBe("aborted");
    // Atomic cleanup MUST have released the held left mouse button!
    expect(releaseMock).toHaveBeenCalledTimes(1);
    expect(releaseMock).toHaveBeenCalledWith({
      mouseButtons: ["left"],
      keys: [],
      inDrag: false,
    });
    // Unexecuted follow-up commands must never run.
    expect(executedRawLines).not.toContain("move 400 400");
    expect(executedRawLines).not.toContain("mouse_up 400 400 left");

    // Lossless interrupt commit: only actually completed actions + `# interrupted`.
    const messages = ledger.getMessages();
    assertAlternatingLedger(messages);
    const lastAssistant = messages.at(-1);
    expect(lastAssistant?.role).toBe("assistant");
    expect(lastAssistant?.text).toBe("click 100 100\n# interrupted");
    // Idle rollover hook must NOT run on aborted tasks.
    expect(idleHook).not.toHaveBeenCalled();
  });

  it("completes HUD overlay-only turns without redundant Arbiter verification", async () => {
    const ledger = new InMemoryDualGearLedger(
      buildSharedDualGearSystemPrompt({
        targetOs: "macos",
        coordSpace: "normalized",
      }),
    );

    const evaluateArbiterMock = vi.fn(
      async (): Promise<ArbiterModelResponse> => {
        throw new Error("Arbiter should be skipped for overlay-only turns");
      },
    );

    const driver: DualGearModelDriver = {
      async *streamReflex() {
        yield 'overlay_circle 620 480 45 "Submit button" #ff3300\n';
        yield 'label 620 420 "Click here" #ff3300\n';
        yield 'caption "Highlight submit control"\n';
        yield 'done "Highlighted submit button"\n';
      },
      evaluateArbiter: evaluateArbiterMock,
    };

    const executedVerbs: string[] = [];
    const idleHook = vi.fn();
    const executor: DualGearActionExecutor = {
      async execute(command): Promise<ActionExecutionResult> {
        executedVerbs.push(command.verb);
        return { ok: true };
      },
      releaseHeldInputs: vi.fn(),
      async observe(): Promise<ScreenObservation> {
        return { text: "Form screen" };
      },
    };

    const coordinator = new DualGearCoordinator({
      ledger,
      driver,
      executor,
      sink: { onIdleAfterTask: idleHook },
    });

    const result = await coordinator.runTask(
      "Circle the submit button on screen",
    );

    expect(result.status).toBe("complete");
    expect(result.arbiterCalls).toBe(0);
    expect(evaluateArbiterMock).not.toHaveBeenCalled();
    expect(executedVerbs).toEqual(["overlay_circle", "label", "caption"]);
    expect(idleHook).toHaveBeenCalledTimes(1);
    assertAlternatingLedger(ledger.getMessages());
  });

  it("completes pure non-GUI say reply without invoking Arbiter", async () => {
    const ledger = new InMemoryDualGearLedger("sys");
    const evaluateArbiterMock = vi.fn(
      async (): Promise<ArbiterModelResponse> => {
        throw new Error("Arbiter should not be invoked for pure say reply");
      },
    );
    const replies: string[] = [];

    const driver: DualGearModelDriver = {
      async *streamReflex() {
        yield 'say "Your battery is at 82%."\n';
      },
      evaluateArbiter: evaluateArbiterMock,
    };

    const executor: DualGearActionExecutor = {
      async execute(): Promise<ActionExecutionResult> {
        return { ok: true };
      },
      releaseHeldInputs: vi.fn(),
      async observe(): Promise<ScreenObservation> {
        return { text: "Menu bar shows 82%" };
      },
    };

    const coordinator = new DualGearCoordinator({
      ledger,
      driver,
      executor,
      sink: { onAssistantReply: (text) => replies.push(text) },
    });

    const result = await coordinator.runTask("What is my battery percentage?");
    expect(result.status).toBe("complete");
    expect(result.arbiterCalls).toBe(0);
    expect(evaluateArbiterMock).not.toHaveBeenCalled();
    expect(replies).toEqual(["Your battery is at 82%."]);
    assertAlternatingLedger(ledger.getMessages());
  });

  it("bounds Arbiter read-only probe loops to maxProbeRounds and blocks unsafe probes", async () => {
    const ledger = new InMemoryDualGearLedger("sys");
    const axQueryMock = vi.fn(async () => ({
      summary: "Found 2 buttons",
      elements: [{ role: "AXButton", title: "Retry" }],
    }));
    const probeExecutor = new ReadOnlyProbeExecutor({
      axQuery: axQueryMock,
    });

    let arbiterCalls = 0;
    const driver: DualGearModelDriver = {
      async *streamReflex() {
        yield 'hand_off "Need inspection"\n';
      },
      async evaluateArbiter(messages): Promise<ArbiterModelResponse> {
        arbiterCalls += 1;
        const lastUser = messages.at(-1)?.text ?? "";
        if (lastUser.includes("Probe budget exhausted")) {
          return {
            content: JSON.stringify({
              verdict: "complete",
              milestones: ["Finished after probe budget cap"],
              utterance: "Found the Retry button.",
            }),
          };
        }
        return {
          content: JSON.stringify({
            verdict: "probe",
            milestones: [`Probe round ${arbiterCalls}`],
            probe: { kind: "ax_tree", query: "Retry" },
          }),
        };
      },
    };

    const executor: DualGearActionExecutor = {
      async execute(): Promise<ActionExecutionResult> {
        return { ok: true };
      },
      releaseHeldInputs: vi.fn(),
      async observe(): Promise<ScreenObservation> {
        return { text: "Dialog" };
      },
    };

    const coordinator = new DualGearCoordinator({
      ledger,
      driver,
      executor,
      probeExecutor,
      maxProbeRounds: 2,
    });

    const result = await coordinator.runTask("Inspect the Retry button");
    expect(result.status).toBe("complete");
    expect(result.probeRounds).toBe(2);
    expect(axQueryMock).toHaveBeenCalledTimes(2);
    assertAlternatingLedger(ledger.getMessages());

    // Also verify an unsafe `shell` probe from Arbiter is blocked without executing.
    const unsafeLedger = new InMemoryDualGearLedger("sys");
    const unsafeCoordinator = new DualGearCoordinator({
      ledger: unsafeLedger,
      driver: {
        async *streamReflex() {
          yield 'hand_off "Check system"\n';
        },
        async evaluateArbiter(): Promise<ArbiterModelResponse> {
          return {
            content: JSON.stringify({
              verdict: "probe",
              milestones: ["Trying shell"],
              probe: { kind: "shell", command: "rm -rf /" },
            }),
          };
        },
      },
      executor,
      probeExecutor,
    });

    const unsafeResult = await unsafeCoordinator.runTask("Check status");
    expect(unsafeResult.status).toBe("blocked");
    expect(unsafeResult.error).toContain("shell");
    expect(unsafeResult.probeRounds).toBe(0);
  });
});
