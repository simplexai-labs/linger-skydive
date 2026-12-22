import { describe, expect, it, vi } from "vitest";
import { requestedPixelScroll } from "./single-activation.js";
import {
  AXTreeDiffer,
  CodexCliModelAdapter,
  CodexUpdateUnavailable,
  DisplayFrameFence,
  FrameRing,
  GuardianClassifier,
  TurnExecutionQueue,
  MultiDisplayComposition,
  PlannerLoop,
  SafetyGate,
  SkydiveEngine,
  validateCompanionMessage,
  type AxElementEntry,
  type AxElementsData,
  type ComputerCommandsData,
  type MediaFrameMetaData,
  type ModelAdapter,
  type PlannerDispatchSink,
} from "../index.js";
import {
  buildFencedPlannerPrompt,
  InvalidReasoningBoundary,
} from "../models/adapters.js";

function meta(
  seq: number,
  extra: Partial<MediaFrameMetaData> = {},
): MediaFrameMetaData {
  return {
    seq,
    frame_gen: 1,
    display_id: 2,
    can_verify_choice: true,
    width: 1600,
    height: 900,
    scale: 2,
    active_display_rect: [100, 100, 800, 450],
    displays: [],
    cursor: { x: 20, y: 30 },
    capture_pid: 10,
    capture_bundle_id: "test",
    frontmost_bundle_id: "test",
    capture_monotonic_ms: seq * 100,
    ...extra,
  };
}
function table(seq: number, pid = 10): AxElementsData {
  return {
    table_id: "table-" + seq,
    frame_seq: seq,
    target_pid: pid,
    target_bundle_id: "test",
    truncated: false,
    elements: [
      {
        n: 1,
        role: "AXButton",
        name: "Next",
        bounds: [50 * seq, 20, 54, 24],
        actions: ["AXPress"],
      },
    ],
  };
}
const params = {
  userText: "Choose the button",
  mode: "drive",
  coordinateSpace: "pixels",
  requiresVision: true,
  maxTurns: 1,
} as const;
function fixture(
  planStream: ModelAdapter["planStream"],
  overrides: Partial<PlannerDispatchSink> = {},
  turnTimeoutMs = 1500,
  capabilities: readonly string[] = [],
  legacyGuardian = false,
) {
  const composition = new MultiDisplayComposition();
  const ring = new FrameRing(6);
  function add(m: MediaFrameMetaData, withPixels = true) {
    composition.updateFromMeta(m);
    ring.pushMeta(m);
    if (withPixels) ring.pushJpeg(m.seq, Date.now(), new Uint8Array([m.seq]));
  }
  add(meta(1));
  ring.setAxElements(table(1));
  const commands: ComputerCommandsData[] = [];
  const sink: PlannerDispatchSink = {
    sendLabelUpdated() {},
    sendSafetyStarted() {},
    sendSafetyFinished() {},
    sendConfirmRequest() {},
    sendSay() {},
    sendInkClear() {},
    sendInkDraw() {},
    sendCommands(d) {
      commands.push(d);
      planner.handleCommandResult({
        cmd_id: d.cmd_id,
        ok: true,
        status: "succeeded",
        received_monotonic_ms: 170,
        completed_monotonic_ms: 205,
      });
      return true;
    },
    ...overrides,
  };
  const planner = new PlannerLoop({
    model: {
      provider: "codex-cli",
      id: "test",
      model: "gpt-6.1-terra",
      supportsVision: true,
      planStream,
    },
    composition,
    frameRing: ring,
    fence: new DisplayFrameFence(composition),
    sink,
    safetyGate: new SafetyGate(),
    getCompanionCapabilities: () =>
      new Set([
        "safety_guardian_v1",
        ...(legacyGuardian ? [] : ["guardian_patch_v1"]),
        "post_state",
        ...capabilities,
      ]),
    awaitCommandResults: true,
    commandResultTimeoutMs: 120,
    settleTimeoutMs: 100,
    turnTimeoutMs,
  });
  return { add, ring, planner, commands };
}

function calculatorControls(value: string): AxElementEntry[] {
  return [
    ...["All Clear", "9", "8", "Multiply", "Equals"].map((name, i) => ({
      n: i + 1,
      name,
      role: "AXButton",
      actions: ["AXPress"],
      bounds: [160 + i * 50, 210, 40, 32] as const,
    })),
    ...["\u200e98\u200e\u00d7\u200e98", value].map((value, i) => ({
      n: i + 11,
      name: "",
      value,
      role: "AXStaticText",
      actions: [],
      bounds: [160, 125 + i * 30, 120, 26] as const,
    })),
  ];
}

describe("confirmed application transition", () => {
  const calculator = "com.apple.calculator";
  const request = {
    ...params,
    userText: "\u5e2e\u6211\u6253\u5f00\u8ba1\u7b97\u5668\u8ba1\u7b97 98*98",
    targetPid: 10,
    targetBundleId: "test",
    maxTurns: 4,
  };
  function launch(
    options: {
      receipt?: "no_pid" | "wrong_pid" | "wrong_app" | "skipped" | "unfocused";
      wrongFrame?: Partial<MediaFrameMetaData>;
      early?: boolean;
      delayedCapture?: boolean;
      keypad?: boolean;
      skipAt?: number;
      app?: string;
      editor?:
        | "valid"
        | "search"
        | "old"
        | "missing"
        | "wrongDate"
        | "changed"
        | "unsupported";
      userText?: string;
      plans?: string[];
      browser?: "success" | "replaced" | "unsupported" | "lost";

      plan?: string;
      switchedBack?: boolean;
      takeover?: boolean;
    } = {},
  ) {
    const sent: ComputerCommandsData[] = [];
    const inputs: number[] = [];
    const captures: string[] = [];
    const destination = options.browser
      ? "com.google.Chrome"
      : (options.app ?? calculator);
    const metaFor = (seq: number, override?: Partial<MediaFrameMetaData>) =>
      meta(seq, {
        frame_gen: 2,
        capture_pid: 20,
        capture_bundle_id: destination,
        frontmost_bundle_id: destination,
        tile_budget_tier: "standard",
        ...override,
      });
    function observe(m: MediaFrameMetaData) {
      add(m);
      planner.onDisplayOrAppStateChanged(
        m.frame_gen,
        m.frontmost_bundle_id,
        m.request_id,
        m,
      );
      ring.setAxElements({
        ...table(m.seq, m.capture_pid),
        target_bundle_id: m.capture_bundle_id!,
        ...(options.browser
          ? {
              elements: [
                {
                  role: "AXTextField",
                  n: 7,
                  enabled: true,
                  name: "Address and search bar",
                  actions: [],
                  is_focused_editable:
                    sent.length > 1 && options.browser !== "lost",
                  value:
                    sent.length >= 3
                      ? options.browser === "replaced"
                        ? "Different"
                        : "Ada Lovelace"
                      : "",
                  bounds: [160, 140, 425, 28] as const,
                },
              ],
            }
          : {}),
        ...(options.editor && options.editor !== "missing"
          ? {
              chain_id: "draft-1",
              elements:
                sent.length === 1 && options.editor !== "old"
                  ? table(m.seq).elements
                  : [
                      {
                        n: 6,
                        name:
                          sent.length >= 4
                            ? options.editor === "wrongDate"
                              ? "Meeting December 24"
                              : String(sent[2]?.cmds[0]?.args[0] ?? "")
                            : options.editor === "search"
                              ? "Search"
                              : "Title",
                        value:
                          sent.length >= 3 && sent.length < 4
                            ? options.editor === "changed"
                              ? "different"
                              : String(sent[2]?.cmds[0]?.args[0] ?? "")
                            : "",
                        role:
                          sent.length >= 4
                            ? "AXRow"
                            : destination === "com.apple.Notes"
                              ? "AXTextArea"
                              : "AXTextField",
                        is_focused_editable: sent.length < 4,
                        enabled: true,
                        actions: [],
                        bounds: [120, 200, 290, 40] as const,
                      },
                    ],
            }
          : {}),
        ...(options.keypad
          ? {
              elements: calculatorControls(
                sent.length === (options.skipAt ? 9 : 8) ? "9,604" : "0",
              ),
            }
          : {}),
      });
    }
    const { planner, add, ring } = fixture(
      async function* (input) {
        inputs.push(input.frameMeta!.seq);
        if (options.switchedBack) observe(meta(6, { frame_gen: 2 }));
        yield options.plans?.[inputs.length - 1] ??
          options.plan ??
          (inputs.length === 1 ? "press return\n" : "done\n");
      },
      {
        sendCommands(data) {
          sent.push(data);
          const opened = data.cmds[0]!.verb === "open";
          if (opened && options.early) observe(metaFor(2));
          if (opened && options.takeover)
            planner.cancelActiveTurn("user_takeover");
          const ok =
            (!opened || options.receipt !== "skipped") &&
            sent.length !== options.skipAt;
          planner.handleCommandResult({
            cmd_id: data.cmd_id,
            ok,
            status: ok ? "succeeded" : "skipped",
            code: ok ? undefined : "stale_context",
            observed: opened
              ? {
                  open:
                    options.receipt === "wrong_app" ? "another" : destination,
                  ...(options.receipt === "no_pid"
                    ? {}
                    : {
                        open_pid: options.receipt === "wrong_pid" ? "21" : "20",
                      }),
                }
              : undefined,
            post_state:
              opened && options.receipt !== "unfocused"
                ? { app_activated: destination }
                : {},
            completed_monotonic_ms: opened ? 212 : 240 + sent.length * 100,
          });
          if (!opened && ok) observe(metaFor(3 + sent.length));
          return true;
        },
        sendInspectRequest(msg) {
          if (msg.request_id.startsWith("retry-") && options.skipAt) {
            if (sent.length === 1)
              observe(meta(3, { request_id: msg.request_id }));
            else
              observe(metaFor(3 + sent.length, { request_id: msg.request_id }));
            return true;
          }
          if (!msg.request_id.startsWith("launch-")) return false;
          expect(msg.tier).toBe("standard");
          captures.push(msg.request_id);
          if (options.delayedCapture && captures.length === 1) {
            // macOS discarded the still taken across the foreground transition.
            observe(metaFor(3));
            return true;
          }
          observe(
            metaFor(4, { request_id: msg.request_id, ...options.wrongFrame }),
          );
          return true;
        },
      },
      1400,
      options.browser && options.browser !== "unsupported"
        ? ["browser_address_focus_v1"]
        : options.editor !== "unsupported"
          ? ["item_editor_focus_v1"]
          : [],
    );
    return {
      run: () =>
        planner.runTurn({
          ...request,
          userText: options.browser
            ? "Open Chrome and search for Ada Lovelace"
            : (options.userText ?? request.userText),
          maxTurns: options.browser || options.app ? 6 : request.maxTurns,
        }),
      sent,
      inputs,
      captures,
    };
  }
  it.each([true, false])(
    "opens once and plans only on a verified new target, early frame = %s",
    async (early) => {
      const { run, sent, inputs } = launch({ early, keypad: true });
      const result = await run();
      expect(sent[0]?.cmds[0]?.verb).toBe("open");
      expect(sent.slice(1).map((d) => d.cmds[0]!.element?.index)).toEqual([
        1, 2, 3, 4, 2, 3, 5,
      ]);
      expect(sent[1]).toMatchObject({
        input_capture_pid: 20,
        target_bundle_id: calculator,
        frame_gen: 2,
        frame_seq: 4,
      });
      expect(inputs).toEqual([]);
      expect(result.ok).toBe(true);
    },
  );
  it("reissues only the still if the first target frame arrives during a cold launch", async () => {
    const { run, sent, captures } = launch({
      keypad: true,
      delayedCapture: true,
    });
    const result = await run();
    expect(result.ok, result.error).toBe(true);
    expect(new Set(captures).size).toBe(2);
    expect(sent.filter((d) => d.cmds[0]?.verb === "open")).toHaveLength(1);
    expect(sent.slice(1).map((d) => d.cmds[0]?.element?.index)).toEqual([
      1, 2, 3, 4, 2, 3, 5,
    ]);
    expect(sent[1]?.frame_seq).toBe(4);
  });
  it.each([1, 2, 3])(
    "rebinds only an unapplied launch or first key, skip at %s",
    async (skipAt) => {
      const { run, sent } = launch({ keypad: true, skipAt });
      const result = await run();
      expect(result.ok, result.error).toBe(skipAt < 3);
      expect(sent.filter((d) => d.cmds[0]?.verb === "open")).toHaveLength(
        skipAt === 1 ? 2 : 1,
      );
      expect(
        sent
          .filter((d) => d.cmds[0]?.verb === "press")
          .map((d) => d.cmds[0]?.element?.index),
      ).toEqual(
        skipAt === 1
          ? [1, 2, 3, 4, 2, 3, 5]
          : skipAt === 2
            ? [1, 1, 2, 3, 4, 2, 3, 5]
            : [1, 2],
      );
    },
  );
  it.each(["success", "unsupported", "replaced", "lost"] as const)(
    "binds each browser query step to its current editor: %s",
    async (browser) => {
      const { run, sent } = launch({
        browser,
        plans: [
          'press cmd+l\ntype "Ada Lovelace"\npress return\n',
          'type "Ada Lovelace"\npress return\n',
          "press return\n",
          "done\n",
        ],
        plan: "done\n",
      });
      const result = await run();
      expect(result.ok, result.error).toBe(browser === "success");
      if (browser === "unsupported") {
        expect(sent).toHaveLength(0);
        return;
      }
      const actions = sent.map((d) => d.cmds[0]!);
      expect(actions.map((a) => a.verb)).toEqual(
        ["open", "press", "type", "press"].slice(
          0,
          browser === "success" ? 4 : browser === "lost" ? 2 : 3,
        ),
      );
      expect(actions[1]?.input_focus).toBeUndefined();
      if (browser !== "lost")
        expect(actions[2]?.input_focus).toEqual({
          table_id: "table-5",
          index: 7,
        });
      if (browser === "success")
        expect(actions[3]?.input_focus).toEqual({
          table_id: "table-6",
          index: 7,
        });
    },
  );
  it.each(["com.apple.iCal", "com.apple.reminders"])(
    "rejects typing into search as proof of a new item in %s",
    async (app) => {
      const userText =
        app === "com.apple.iCal"
          ? "open Calendar and create a meeting on December 23"
          : "open Reminders and add a reminder to call Pat";
      const { run } = launch({
        app,
        userText,
        plans: ['type "Meeting"\n', "done\n"],
      });
      expect((await run()).ok).toBe(false);
    },
  );
  it.each([
    [
      "com.apple.iCal",
      "Open Calendar and create a meeting on December 23",
      true,
    ],
    [
      "com.apple.reminders",
      "Open Reminders and add a reminder to call Pat",
      true,
    ],
    ["com.apple.Notes", "Open Notes and write a short poem", false],
  ] as const)(
    "requires a new editor and the requested commit for %s",
    async (app, userText, commit) => {
      const content =
        app === "com.apple.iCal"
          ? "Meeting December 23"
          : app === "com.apple.reminders"
            ? "Call Pat"
            : "Clouds gather. Rain falls.";
      const { run, sent } = launch({
        app,
        userText,
        editor: "valid",
        plans: [
          "press cmd+n\n",
          'type "' + content + '"\n',
          ...(commit ? ["press return\n"] : []),
          "done\n",
        ],
      });
      const result = await run();
      expect(result.ok, result.error).toBe(true);
      expect(sent[2]?.cmds[0]?.input_focus).toEqual({
        table_id: "table-5",
        index: 6,
      });
      if (commit)
        expect(sent[3]?.cmds[0]?.input_focus).toEqual({
          table_id: "table-6",
          index: 6,
        });
      expect(sent.map((d) => d.cmds[0]?.verb)).toEqual([
        "open",
        "press",
        "type",
        ...(commit ? ["press"] : []),
      ]);
    },
  );
  it.each([
    "unsupported",
    "search",
    "old",
    "missing",
    "changed",
    "wrongDate",
    "wrongContent",
  ] as const)(
    "refuses a new event without a verified editor, title and date: %s",
    async (reason) => {
      const { run, sent } = launch({
        app: "com.apple.iCal",
        editor: reason === "wrongContent" ? "valid" : reason,
        userText: "Open Calendar and create a meeting on December 23",
        plans: [
          "press cmd+n\n",
          reason === "wrongContent"
            ? 'type "Other December 24"\n'
            : 'type "Meeting December 23"\n',
          "press return\n",
          "done\n",
        ],
      });
      const result = await run();
      expect(result.ok).toBe(false);
      expect(sent.filter((d) => d.cmds[0]?.verb === "type")).toHaveLength(
        ["changed", "wrongDate"].includes(reason) ? 1 : 0,
      );
      if (reason !== "wrongDate")
        expect(sent.some((d) => d.cmds[0]?.args[0] === "return")).toBe(false);
    },
  );
  it("does not accept Return alone as a calculation", async () => {
    const { run, sent } = launch();
    expect((await run()).ok).toBe(false);
    expect(sent.filter((d) => d.cmds[0]?.verb === "open")).toHaveLength(1);
  });
  it.each([
    "no_pid",
    "wrong_pid",
    "wrong_app",
    "skipped",
    "unfocused",
  ] as const)("does not transfer on %s", async (receipt) => {
    const { run, sent, inputs } = launch({ receipt, early: true });
    expect((await run()).ok).toBe(false);
    expect(sent.map((d) => d.cmds[0]!.verb)).toEqual(["open"]);
    expect(inputs).toHaveLength(0);
  });
  it.each([
    { display_id: 3 },
    { scale: 1 },
    { secure_input: true },
    { exclusion_epoch: 5 },
    { capture_pid: 87 },
    { frontmost_bundle_id: "another" },
    { capture_bundle_id: "another" },
    { active_display_rect: [110, 100, 800, 450] as const },
    { interruption_revision: 3 },
    { capture_monotonic_ms: 200 },
    { request_id: "other" },
    { tile_budget_tier: "inspect" as const },
  ])(
    "keeps the original fence if the target or observation is inconsistent, %j",
    async (wrongFrame) => {
      const { run, sent, inputs } = launch({ wrongFrame, early: true });
      expect((await run()).ok).toBe(false);
      expect(sent.map((d) => d.cmds[0]!.verb)).toEqual(["open"]);
      expect(inputs).toHaveLength(0);
    },
  );
  it.each([
    { takeover: true },
    { switchedBack: true },
    { plan: "done\n" },
    { plan: 'open "Calculator"\ndone\n' },
  ])(
    "doesn't replay open or finish the rest of the task prematurely, %j",
    async (options) => {
      const { run, sent } = launch(options);
      expect((await run()).ok).toBe(false);
      expect(sent.map((d) => d.cmds[0]!.verb)).toEqual(["open"]);
    },
  );
});

describe("failed input receipts", () => {
  it("bounds repeated failed clicks even when no input was delivered", async () => {
    const sent: string[] = [];
    const { planner, add } = fixture(
      async function* () {
        yield "click #1\n";
      },
      {
        sendCommands(data) {
          sent.push(data.cmd_id);
          planner.handleCommandResult({
            cmd_id: data.cmd_id,
            ok: false,
            status: "error",
            code: "execution_failed",
            error: "screen_edge",
            completed_monotonic_ms: sent.length * 100 + 10,
          });
          add(meta(sent.length + 1));
          return true;
        },
      },
    );
    const result = await planner.runTurn({ ...params, maxTurns: 10 });
    expect(result.ok).toBe(false);
    expect(sent.length).toBeGreaterThan(0);
    expect(sent.length).toBeLessThanOrEqual(3);
  });
  it("never turns an explicit unverified verdict into success", async () => {
    const { planner } = fixture(async function* () {
      yield 'done "unverified"\n';
    });
    expect(await planner.runTurn(params)).toMatchObject({
      ok: false,
      errorCode: "unverified_result",
    });
  });
});

describe("Calculator receipt and display verification", () => {
  const app = "com.apple.calculator";
  it("refuses completion after one digit when the clear control is missing", async () => {
    let calls = 0;
    let count = 0;
    const { planner, add, ring } = fixture(
      async function* () {
        yield calls++ === 0 ? "press #2\n" : "done\n";
      },
      {
        sendCommands(d) {
          count++;
          planner.handleCommandResult({
            cmd_id: d.cmd_id,
            ok: true,
            status: "succeeded",
            completed_monotonic_ms: 215,
          });
          render(3);
          return true;
        },
      },
    );
    function render(seq: number) {
      add(meta(seq, { capture_bundle_id: app, frontmost_bundle_id: app }));
      ring.setAxElements({
        ...table(seq),
        target_bundle_id: app,
        elements: calculatorControls("9").slice(1),
      });
    }
    render(2);
    const result = await planner.runTurn({
      ...params,
      userText: "\u8ba1\u7b9798*98",
      maxTurns: 3,
    });
    expect(count).toBe(1);
    expect(result.ok).toBe(false);
  });
  it("rescans a stale keypad before a spoken calculation and never reuses old handles", async () => {
    const sent: number[] = [];
    const { planner, add, ring } = fixture(
      async function* () {
        yield 'done "unverified"\n';
      },
      {
        sendInspectRequest(data) {
          if (data.ax_frame_seq !== 3) return false;
          render(3, false);
          return true;
        },
        sendCommands(d) {
          sent.push(d.cmds[0]!.element!.index);
          planner.handleCommandResult({
            cmd_id: d.cmd_id,
            ok: true,
            status: "succeeded",
            completed_monotonic_ms: 100 * (sent.length + 2) + 10,
          });
          render(3 + sent.length, true);
          return true;
        },
      },
    );
    function render(seq: number, pixels: boolean) {
      if (pixels)
        add(meta(seq, { capture_bundle_id: app, frontmost_bundle_id: app }));
      ring.setAxElements({
        ...table(seq),
        target_bundle_id: app,
        elements: calculatorControls(sent.length === 7 ? "9604" : "0"),
      });
    }
    render(2, true);
    add(meta(3, { capture_bundle_id: app, frontmost_bundle_id: app }));
    const result = await planner.runTurn({
      ...params,
      userText: "\u8ba1\u7b97 98 \u4e58\u4ee5 98",
      fromSpeech: true,
      maxTurns: 3,
    });
    expect(result.ok, result.error).toBe(true);
    expect(sent).toEqual([1, 2, 3, 4, 2, 3, 5]);
  });
  it.each([
    ["\u8ba1\u7b97 98*98", true],
    [
      "\u8ba1\u7b97\u4e5d\u5341\u516b\u4e58\u4ee5\u4e5d\u5341\u516b\u3002",
      true,
    ],
    ["compute 98 \u00d7 98", true],
    ["calculate 98*98", false],
  ] as const)(
    "binds %s to a fresh calculator readback, match=%s",
    async (userText, match) => {
      const replies: string[] = [];
      const presses: number[] = [];
      let calls = 0;
      const { planner, add, ring } = fixture(
        async function* () {
          calls++;
          yield "done\n";
        },
        {
          sendSay(text) {
            replies.push(text);
          },
          sendCommands(d) {
            const button = d.cmds[0]!.element?.index;
            if (button) presses.push(button);
            planner.handleCommandResult({
              cmd_id: d.cmd_id,
              ok: true,
              status: "succeeded",
              completed_monotonic_ms: 100 * (presses.length + 1) + 10,
            });
            render(presses.length + 2);
            return true;
          },
        },
      );
      function render(seq: number) {
        add(meta(seq, { capture_bundle_id: app, frontmost_bundle_id: app }));
        ring.setAxElements({
          ...table(seq),
          target_bundle_id: app,
          elements: calculatorControls(match ? "\u200e9,604" : "0"),
        });
      }
      render(2);
      const result = await planner.runTurn({
        ...params,
        userText,
        maxTurns: 4,
      });
      expect(presses).toEqual([1, 2, 3, 4, 2, 3, 5]);
      expect(result.ok).toBe(match);
      expect(replies).toEqual([]);
      if (match) expect(calls).toBe(0);
    },
  );
});

describe("current mail targets", () => {
  const app = "com.apple.mail";
  const request = "Read the first message in my inbox and send a reply.";
  const inbox: AxElementEntry = {
    n: 1,
    name: "Inbox",
    role: "AXRow",
    enabled: true,
    actions: [],
    bounds: [100, 100, 200, 50],
    is_selectable_row: true,
  };
  const editor: AxElementEntry = {
    n: 1,
    name: "Subject",
    role: "AXTextField",
    enabled: true,
    actions: [],
    bounds: inbox.bounds,
    is_focused_editable: true,
  };
  const button: AxElementEntry = {
    n: 1,
    name: "Inbox",
    role: "AXButton",
    bounds: inbox.bounds,
    actions: ["AXPress"],
  };

  function mail(
    command: string,
    elements: readonly AxElementEntry[],
    opts: {
      app?: string;
      legacy?: boolean;
      multiDisplay?: boolean;
      approve?: boolean;
      replan?: boolean;
      advance?: "before_plan" | "during_plan";
      focusChangedAtApproval?: boolean;
      before?: Partial<AxElementsData>;
      rescan?: Partial<AxElementsData>;
      after?: Partial<AxElementsData>;
      switchDisplay?: boolean;
    } = {},
  ) {
    const bundle = opts.app ?? app;
    const frame = meta(2, {
      frontmost_bundle_id: bundle,
      capture_bundle_id: bundle,
      displays: opts.multiDisplay
        ? [
            { display_id: 2, rect: [100, 100, 800, 450], scale: 2 },
            { display_id: 3, rect: [900, 100, 800, 450], scale: 2 },
          ]
        : [],
    });
    const scan: AxElementsData = {
      ...table(2),
      chain_id: opts.legacy ? undefined : "mail-1",
      target_bundle_id: bundle,
      elements,
    };
    const checks: string[] = [];
    const rescans: (number | undefined)[] = [];
    const prompts: ReturnType<typeof buildFencedPlannerPrompt>[] = [];
    const { planner, ring, add, commands } = fixture(
      async function* (input) {
        prompts.push(buildFencedPlannerPrompt(input));
        if (prompts.length > 1) {
          yield 'say "The draft changed."\n';
          return;
        }
        if (opts.advance === "during_plan") add({ ...frame, seq: 3 });
        if (opts.before) ring.setAxElements({ ...scan, ...opts.before });
        yield command + "\n";
      },
      {
        sendConfirmRequest(id, cmd, _text, _ttl, binding) {
          checks.push(binding.command.verb);
          if (opts.focusChangedAtApproval)
            ring.setAxElements({
              ...scan,
              table_id: "switched",
              elements: [editor],
            });
          const approved = opts.approve ?? opts.focusChangedAtApproval ?? false;
          queueMicrotask(() =>
            planner.handleConfirmResponse({
              confirm_id: id,
              cmd_id: cmd,
              check_id: binding.check_id,
              approved,
              source: approved ? "tab" : "cancel",
            }),
          );
        },
        sendInspectRequest({ ax_frame_seq }) {
          rescans.push(ax_frame_seq);
          if (opts.replan && ax_frame_seq === undefined) {
            add({ ...frame, seq: 3, capture_monotonic_ms: 300 });
            ring.setAxElements({
              ...scan,
              ...opts.before,
              table_id: "replan",
              frame_seq: 3,
            });
            return true;
          }
          if (opts.switchDisplay) add({ ...frame, frame_gen: 2, seq: 3 });
          if (opts.rescan)
            ring.setAxElements({
              ...scan,
              table_id: "refreshed",
              ...opts.rescan,
            });
          return true;
        },
        sendSafetyFinished(_id, _decision, _check, state) {
          if (opts.after && state === "allowed")
            ring.setAxElements({ ...scan, ...opts.after });
        },
      },
      1500,
      ["select", "set_value", "menu"],
    );
    add(frame);
    ring.setAxElements(scan);
    if (opts.advance === "before_plan") add({ ...frame, seq: 3 });
    return {
      checks,
      commands,
      rescans,
      prompts,
      act: (userText = request) =>
        planner.runTurn({ ...params, userText, maxTurns: opts.replan ? 2 : 1 }),
    };
  }

  it.each([
    ["select #1", inbox],
    ["select #1", { ...inbox, role: "AXCell", name: "Project update" }],
    ["press #1", button],
    ["click 50 50", { ...button, role: "AXLink" }],
  ] as const)(
    "permits a verified reading step using %s",
    async (action, element) => {
      const t = mail(action, [element]);
      await t.act();
      expect(t.checks).toEqual([]);
      expect(t.rescans).toEqual([]);
      expect(t.commands).toHaveLength(1);
      if (action === "select #1") {
        expect(t.prompts[0]?.system).toContain("select #5");
        expect(t.prompts[0]?.user).toContain("(selectable row)");
        expect(t.commands[0]?.cmds[0]).toMatchObject({
          verb: "select",
          element: { index: 1, table_id: "table-2" },
        });
      }
    },
  );

  it("drops same-chunk presses and completion after a mail selection changes focus", async () => {
    const t = mail('select #1\npress #2\ndone "Read"', [
      inbox,
      { ...button, n: 2, name: "Next message" },
    ]);
    const result = await t.act();
    expect(t.checks).toEqual([]);
    expect(result.records.map((r) => r.command.verb)).toEqual(["select"]);
    expect(t.commands).toHaveLength(1);
  });

  it("previews a sensitive action and finishes a dry run without a live process", async () => {
    const { add, ring, planner } = fixture(async function* () {
      yield 'say "Preview"\nmove 500 400\npress cmd+delete\nclick 500 400 left\ndone "Finished"\n';
    });
    add(meta(2, { capture_pid: undefined }));
    ring.setAxElements(table(2));
    const result = await planner.runTurn({
      ...params,
      mode: "dry-run",
      userText: "preview delete",
    });
    expect(
      result.records.find((r) => r.command.verb === "press"),
    ).toMatchObject({
      verdict: { outcome: "would_confirm" },
      executed: true,
    });
    expect(result.records.at(-1)?.command.verb).toBe("done");
    expect(result.ok).toBe(true);
  });

  it.each([
    ["select #1", { ...inbox, is_selectable_row: false }],
    ["select #1", { ...inbox, enabled: undefined }],
    ["select #1", { ...inbox, is_default: true }],
    ["select #1", { ...inbox, in_dialog: true }],
    ["select #1", { ...inbox, name: "Delete" }],
    ["click 50 50", inbox],
    ["press #1", { ...button, name: "OK", is_default: true, in_dialog: true }],
    ["press #1", { ...button, name: "Send" }],
    ["press #1", { ...button, name: "\u5220\u9664" }],
  ] as const)(
    "keeps confirmation on %s over a risky or unverified control",
    async (action, item) => {
      const t = mail(action, [item]);
      await t.act();
      expect(t.checks).toHaveLength(1);
      expect(t.commands).toEqual([]);
    },
  );

  it("never transfers a row selection proof to another app or its inline Send button", async () => {
    const other = mail("select #1", [inbox], { app: "com.example.mail" });
    const child = mail("click 50 50", [
      inbox,
      { ...button, n: 2, name: "\u53d1\u9001", bounds: [110, 110, 30, 30] },
    ]);
    for (const t of [other, child]) {
      await t.act();
      expect(t.checks).toHaveLength(1);
      expect(t.commands).toEqual([]);
    }
  });

  it("keeps verified legacy Inbox controls without granting new privileges to unchained hints", async () => {
    for (const [command, item, needsApproval] of [
      ["press #1", button, false],
      ["select #1", inbox, true],
      ["press delete", editor, true],
    ] as const) {
      const t = mail(command, [item], { legacy: true });
      await t.act();
      expect(t.checks.length).toBe(Number(needsApproval));
      expect(t.commands.length).toBe(Number(!needsApproval));
    }
  });

  it.each(["org.mozilla.thunderbird", "com.microsoft.Outlook", app])(
    "distinguishes deleting mail from editing a character in %s",
    async (bundle) => {
      for (const [el, confirm] of [
        [editor, false],
        [inbox, true],
      ] as const) {
        const t = mail("press delete", [el], { app: bundle });
        await t.act("Work through my inbox.");
        expect(t.checks.length).toBe(Number(confirm));
        expect(t.commands.length).toBe(Number(!confirm));
      }
    },
  );

  it.each([
    "ctrl+enter",
    "control+return",
    "cmd+shift+d",
    "cmd+delete",
    "shift+delete",
  ])("never uses editing focus as authority for %s", async (key) => {
    const t = mail("press " + key, [editor]);
    await t.act();
    expect(t.checks).toEqual(["press"]);
    expect(t.commands).toEqual([]);
  });

  it("uses one read-only recheck to identify an Inbox link before pressing it", async () => {
    const t = mail("click 50 50", [], { rescan: { elements: [button] } });
    await t.act();
    expect(t.rescans).toEqual([2]);
    expect(t.checks).toEqual([]);
    expect(t.commands).toHaveLength(1);
  });

  it.each([
    { target_pid: 999 },
    { target_bundle_id: "unknown" },
    { truncated: true },
    { frame_seq: 3 },
  ])(
    "rejects a mismatched rescan before asking for approval (%j)",
    async (change) => {
      const t = mail("click 50 50", [], {
        approve: true,
        rescan: { elements: [button], ...change },
      });
      const result = await t.act();
      expect(t.rescans).toEqual([2]);
      expect(t.checks).toEqual([]);
      expect(result.records[0]?.commandResult?.code).toBe("stale_context");
      expect(t.commands).toEqual([]);
    },
  );

  it.each([undefined, { elements: [{ ...button, name: "Send" }] }])(
    "does not treat missing controls or a Send button as safe (%j)",
    async (rescan) => {
      const t = mail("click 50 50", [], { rescan });
      await t.act();
      expect(t.rescans).toEqual([2]);
      expect(t.checks).toHaveLength(1);
      expect(t.commands).toEqual([]);
    },
  );

  it("does not borrow a named control from before a process change", async () => {
    const t = mail("press #1", [button], {
      approve: true,
      before: { target_pid: 999 },
    });
    const result = await t.act();
    expect(t.checks).toEqual([]);
    expect(result.records[0]?.commandResult?.code).toBe("stale_context");
    expect(t.commands).toEqual([]);
  });

  it("never transfers a named coordinate click to a different control with the same caption", async () => {
    const t = mail("click 50 50", [{ ...button, ax_identifier: "inbox-one" }], {
      before: {
        table_id: "changed",
        elements: [{ ...button, ax_identifier: "inbox-two" }],
      },
    });
    const r = await t.act();
    expect(r.records[0]?.commandResult?.code).toBe("stale_context");
    expect(t.commands).toEqual([]);
  });

  it("repairs a suppressed duplicate mail table before exposing its handles", async () => {
    const t = mail("select #1", [inbox], {
      advance: "before_plan",
      rescan: { frame_seq: 3 },
    });
    await t.act();
    expect(t.rescans).toEqual([3]);
    expect(t.checks).toEqual([]);
    expect(t.commands[0]?.frame_seq).toEqual(3);
    expect(t.commands[0]?.cmds[0]?.element?.table_id).toBe("refreshed");
  });

  it.each(["select #1", "press #1"])(
    "keeps the original %s handle on an equivalent newer observation",
    async (command) => {
      const target = command === "select #1" ? inbox : button;
      const t = mail(command, [target], {
        advance: "during_plan",
        rescan: { frame_seq: 3, elements: [{ ...target }] },
      });
      await t.act();
      expect(t.rescans).toEqual([3]);
      expect(t.checks).toEqual([]);
      expect(t.commands[0]?.frame_seq).toBe(2);
      expect(t.commands[0]?.cmds[0]?.element).toEqual({
        table_id: "table-2",
        index: 1,
      });
    },
  );

  it.each([{ chain_id: "mail-2" }, { elements: [{ ...inbox, n: 17 }] }])(
    "rejects a replaced row under a fresh observation (%j)",
    async (replacement) => {
      const t = mail("select #1", [inbox], {
        advance: "during_plan",
        rescan: { frame_seq: 3, ...replacement },
      });
      await t.act();
      expect(t.commands).toEqual([]);
    },
  );

  it("rejects an identically named replacement mail window or control in the same frame", async () => {
    const panel = {
      ...button,
      n: 2,
      role: "AXWindow",
      name: "Mail",
      actions: [],
    };
    for (const elements of [
      [button, { ...panel, n: 3 }],
      [{ ...button, n: 3 }, panel],
    ]) {
      const t = mail("click 50 50", [button, panel], {
        before: { table_id: "replacement", elements },
      });
      await t.act();
      expect(t.commands).toEqual([]);
    }
  });

  it("rejects a lookalike inbox in another mail window", async () => {
    const panel = {
      ...button,
      n: 2,
      role: "AXWindow",
      name: "One",
      actions: [],
    };
    const t = mail("select #1", [inbox, panel], {
      advance: "during_plan",
      rescan: { frame_seq: 3, elements: [inbox, { ...panel, name: "Two" }] },
    });
    await t.act();
    expect(t.commands).toEqual([]);
  });

  it("cannot use a replaced row or a newly focused editor under a reused table ID", async () => {
    for (const [command, prior, replacement] of [
      ["select #1", inbox, { ...button, name: "Send" }],
      ["press delete", editor, { ...editor, name: "Body" }],
      ["press delete", inbox, editor],
    ] as const) {
      const t = mail(command, [prior], { before: { elements: [replacement] } });
      await t.act();
      expect(t.commands).toEqual([]);
    }
  });

  const draft = {
    ...button,
    n: 2,
    role: "AXWindow",
    name: "Draft",
    actions: [],
  };
  const send = { ...button, n: 4, name: "Send" };
  const mailWrites = [
    'type "hello"',
    'type #1 "hello"',
    'set_value #1 "hello"',
    "press x",
    "press cmd+v",
    "hold x",
    "focus #1",
    'menu "Edit > Paste"',
  ];
  it.each(mailWrites)(
    "never applies %s to a draft changed before or after assessment",
    async (command) => {
      for (const at of ["before", "after"] as const) {
        const t = mail(command, [editor, draft], {
          approve: true,
          [at]: {
            table_id: "replacement",
            elements: [
              { ...editor, n: 3 },
              { ...draft, n: 4 },
            ],
          },
        });
        const result = await t.act("Edit this draft.");
        expect(t.commands).toEqual([]);
        expect(result.records[0]?.commandResult?.code).toBe("stale_context");
      }
    },
  );

  it.each(mailWrites)(
    "retains %s when the active draft is unchanged",
    async (command) => {
      const t = mail(command, [editor, draft], { approve: true });
      await t.act("Edit this draft.");
      expect(t.commands[0]?.cmds[0]?.line).toBe(command);
    },
  );

  it.each([
    'type "hello"',
    'type #1 "hello"',
    'set_value #1 "hello"',
    "press cmd+v",
  ])("keeps %s available outside mail", async (command) => {
    const t = mail(command, [editor, draft], {
      app: "com.example.writer",
      after: { table_id: "another", elements: [{ ...editor }, { ...draft }] },
    });
    await t.act("Edit this draft.");
    expect(t.commands[0]?.cmds[0]?.line).toBe(command);
  });

  it.each([
    { elements: [{ ...editor, n: 3 }, draft] },
    { elements: [editor, { ...draft, n: 3 }] },
    { elements: [{ ...editor, is_focused_editable: false }, draft] },
    { chain_id: "another" },
    { target_pid: 11 },
    { truncated: true },
  ])(
    "blocks a same-frame text write on a changed mail context after assessment (%j)",
    async (after) => {
      const t = mail('type "hello"', [editor, draft], { after });
      const result = await t.act("Edit this draft.");
      expect(t.commands).toEqual([]);
      expect(result.records[0]?.commandResult?.code).toBe("stale_context");
    },
  );
  it.each([
    ["press ctrl+enter", { elements: [editor, { ...draft, n: 3 }, send] }],
    ["press cmd+return", { elements: [{ ...editor, n: 3 }, draft, send] }],
    ["press cmd+shift+d", { chain_id: "another" }],
    ["press delete", { elements: [inbox, draft, send] }],
    [
      "press backspace",
      { elements: [{ ...editor, is_focused_editable: false }, draft, send] },
    ],
    ["press #4", { elements: [{ ...editor, n: 5 }, draft, send] }],
    [
      "press ctrl+enter",
      { elements: [{ ...editor, value: "Another draft" }, draft, send] },
    ],
  ] as const)(
    "skips %s before soliciting approval for a changed draft (%j)",
    async (command, change) => {
      const t = mail(command, [editor, draft, send], {
        approve: true,
        before: { table_id: "switched", ...change },
      });
      const result = await t.act();
      expect(t.commands).toEqual([]);
      expect(t.checks).toEqual([]);
      expect(result.records[0]?.commandResult?.code).toBe("stale_context");
    },
  );

  it("replans from a new frame before asking to send a changed draft", async () => {
    const t = mail("press ctrl+enter", [editor, draft, send], {
      approve: true,
      replan: true,
      before: { table_id: "switched", elements: [inbox, draft, send] },
    });
    await t.act();
    expect(t.checks).toEqual([]);
    expect(t.rescans).toEqual([undefined]);
    expect(t.prompts).toHaveLength(2);
    expect(
      t.commands.flatMap((c) => c.cmds.map((cmd) => cmd.verb)),
    ).not.toContain("press");
  });

  it("sends only after confirmation if the draft and focus are unchanged", async () => {
    const t = mail("press ctrl+enter", [editor, draft, send], {
      approve: true,
      before: {
        table_id: "equivalent",
        elements: [{ ...editor }, { ...draft }, { ...send }],
      },
    });
    await t.act();
    expect(t.checks).toEqual(["press"]);
    expect(t.commands).toHaveLength(1);
  });

  it("keeps off-display controls out of the prompt without invalidating the current draft", async () => {
    const t = mail(
      "press ctrl+enter",
      [
        editor,
        draft,
        send,
        { ...draft, name: "Other display", n: 6, bounds: [980, 150, 100, 40] },
      ],
      { approve: true, multiDisplay: true },
    );
    await t.act();
    expect(t.prompts[0]?.user).not.toContain("Other display");
    expect(t.checks).toEqual(["press"]);
    expect(t.commands).toHaveLength(1);
  });

  it.each(["press delete", "press ctrl+enter", "press #1"])(
    "consumes stale approval when the mail focus changes before %s",
    async (command) => {
      const t = mail(command, [{ ...button, name: "Send" }], {
        focusChangedAtApproval: true,
      });
      const result = await t.act();
      expect(t.checks).toEqual(["press"]);
      expect(result.cancelledReason).toBe("stale_context");
      expect(t.commands).toEqual([]);
    },
  );

  it.each(["is_focused_editable", "is_selectable_row"])(
    "validates and tracks the native %s hint",
    (key) => {
      const scan = {
        ...table(2),
        target_bundle_id: app,
        elements: [{ ...inbox, [key]: false }],
      };
      const snapshot = (value: unknown) => ({
        ...scan,
        elements: [{ ...inbox, [key]: value }],
      });
      expect(AXTreeDiffer.materiallyChanged(scan, snapshot(true))).toBe(true);
      const read = (value: unknown) =>
        validateCompanionMessage({
          type: "ax.elements",
          seq: 1,
          ts: 123,
          id: "scan",
          data: snapshot(value),
        });
      expect(read(true).data).toEqual(snapshot(true));
      expect(() => read("true")).toThrow(/Invalid ax.elements/);
    },
  );

  it("does not spend a scan on ordinary non-mail navigation", async () => {
    const t = mail("click 50 50", [], { app: "test", advance: "before_plan" });
    await t.act("Navigate to the first item.");
    expect(t.rescans).toEqual([]);
    expect(t.commands).toHaveLength(1);
  });

  it("cannot accept a recheck from another display generation", async () => {
    const t = mail("click 50 50", [], {
      rescan: { frame_seq: 3, elements: [button] },
      switchDisplay: true,
    });
    await t.act();
    expect(t.rescans).toEqual([2]);
    expect(t.commands).toEqual([]);
  });

  it.each([
    ["select #1", inbox],
    ["press backspace", editor],
  ] as const)(
    "rechecks the exact table before dispatching %s",
    async (action, el) => {
      const t = mail(action, [el], { after: { elements: [button] } });
      const r = await t.act();
      expect(r.records[0]?.commandResult?.code).toBe("stale_context");
      expect(t.commands).toEqual([]);
    },
  );
});

describe("Field entry receipts", () => {
  const fill = "Fill in the Name field with Rose";
  const write = 'set_value #2 "Rose"';
  const type = 'type "Rose"';
  const save = "click #3";
  const savePoint = "click 1070 240";
  const namePoint = "click 660 240";
  type Pause = "takeover" | "speech" | "retry";

  async function runForm(
    steps: string[],
    options: {
      request?: string;
      pause?: Pause;
      fail?: "stale_context" | "execution_failed";
      screenshot?: boolean;
      fromSpeech?: boolean;
    } = {},
  ) {
    const sent: string[] = [];
    const states: (string | undefined)[] = [];
    let seq = 1;
    let index = 0;
    let paused = false;
    const { planner, ring, add } = fixture(
      async function* (input) {
        if (options.pause === "retry" && index === 1 && !paused) {
          paused = true;
          input.onRateLimited?.();
          yield 'type "stale"\n';
          return;
        }
        states.push(input.fieldEntry);
        yield (steps[index++] ?? "done") + "\n";
      },
      {
        sendInspectRequest({ request_id }) {
          observe({ request_id });
          return true;
        },
        sendCommands(d) {
          const cmd = d.cmds[0]!;
          sent.push(cmd.line);
          const failed = options.fail && sent.length === 1;
          planner.handleCommandResult({
            cmd_id: d.cmd_id,
            ok: !failed,
            status: failed
              ? options.fail === "stale_context"
                ? "skipped"
                : "error"
              : "succeeded",
            code: failed ? options.fail : "ok",
            completed_monotonic_ms: seq * 100 + 10,
          });
          if (options.pause === "takeover" && sent.length === 1) {
            planner.recordPhysicalInterrupt(seq * 100 + 30);
            planner.notifyUserInteraction("click", 9);
            observe({ interruption_revision: 9, resume_ready: true });
          } else if (options.pause === "speech" && sent.length === 1) {
            planner.holdExecution();
            observe();
            planner.releaseHold();
          } else observe();
          return true;
        },
      },
      1500,
      ["set_value", "menu"],
    );
    function observe(extra: Partial<MediaFrameMetaData> = {}) {
      const labels = options.screenshot
        ? [{ text: "\u4fdd\u5b58", bounds: [600, 206, 84, 25] as const }]
        : undefined;
      add(meta(++seq, { visual_labels: labels, ...extra }));
      ring.setAxElements({
        ...table(seq),
        elements: options.screenshot
          ? []
          : ["Company", "Name", "Save", "\u9886\u53d6\u4e00\u5f20"].map(
              (name, i) => ({
                n: i + 1,
                name,
                role: i >= 2 ? "AXButton" : "AXTextField",
                actions: i >= 2 ? ["AXPress"] : [],
                bounds: [150 + i * 205, 200, 150, 40] as const,
                is_default: i === 2,
              }),
            ),
      });
    }
    observe();
    const result = await planner.runTurn({
      ...params,
      userText: options.request ?? fill,
      fromSpeech: options.fromSpeech,
      maxTurns: steps.length + 2,
    });
    return { result, sent, states };
  }

  it.each([
    save,
    savePoint,
    "press #3",
    "press cmd+s",
    "press return",
    'menu "File > Save"',
  ])("blocks %s until the requested field was written", async (early) => {
    const { result, sent } = await runForm([early, write + "\n" + save], {
      request: fill + " and save",
    });
    expect(sent).toEqual([write, save]);
    expect(result.ok, result.error).toBe(true);
  });

  it("distinguishes a visible Save label from the initial field click without AX", async () => {
    const { result, sent } = await runForm(
      [savePoint, [namePoint, type, savePoint].join("\n")],
      {
        request:
          "\u8bf7\u5728\u59d3\u540d\u6846\u91cc\u586b\u5199 Rose\uff0c\u7136\u540e\u4fdd\u5b58\u3002",
        screenshot: true,
        fromSpeech: true,
      },
    );
    expect(sent).toEqual([namePoint, type, savePoint]);
    expect(result.ok, result.error).toBe(true);
  });

  it.each(["stale_context", "execution_failed"] as const)(
    "refuses Save and done after a write returned %s",
    async (fail) => {
      const { result, sent } = await runForm([write, save], {
        request: fill + " and save",
        fail,
      });
      expect(sent).toEqual([write]);
      expect(result.ok).toBe(false);
      const retry = await runForm([write, write + "\n" + save], {
        request: fill + " and save",
        fail,
      });
      expect(retry.sent).toEqual([write, write, save]);
      expect(retry.result.ok, retry.result.error).toBe(true);
    },
  );

  it("requires a write receipt even when saving was not requested", async () => {
    const wrong = await runForm(['set_value #1 "Rose"', "click #2"]);
    expect(wrong.sent).toEqual(["click #2"]);
    expect(wrong.result.ok).toBe(false);
    const skipped = await runForm([write], { fail: "stale_context" });
    expect(skipped.result.ok).toBe(false);
  });

  it.each(["takeover", "speech", "retry"] as const)(
    "invalidates field focus across %s, keeping a successful write",
    async (pause) => {
      const lost = await runForm(["click #2", type, write], { pause });
      expect(lost.states[1]).toBe("needs_focus");
      expect(lost.sent).toEqual(["click #2", write]);
      expect(lost.result.ok, lost.result.error).toBe(true);
      const written = await runForm([write, save], {
        pause,
        request: fill + " and save",
      });
      expect(written.states[1]).toBe("entered");
      expect(written.sent).toEqual([write, save]);
      expect(written.result.ok, written.result.error).toBe(true);
    },
  );

  it("distinguishes a dispatched save from insertion and never sends a second save", async () => {
    const { result, sent, states } = await runForm(
      [write + "\npress #3", "press #3", "done"],
      { request: fill + " and save once" },
    );
    expect(sent).toEqual([write, "press #3"]);
    expect(states[1]).toBe("save_sent");
    expect(result.ok).toBe(true);
    const unfinished = await runForm([write], {
      request: fill + " and save once",
    });
    expect(unfinished.states[1]).toBe("entered");
    expect(unfinished.result.ok).toBe(false);
  });

  it("limits repeated rejected activations even without a dispatch", async () => {
    const { result, sent, states } = await runForm(
      [write + "\npress #3", ...Array<string>(7).fill("press #3")],
      { request: fill + " and save once" },
    );
    expect(sent).toEqual([write, "press #3"]);
    expect(result.ok).toBe(false);
    expect(states.length).toBeLessThanOrEqual(4);
  });

  it.each(["press cmd+s", 'menu "File > Save"', "press return"])(
    "refuses a second save via %s after a successful click",
    async (extra) => {
      const { result, sent } = await runForm([write + "\n" + save, extra], {
        request: fill + " and save once",
      });
      expect(sent).toEqual([write, save]);
      expect(result.ok, result.error).toBe(true);
    },
  );

  it.each([
    ["press #3", "wrong_activation_target"],
    [savePoint, "wrong_activation_target"],
    ["click 1460 240 right", "primary_click_required"],
    ["drag 1460 240 1250 240", "primary_click_required"],
  ])(
    "reserves the single activation after rejecting %s",
    async (bad, reason) => {
      const { result, sent } = await runForm([bad, "press #4"], {
        request:
          "\u70b9\u51fb\u4e00\u6b21\u300c\u9886\u53d6\u4e00\u5f20\u300d\uff0c\u8bf7\u53ea\u70b9\u4e00\u6b21\u3002",
      });
      expect(sent).toEqual(["press #4"]);
      expect(result.records[0]?.verdict.reason).toBe(reason);
      expect(result.ok, result.error).toBe(true);
    },
  );

  it.each([
    "\u70b9\u51fb\u300c\u9886\u53d6\u4e00\u5f20\u300d\u4e00\u6b21",
    "\u70b9\u51fb\u4e00\u6b21\u300c\u9886\u53d6\u4e00\u5f20\u300d\uff0c\u4e0d\u8981\u518d\u6b21\u70b9\u51fb",
    "\u8bf7\u5355\u51fb\u300c\u9886\u53d6\u4e00\u5f20\u300d",
    "\u70b9\u51fb\u300c\u9886\u53d6\u4e00\u5f20\u300d\uff0c\u4ec5\u4e00\u6b21",
  ])("recognizes a single named activation in %s", async (request) => {
    const { sent, result } = await runForm(["press #4", "press #4"], {
      request,
    });
    expect(sent).toEqual(["press #4"]);
    expect(result.ok, result.error).toBe(true);
  });

  it.each([
    ["Click the Name field", "click #2"],
    ["Click Save", save],
    ["Press Command+S", "press cmd+s"],
  ])("does not infer a required edit for %s", async (request, action) => {
    const { result, sent } = await runForm([action], { request });
    expect(sent).toEqual([action]);
    expect(result.ok, result.error).toBe(true);
  });
});

describe("Command observations and receipts", () => {
  it.each(["clipped", "screen_edge", "pointer_position_required"] as const)(
    "drops the pending hold and requests a fresh image after %s",
    async (outcome) => {
      const sent: string[] = [];
      const seen: Array<[number | undefined, string]> = [];
      const { planner, add } = fixture(
        async function* (input) {
          seen.push([input.frameMeta?.seq, input.feedback?.join(" ") ?? ""]);
          if (input.turnNumber === 1) yield "move 320 2\nhold mouse left\n";
          else yield 'done "edge"\n';
        },
        {
          sendCommands(d) {
            sent.push(d.cmds[0]!.verb);
            const clipped = outcome === "clipped";
            planner.handleCommandResult({
              cmd_id: d.cmd_id,
              ok: clipped,
              status: clipped ? "succeeded" : "error",
              code: clipped ? "ok" : "execution_failed",
              error: clipped ? undefined : outcome,
              observed: clipped
                ? { pointer_clipped: "true", pointer_x: "320", pointer_y: "31" }
                : undefined,
              completed_monotonic_ms: 125,
            });
            add(meta(2));
            return true;
          },
        },
      );
      await planner.runTurn({
        ...params,
        userText: "Move above the document and hold",
        maxTurns: 2,
      });
      expect(sent).toEqual(["move"]);
      expect(seen[1]?.[0]).toBe(2);
      expect(seen[1]?.[1]).toContain("menu path");
    },
  );

  it("formats spoken digits only for a named field and keeps typed text unchanged", async () => {
    const seen: string[] = [];
    const { planner } = fixture(async function* (input) {
      seen.push(input.userText);
      yield 'done "checked"\n';
    });
    const field =
      "\u8bf7\u5728\u90e8\u95e8\u6846\u586b\u5199\u6570\u5b57\u516d\u5341\u4e94\u3002";
    const other =
      "\u5e2e\u6211\u8bfb\u51fa\u6570\u5b57\u516d\u5341\u4e94\u3002";
    await planner.runTurn({ ...params, userText: field, fromSpeech: true });
    await planner.runTurn({ ...params, userText: field });
    await planner.runTurn({ ...params, userText: other, fromSpeech: true });
    expect(seen).toEqual([
      "\u8bf7\u5728\u90e8\u95e8\u6846\u586b\u5199\u6570\u5b5765\u3002",
      field,
      other,
    ]);
  });

  it.each([
    ["press cmd+a\npress delete", [], "field_not_focused"],
    ["press delete", [], "field_not_focused"],
    ["hold cmd\npress v", ["hold"], "field_not_focused"],
    ["click 800 544\npress cmd+a", ["click"], "field_not_focused"],
    ["click #1\npress cmd+a", ["click"], "wrong_entry_field"],
    ['set_value #1 "Rose"', [], "wrong_entry_field"],
    ['type #2 "Rose"', [], "replace_entire_field"],
    ["click #3", [], "replace_before_save"],
    ["press cmd+s", [], "replace_before_save"],
    [
      "click #2\nmove 200 300\npress cmd+a\npress delete",
      ["click", "move"],
      "field_not_focused",
    ],
    [
      'set_value #2 "Rose"\npress tab\nclick #3',
      ["set_value", "press", "click"],
      undefined,
      true,
    ],
    [
      'set_value #2 "Rose"\npress tab\nset_value #2 "Rose"',
      ["set_value", "press"],
      "text_already_entered",
    ],
    [
      'set_value #2 "Rose"\npress tab\nset_value #2 "Rose"\nclick #3',
      ["set_value", "press"],
      "text_already_entered",
    ],
    [
      'set_value #2 "Rose"\nclick #3\nset_value #2 "Rose"',
      ["set_value", "click"],
      "text_already_entered",
      true,
    ],
    [
      'set_value #2 "Rose"\nset_value #2 "Rose"',
      ["set_value"],
      "text_already_entered",
    ],
    [
      'click #2\npress cmd+a\ntype "Rose"\nclick #3',
      ["click", "press", "type", "click"],
      undefined,
      true,
    ],
    ['set_value #2 "Rose"\nclick #3', ["set_value", "click"], undefined, true],
    [
      'set_value #2 "Rose"\npress cmd+s',
      ["set_value", "press"],
      undefined,
      true,
    ],
    ['set_value #2 "Rose"\nclick #1', ["set_value", "click"], undefined],
    ['set_value #2 "Rose"\ndone', ["set_value"], undefined],
  ] as const)(
    "checks replacement before dispatching %s",
    async (actions, expected, reason, saved: boolean = false) => {
      const sent: string[] = [];
      const { planner, add, ring } = fixture(
        async function* (input) {
          if (input.turnNumber === 1) yield actions + "\n";
          else yield "done\n";
        },
        {
          sendConfirmRequest(id, cmdId, _, _seconds, binding) {
            // Permit a held modifier in this isolated queue. It must not
            // let a subsequent paste reach an unrelated focused field.
            const held = binding?.command.verb === "hold";
            planner.handleConfirmResponse({
              confirm_id: id,
              approved: held,
              source: held ? "tab" : "cancel",
              cmd_id: cmdId,
              check_id: binding?.check_id,
            });
          },
          sendCommands(d) {
            const verb = d.cmds[0]!.verb;
            if (verb !== "release") sent.push(verb);
            const seq = sent.length + 1;
            planner.handleCommandResult({
              cmd_id: d.cmd_id,
              ok: true,
              status: "succeeded",
              post_state:
                verb === "set_value"
                  ? { value_changed: true, value_readback: "Rose" }
                  : {},
              completed_monotonic_ms: (seq - 1) * 100 + 5,
            });
            add(meta(seq));
            return true;
          },
        },
        1500,
        ["set_value"],
      );
      ring.setAxElements({
        ...table(1),
        elements: ["Company", "Name", "Save"].map((name, i) => ({
          n: i + 1,
          name,
          role: i === 2 ? "AXButton" : "AXTextField",
          value: i === 2 ? undefined : "Daisy",
          actions: i === 2 ? ["AXPress"] : [],
          bounds: [150 + i * 205, 200, 150, 40] as const,
        })),
      });
      const result = await planner.runTurn({
        ...params,
        userText: "Replace the entire Name field with Rose and save",
        maxTurns: 2,
        singleActionConfirmed: true,
      });
      expect(sent).toEqual(expected);
      expect(
        result.records.find((r) => r.verdict.rule === "text_focus")?.verdict
          .reason,
      ).toBe(reason);
      expect(result.ok, result.error).toBe(saved);
    },
  );

  it.each([
    ["click 860 438", true],
    ["wait 20", false],
  ] as const)(
    "checks the remaining save action after a duplicate write on a screenshot-only form (%s)",
    async (followUp, completed) => {
      const sent: string[] = [];
      const { planner, ring, add } = fixture(
        async function* (input) {
          if (input.turnNumber === 1)
            yield 'click 330 220\ntype "Rose"\ntype "Rose"\n';
          else if (input.turnNumber === 2) yield followUp + "\n";
          else yield "done\n";
        },
        {
          sendCommands(d) {
            sent.push(d.cmds[0]!.line);
            planner.handleCommandResult({
              cmd_id: d.cmd_id,
              ok: true,
              status: "succeeded",
              completed_monotonic_ms: sent.length * 100 + 5,
            });
            add(meta(sent.length + 1));
            return true;
          },
        },
      );
      ring.setAxElements({ ...table(1), elements: [] });
      const result = await planner.runTurn({
        ...params,
        userText:
          "\u8bf7\u5728\u90e8\u95e8\u6846\u586b\u5199 Rose\uff0c\u518d\u4fdd\u5b58\u3002",
        maxTurns: 3,
      });
      expect(sent).toEqual(["click 330 220", 'type "Rose"', followUp]);
      expect(result.ok, result.error).toBe(completed);
    },
  );

  it.each([
    ["\u5e2e\u6211\u9886\u4e24\u5f20\u7968\u3002", 'type #2 "invented"', true],
    ["Click the add button twice", 'set_value #2 "invented"', true],
    [
      "\u70b9\u51fb\u4e00\u6b21\u300c\u9886\u53d6\u4e00\u5f20\u300d\uff0c\u8bf7\u53ea\u70b9\u4e00\u6b21\u3002",
      'type #2 "invented"',
      true,
    ],
    ["\u70b9\u51fb\u4e00\u6b21\u9886\u53d6\u4e00\u5f20", "press cmd+v", true],
    ["Please click the counter once.", "press return", true],
    ["\u5e2e\u6211\u9886\u4e24\u5f20\u80f8\u724c\u3002", "click #2", true],
    ["Claim two tickets", "click 800 224", true],
    [
      "Collect two passes. The button moves each time, please verify the count.",
      'type #2 "invented"',
      true,
    ],
    [
      "\u8bf7\u9886\u53d6\u4e24\u5f20\u7968\u3002\u6bcf\u6b21\u70b9\u51fb\u540e\u4f4d\u7f6e\u4f1a\u53d8\uff0c\u8bf7\u786e\u8ba4\u6570\u91cf\u3002",
      'type #2 "invented"',
      true,
    ],
    ["Click New, then rename the title", 'set_value #2 "User"', false],
    ["Click Continue. Sign in to the next screen.", 'type #2 "User"', false],
    [
      "\u70b9\u51fb\u786e\u8ba4\uff0c\u7136\u540e\u628a\u59d3\u540d\u6539\u6210 User",
      'type #2 "User"',
      false,
    ],
    ["Click Next and enter a name in the field", 'type #2 "User"', false],
    [
      "\u70b9\u51fb\u4e0b\u4e00\u6b65\u518d\u586b\u5199\u59d3\u540d",
      'set_value #2 "User"',
      false,
    ],
  ] as const)(
    "limits an activation request without breaking mixed entry: %s",
    async (userText, write, blocked) => {
      const sent: string[] = [];
      const { planner, ring, add } = fixture(
        async function* (input) {
          expect(input.activationOnly).toBe(blocked);
          if (input.turnNumber === 1) yield "click #1\n" + write + "\n";
          else yield "done\n";
        },
        {
          sendCommands(d) {
            sent.push(d.cmds[0]!.verb);
            const seq = sent.length + 1;
            planner.handleCommandResult({
              cmd_id: d.cmd_id,
              ok: true,
              status: "succeeded",
              completed_monotonic_ms: (seq - 1) * 100 + 5,
            });
            add(meta(seq));
            return true;
          },
        },
        1500,
        ["set_value"],
      );
      ring.setAxElements({
        ...table(1),
        elements: [
          { ...table(1).elements[0]!, bounds: [150, 200, 150, 40] },
          {
            n: 2,
            role: "AXTextField",
            name: "Name",
            bounds: [450, 200, 150, 40],
            actions: [],
          },
        ],
      });
      const result = await planner.runTurn({
        ...params,
        userText,
        maxTurns: 2,
      });
      expect(sent).toEqual(
        blocked ? ["click"] : ["click", write.split(" ")[0]],
      );
      expect(
        result.records.some(
          (r) => r.verdict.reason === "entry_not_requested" && !r.executed,
        ),
      ).toBe(blocked);
      expect(result.ok, result.error).toBe(true);
    },
  );

  it.each([
    ["Click Name", "Name"],
    ["Click the empty text field", ""],
    ["\u70b9\u51fb\u6536\u4ef6\u4eba", "\u6536\u4ef6\u4eba"],
    ["\u8bf7\u70b9\u51fb\u4e0b\u65b9\u7684\u5730\u5740\u680f", "\u540d\u5b57"],
  ] as const)(
    "permits a requested editor target for %s",
    async (userText, name) => {
      const { planner, commands, ring } = fixture(async function* () {
        yield "click #1\n";
      });
      ring.setAxElements({
        ...table(1),
        elements: [
          { ...table(1).elements[0]!, role: "AXTextField", name, actions: [] },
        ],
      });
      await planner.runTurn({ ...params, userText });
      expect(commands).toHaveLength(1);
    },
  );

  it.each([
    ['click 246 244\nset_value #2 "abc"', "def", 0],
    ['open "Notes"', "def", 0],
    ["click 246 244\npress tab", "abc", 0],
    ['click 246 244\ntype "abc"\nclick 340 244', "abc", 1],
    ['click 246 244\ntype #2 "abc"', "abc", 1],
    ['click 246 244\ntype "abc"\nclick 780 244', "abc", 2],
  ] as const)(
    "binds form input to a text target after %s",
    async (before, word, count) => {
      const sent: string[] = [];
      const { planner, add, ring } = fixture(
        async function* (input) {
          if (input.turnNumber === 1) yield before + '\ntype "' + word + '"\n';
          else yield "done\n";
        },
        {
          sendCommands(d) {
            const verb = d.cmds[0]!.verb;
            sent.push(verb);
            const seq = sent.length + 1;
            planner.handleCommandResult({
              cmd_id: d.cmd_id,
              ok: true,
              status: "succeeded",
              post_state: { focus_changed: verb === "open" },
              completed_monotonic_ms: (seq - 1) * 100 + 5,
            });
            add(meta(seq));
            return true;
          },
        },
        1500,
        ["set_value"],
      );
      ring.setAxElements({
        ...table(1),
        elements: [1, 2].map((n) => ({
          n,
          name: "Field " + n,
          role: "AXTextField",
          actions: [],
          bounds: [150 + (n - 1) * 300, 200, 150, 40] as const,
        })),
      });
      const result = await planner.runTurn({
        ...params,
        userText: "Fill in the form",
        maxTurns: 2,
      });
      expect(sent.filter((v) => v === "type")).toHaveLength(count);
      expect(
        result.records.some(
          (r) => r.verdict.rule === "text_focus" && !r.executed,
        ),
      ).toBe(count !== 2);
    },
  );

  it.each([
    ["click 336 222", true],
    ["click 800 430", false],
    ["press cmd+a", false],
  ] as const)(
    "checks repeated form entry after %s against the successful target",
    async (next, blocked) => {
      const sent: string[] = [];
      let seq = 1;
      const { planner, add } = fixture(
        async function* (input) {
          if (input.turnNumber === 1) yield 'click 330 220\ntype "preview"\n';
          else if (input.turnNumber === 2) {
            expect(input.fieldEntry).toBe("entered");
            yield next + '\ntype "preview"\n';
          } else yield "done\n";
        },
        {
          sendCommands(d) {
            sent.push(d.cmds[0]!.verb);
            seq++;
            planner.handleCommandResult({
              cmd_id: d.cmd_id,
              ok: true,
              status: "succeeded",
              completed_monotonic_ms: (seq - 1) * 100 + 5,
            });
            add(meta(seq));
            return true;
          },
        },
      );
      const result = await planner.runTurn({
        ...params,
        userText: "Fill in the form",
        maxTurns: 3,
      });
      expect(result.ok, result.error).toBe(true);
      expect(
        result.records.some((r) => r.verdict.reason === "text_already_entered"),
      ).toBe(blocked);
      expect(sent.filter((v) => v === "type")).toHaveLength(blocked ? 1 : 2);
    },
  );

  it.each([
    "Fill in the name field and save",
    "Replace the name field with preview",
    "\u8bf7\u628a\u59d3\u540d\u6846\u7684\u539f\u5185\u5bb9\u5168\u90e8\u66ff\u6362\u4e3a preview",
    "\u5728\u6807\u9898\u6846\u91cc\u586b\u5165 preview",
  ])(
    "prevents untargeted text entry before focusing a requested field: %s",
    async (userText) => {
      const sent: string[] = [];
      let seq = 1;
      const replacing =
        userText.includes("Replace") || userText.includes("\u66ff\u6362");
      const { planner, add } = fixture(
        async function* (input) {
          if (input.turnNumber === 1) yield 'type "preview"\nclick 520 260\n';
          else if (input.turnNumber === 2) {
            expect(input.feedback?.join(" ")).toContain("input field first");
            yield "click 330 220\n" +
              (replacing ? "press cmd+a\n" : "") +
              'type "preview"\n' +
              (userText.endsWith("and save") ? "press cmd+s\n" : "");
          } else {
            expect(input.fieldEntry).toBe(
              userText.endsWith("and save") ? "save_sent" : "entered",
            );
            expect(input.feedback?.join(" ") ?? "").not.toContain(
              "input field first",
            );
            yield "done\n";
          }
        },
        {
          sendInspectRequest(req) {
            expect(req.tier).toBe("standard");
            add(
              meta(++seq, {
                request_id: req.request_id,
                tile_budget_tier: req.tier,
              }),
            );
            return true;
          },
          sendCommands(d) {
            sent.push(d.cmds[0]!.verb);
            seq++;
            planner.handleCommandResult({
              cmd_id: d.cmd_id,
              ok: true,
              status: "succeeded",
              completed_monotonic_ms: (seq - 1) * 100 + 5,
            });
            add(meta(seq));
            return true;
          },
        },
      );
      const result = await planner.runTurn({
        ...params,
        userText,
        maxTurns: 3,
      });
      expect(result.ok, result.error).toBe(true);
      expect(result.records[0]?.verdict.reason).toBe("field_not_focused");
      expect(sent).toEqual([
        "click",
        ...(replacing ? ["press"] : []),
        "type",
        ...(userText.endsWith("and save") ? ["press"] : []),
      ]);
    },
  );

  it.each([
    "",
    "press cmd+a\n",
    'set_value #2 "test"\n',
    "click 716 326 right\n",
  ])(
    "requires focus after a hover and %s, then accepts an explicit click",
    async (key) => {
      const sent: string[] = [];
      const { planner, add, ring } = fixture(
        async function* (input) {
          if (input.turnNumber === 1)
            yield "move 716 326\n" + key + 'type "preview"\nclick 604 481\n';
          else if (input.turnNumber === 2) {
            expect(input.feedback?.join(" ")).toContain("does not focus");
            yield 'click 716 326\ntype "preview"\n';
          } else yield "done\n";
        },
        {
          sendCommands(d) {
            sent.push(d.cmds[0]!.verb);
            const seq = sent.length + 1;
            planner.handleCommandResult({
              cmd_id: d.cmd_id,
              ok: true,
              status: "succeeded",
              completed_monotonic_ms: (seq - 1) * 100 + 5,
            });
            add(meta(seq));
            return true;
          },
        },
        1500,
        ["set_value"],
      );
      ring.setAxElements({
        ...table(1),
        elements: [1, 2].map((n) => ({
          n,
          name: "Field " + n,
          role: "AXTextField",
          actions: [],
          bounds: [80 + (n - 1) * 300, 240, 160, 40] as const,
        })),
      });
      const result = await planner.runTurn({ ...params, maxTurns: 3 });
      expect(result.ok, result.error).toBe(true);
      expect(
        result.records.some(
          (r) => r.verdict.rule === "text_focus" && !r.executed,
        ),
      ).toBe(true);
      expect(sent).toEqual([
        "move",
        ...(key ? [key.split(" ")[0]] : []),
        "click",
        "type",
      ]);
    },
  );
  it.each([
    ["Save my changes", 1],
    ["Click the counter twice", 2],
  ] as const)(
    "only suppresses a repeated one-off activation for %s",
    async (userText, count) => {
      const dispatched: string[] = [];
      const { planner, add } = fixture(
        async function* (input) {
          yield input.turnNumber === 1
            ? "click 800 400\n"
            : input.turnNumber === 2
              ? "click 805 408\n"
              : 'done "Verified"\n';
        },
        {
          sendCommands(d) {
            dispatched.push(d.cmd_id);
            const seq = dispatched.length + 2;
            planner.handleCommandResult({
              cmd_id: d.cmd_id,
              ok: true,
              status: "succeeded",
              completed_monotonic_ms: (seq - 1) * 100 + 5,
            });
            add(meta(seq));
            return true;
          },
        },
      );
      const res = await planner.runTurn({ ...params, userText, maxTurns: 3 });
      expect(dispatched).toHaveLength(count);
      expect(res.ok).toBe(true);
    },
  );
  it.each([
    ["\u70b9\u4e00\u6b21\u6253\u5f00", "press #1", "press #1", 1],
    ["\u70b9\u4e00\u6b21\u6253\u5f00", "press #1\npress #1", "done", 1],
    [
      "\u6309\u4e00\u6b21\u7ee7\u7eed\uff0c\u8bf7\u4e0d\u8981\u91cd\u590d\u70b9\u51fb",
      "press #1\nclick #1",
      "done",
      1,
    ],
    [
      "\u70b9\u51fb\u4e00\u6b21\u6253\u5f00\uff0c\u4e0d\u8981\u91cd\u590d",
      "press #1",
      "press #1",
      1,
    ],
    ["Click Next once, do not repeat", "click #1", "press #1", 1],
    [
      "\u70b9\u51fb\u4e00\u6b21\u9886\u53d6\u4e00\u5f20",
      "press #1",
      "press #1",
      1,
    ],
    [
      "\u70b9\u51fb\u4e00\u6b21\u300c\u9886\u53d6\u4e00\u5f20\u300d\uff0c\u8bf7\u53ea\u70b9\u4e00\u6b21\u3002",
      "press #1",
      "click #1",
      1,
    ],
    ["Please click the badge once", "click #1", "click 285 241", 1],
    ["Click once", "double #1", "click #1", 1],
    ["\u8bf7\u53ea\u70b9\u4e00\u6b21", "click #1 x3", "press #1", 1],
    ["Click the counter twice", "press #1", "press #1", 2],
    ["Click Next once then click Finish", "press #1", "press #1", 2],
  ] as const)(
    "limits explicit single clicks across layout changes for %s (%s)",
    async (userText, first, second, total) => {
      const sent: string[] = [];
      let seq = 1;
      const { planner, ring, add } = fixture(
        async function* (input) {
          yield (input.turnNumber === 1
            ? first
            : input.turnNumber === 2
              ? second
              : "done") + "\n";
        },
        {
          sendInspectRequest({ request_id }) {
            add(meta(++seq, { request_id }));
            ring.setAxElements(table(seq));
            return true;
          },
          sendCommands(d) {
            sent.push(d.cmds[0]!.line);
            seq++;
            add(meta(seq));
            ring.setAxElements(table(seq));
            planner.handleCommandResult({
              cmd_id: d.cmd_id,
              ok: true,
              status: "succeeded",
              completed_monotonic_ms: seq * 100,
            });
            return true;
          },
        },
      );
      const res = await planner.runTurn({ ...params, userText, maxTurns: 3 });
      expect(res.ok, res.error).toBe(true);
      expect(sent).toHaveLength(total);
      expect(sent).not.toContain("double #1");
      expect(sent).not.toContain("click #1 x3");
    },
  );
  it.each([
    ["press return", "done", false],
    ['type #2 "invented"', "done", false],
    ['type #2 "invented"', "wait 30", false],
    ["press return", "move 50 50", false],
    ["press return", "press #1", true],
    ["click #1", 'type #2 "invented"', true],
    ["click #1", "done", false, "stale_context"],
  ] as const)(
    "requires a successful single activation after %s and %s",
    async (first, second, completed, code?: "stale_context") => {
      let seq = 1;
      const sent: string[] = [];
      const { planner, ring, add } = fixture(
        async function* (input) {
          yield (input.turnNumber === 1
            ? first
            : input.turnNumber === 2
              ? second
              : "done") + "\n";
        },
        {
          sendInspectRequest({ request_id }) {
            add(meta(++seq, { request_id }));
            ring.setAxElements(table(seq));
            return true;
          },
          sendCommands(d) {
            sent.push(d.cmds[0]!.verb);
            planner.handleCommandResult({
              cmd_id: d.cmd_id,
              ok: !code,
              status: code ? "skipped" : "succeeded",
              code,
              completed_monotonic_ms: seq * 100 + 10,
            });
            add(meta(++seq));
            ring.setAxElements(table(seq));
            return true;
          },
        },
      );
      const result = await planner.runTurn({
        ...params,
        userText: "Please click Next once",
        maxTurns: 3,
      });
      expect(
        sent.filter((verb) => verb === "click" || verb === "press"),
      ).toHaveLength(completed || code ? 1 : 0);
      expect(result.ok, result.error).toBe(completed);
      if (!completed) expect(result.errorCode).toBe("command_failed");
    },
  );
  it.each([
    ["press #1", "press #1", "stale"],
    ["press #1", "press #1", "settled later"],
    ["press #1", "click 760 320", "stale"],
    ["click 760 320", "press #1", "stale"],
    ["click 760 320", "click 760 320", "stale"],
    ["click 760 320", "press #1", "fresh"],
  ] as const)(
    "requires a post-receipt scan for %s then %s (%s)",
    async (first, second, condition) => {
      const sent: string[] = [];
      let scans = 0;
      function controls(seq: number) {
        return {
          ...table(seq),
          elements: [
            { ...table(seq).elements[0]!, bounds: [450, 240, 60, 40] as const },
          ],
        };
      }
      const { planner, ring, add } = fixture(
        async function* () {
          add(meta(2));
          ring.setAxElements(controls(2));
          yield first + "\n" + second + "\n";
        },
        {
          sendInspectRequest({ request_id }) {
            scans++;
            if (condition !== "fresh") return false;
            add(meta(3, { request_id }));
            ring.setAxElements(controls(3));
            return true;
          },
          sendCommands(d) {
            sent.push(d.cmds[0]!.line);
            planner.handleCommandResult({
              cmd_id: d.cmd_id,
              ok: true,
              status: "succeeded",
              completed_monotonic_ms: condition === "settled later" ? 180 : 205,
              post_state:
                condition === "settled later"
                  ? { settled_frame_seq: 3 }
                  : { settle_reason: "timeout" },
            });
            return true;
          },
        },
      );
      ring.setAxElements(controls(1));
      const res = await planner.runTurn(params);
      expect(sent).toEqual(condition === "fresh" ? [first, second] : [first]);
      expect(scans).toBe(1);
      if (condition !== "fresh")
        expect(res.records[1]?.commandResult?.code).toBe("stale_context");
    },
  );
  it.each([
    "moved",
    "disabled",
    "changed owner",
    "hidden",
    "dialog",
    "truncated",
    "ambiguous",
    "sheet",
    "focus",
    "app",
    "menu",
    "navigation",
    "window",
    "unknown effect",
    "link",
    "same",
  ] as const)(
    "checks a repeated button against the first receipt before dispatch (%s)",
    async (change) => {
      const sent: string[] = [];
      const scope = (after: boolean) =>
        change === "navigation" || change === "window"
          ? [
              {
                ...table(1).elements[0]!,
                n: 3,
                role: change === "window" ? "AXWindow" : "AXWebArea",
                name: "Example",
                value: after ? "new" : "initial",
                actions: [],
                bounds: [10, 10, 300, 300] as const,
              },
            ]
          : [];
      const original = {
        ...table(1).elements[0]!,
        role: change === "link" ? "AXLink" : "AXButton",
      };
      const { planner, ring, add } = fixture(
        async function* () {
          yield "press #1\npress #1\npress tab\n";
        },
        {
          sendCommands(d) {
            sent.push(d.cmds[0]!.line);
            const seq = sent.length + 1;
            add(meta(seq));
            ring.setAxElements({
              ...table(seq, change === "changed owner" ? 12 : 10),
              truncated: change === "truncated",
              elements:
                change === "hidden"
                  ? []
                  : [
                      {
                        ...original,
                        in_dialog: change === "dialog",
                        enabled: change !== "disabled",
                        bounds:
                          change === "moved"
                            ? [300, 20, 54, 24]
                            : [50, 20, 54, 24],
                      },
                      ...scope(true),
                      ...(change === "ambiguous"
                        ? [{ ...original, n: 2 }]
                        : []),
                    ],
            });
            planner.handleCommandResult({
              cmd_id: d.cmd_id,
              ok: true,
              status: "succeeded",
              ...(change === "unknown effect"
                ? { code: "effect_unknown" as const }
                : {}),
              post_state: {
                settled_frame_seq: seq,
                window_opened: change === "sheet",
                menu_invoked: change === "menu",
                focus_changed: change === "focus",
                ...(change === "app" ? { app_activated: "test" } : {}),
              },
              completed_monotonic_ms: seq * 100,
            });
            return true;
          },
        },
      );
      ring.setAxElements({
        ...table(1),
        elements: [original, ...scope(false)],
      });
      const result = await planner.runTurn(params);
      expect(sent).toEqual(
        change === "same"
          ? ["press #1", "press #1", "press tab"]
          : ["press #1"],
      );
      if (change !== "same")
        expect(result.records[1]).toMatchObject({
          executed: false,
          commandResult: { code: "stale_context" },
        });
    },
  );

  it("dispatches a complete line immediately and keeps its original coordinates and AX table", async () => {
    const { planner, commands, add, ring } = fixture(async function* (input) {
      expect(input.frameMeta?.seq).toBe(1);
      yield "click 8";
      add(meta(2, { width: 1000 }));
      ring.setAxElements(table(2));
      yield "00 400\n";
      await new Promise<void>((r) => setImmediate(r));
      expect(commands).toHaveLength(1);
      yield "press #1\n";
    });
    const result = await planner.runTurn(params);
    expect(result.errorCode).toBe("unverified_result");
    expect(commands).toHaveLength(2);
    const first = result.telemetry?.steps?.[0];
    expect(first?.deltaCount).toBe(3);
    expect(first?.maxDeltaGapMs).toBeGreaterThanOrEqual(0);
    expect(first?.firstDeltaMs).toBeGreaterThanOrEqual(first!.inputReadyMs!);
    expect(commands[0]).toMatchObject({
      frame_seq: 1,
      input_capture_pid: 10,
      input_capture_monotonic_ms: 100,
      cmds: [{ target: { x: 500, y: 300 } }],
    });
    expect(commands[1]?.cmds[0]).toMatchObject({
      element: { table_id: "table-1", index: 1 },
      target: { x: 77, y: 32 },
    });
  });

  it("retains the exact table used by each step while unrelated frames keep arriving", async () => {
    const retained: string[] = [];
    const referenceFrames: number[] = [];
    const { planner, add, ring } = fixture(
      async function* (input) {
        expect(input.axElements?.table_id).toBe(retained.at(-1));
        if (input.turnNumber === 1) {
          for (let seq = 2; seq <= 12; seq += 1) {
            add(meta(seq));
            ring.setAxElements(table(seq));
          }
          yield "press #1\n";
          await new Promise<void>((resolve) => setImmediate(resolve));
          add(meta(13));
          ring.setAxElements(table(13));
        } else {
          yield 'done "Confirmed"';
        }
      },
      {
        sendLabelUpdated(state, _label, _detail, tableId, frameSeq) {
          if (state === "thinking" && tableId) retained.push(tableId);
          if (state === "thinking" && frameSeq) referenceFrames.push(frameSeq);
        },
      },
    );
    const result = await planner.runTurn({ ...params, maxTurns: 2 });
    expect(result.ok).toBe(true);
    expect(retained).toEqual(["table-1", "table-13"]);
    expect(referenceFrames).toEqual([1, 13]);
  });

  it.each(["replaced", "clock", "started", "unpaired"] as const)(
    "refreshes an unstarted Astra decision only on a complete control change (%s)",
    async (scenario) => {
      const frames: number[] = [];
      const adapter = new CodexCliModelAdapter({ model: "gpt-6.3-astra" });
      const { planner, ring, add, commands } = fixture(adapter.planStream);
      const before = {
        ...table(1).elements[0]!,
        // Chromium sometimes discovers AXButton before its AXPress action.
        actions: ["AXShowMenu", "AXScrollToVisible"],
        bounds: [180, 150, 54, 24] as const,
      };
      ring.setAxElements({ ...table(1), elements: [before] });
      planner.setModelAdapter(adapter);
      adapter.planStream = async function* (input) {
        const seq = input.frameMeta!.seq;
        frames.push(seq);
        if (seq === 1) {
          if (scenario === "started") yield "done ";
          add(meta(2), scenario !== "unpaired");
          const changed = {
            ...table(2),
            elements: [
              {
                ...before,
                name: scenario === "clock" ? before.name : "New",
                actions: ["AXPress"],
              },
              {
                ...before,
                n: 2,
                role: "AXStaticText",
                name: "10:22",
                actions: [],
              },
            ],
          };
          ring.setAxElements(changed);
          await new Promise<void>((resolve) => setImmediate(resolve));
          if (input.generationSignal?.aborted) return;
          yield scenario === "started" ? '"checked"' : 'done "old"';
          return;
        }
        if (seq === 2) {
          expect(input.axElements?.table_id).toBe("table-2");
          // Another change before output may not starve the task.
          add(meta(3));
          ring.setAxElements(table(3));
          await new Promise<void>((resolve) => setImmediate(resolve));
          if (input.generationSignal?.aborted) return;
          yield 'done "current"';
        }
      };
      const result = await planner.runTurn({ ...params, maxTurns: 5 });
      expect(frames).toEqual(scenario === "replaced" ? [1, 2] : [1]);
      expect(result.ok).toBe(true);
      expect(result.doneSummary).toBe(
        scenario === "replaced"
          ? "current"
          : scenario === "started"
            ? "checked"
            : "old",
      );
      expect(commands).toEqual([]);
    },
  );

  it("waits for complete pixels taken after execution and a matching AX scan before accepting done", async () => {
    const seen: number[] = [];
    const { planner, add, ring } = fixture(async function* (input) {
      seen.push(input.frameMeta?.seq ?? -1);
      if (input.turnNumber === 1) {
        yield 'click 50 50\ndone "too soon"\n';
        await new Promise<void>((resolve) => setImmediate(resolve));
        add(meta(2));
        ring.setAxElements(table(2));
        add(meta(3), false);
        setImmediate(() => {
          ring.pushJpeg(3, Date.now(), new Uint8Array([3]));
          ring.setAxElements(table(3, 77));
          setImmediate(() => ring.setAxElements(table(3)));
        });
      } else {
        expect(input.frameJpeg?.[0]).toBe(3);
        expect(input.axElements?.target_pid).toBe(10);
        expect(input.axElements?.frame_seq).toBe(3);
        yield 'done "verified"';
      }
    });
    const result = await planner.runTurn({ ...params, maxTurns: 2 });
    expect(seen).toEqual([1, 3]);
    expect(result).toMatchObject({ ok: true, doneSummary: "verified" });
    expect(result.telemetry?.steps?.[0]).toMatchObject({
      postFrameSeq: 3,
      captureAfterAckMs: 95,
      captureToQueueMs: 70,
    });
    expect(ring.setAxElements(table(2)).frame_seq).toBe(3);
  });

  it("keeps the first post-action AX scan when a duplicate frame lands before the next decision", async () => {
    const { planner, add, ring } = fixture(async function* (input) {
      if (input.turnNumber === 1) {
        yield "click 50 50\n";
        await new Promise<void>((resolve) => setImmediate(resolve));
        add(meta(2, { capture_monotonic_ms: 220 }));
        ring.setAxElements(table(2));
        add(meta(3));
      } else {
        expect(input.frameMeta?.seq).toBe(3);
        expect(input.axElements?.frame_seq).toBe(2);
        yield 'done "verified"';
      }
    });
    const result = await planner.runTurn({ ...params, maxTurns: 2 });
    expect(result.ok).toBe(true);
    expect(result.telemetry?.steps?.[0]?.postFrameSeq).toBe(3);
  });

  it.each([10, undefined])(
    "rejects AX from a pre-receipt capture even when the latest frame has PID %s",
    async (capture_pid) => {
      const { planner, add, ring } = fixture(async function* (input) {
        if (input.turnNumber === 1) {
          yield "click 50 50\n";
          await new Promise<void>((resolve) => setImmediate(resolve));
          add(meta(2, { capture_pid }));
          ring.setAxElements(table(2));
          add(meta(3, { capture_pid }));
        } else {
          expect(input.frameMeta?.seq).toBe(3);
          expect(input.axElements).toBeUndefined();
          yield 'done "verified"';
        }
      });
      const result = await planner.runTurn({ ...params, maxTurns: 2 });
      expect(result.ok).toBe(true);
      expect(result.telemetry?.steps?.[1]?.axFrameSeq).toBeUndefined();
    },
  );

  it("does not move the dispatch baseline when a note follows the new frame", async () => {
    const { planner, add, ring } = fixture(async function* (input) {
      if (input.turnNumber === 1) {
        yield "click 50 50\n";
        await new Promise<void>((resolve) => setImmediate(resolve));
        add(meta(3));
        ring.setAxElements(table(3));
        yield 'note "working"\n';
      } else {
        expect(input.frameMeta?.seq).toBe(3);
        yield 'done "verified"';
      }
    });
    const result = await planner.runTurn({ ...params, maxTurns: 2 });
    expect(result.ok).toBe(true);
    expect(result.telemetry?.steps?.[0]?.postFrameSeq).toBe(3);
  });

  it.each([
    "move 50 50",
    "click 50 50",
    "drag 50 50 250 50",
    "scroll 50 50 0 120",
    'type "abc"',
    "press tab",
    "hold w",
    "steer w",
  ])(
    "keeps %s inside the queue until Guardian finishes and drops a late verdict",
    async (line) => {
      let release!: () => void;
      const waiting = new Promise<void>((resolve) => {
        release = resolve;
      });
      const gate = new GuardianClassifier();
      const realAssess = gate.assess.bind(gate);
      const checker = vi
        .spyOn(gate, "assess")
        .mockImplementationOnce(async (...args) => {
          const verdict = await realAssess(...args);
          await waiting;
          return verdict;
        });
      const queue = vi.spyOn(TurnExecutionQueue.prototype, "enqueue");
      const { planner, commands } = fixture(async function* () {
        yield line + "\n";
      });
      planner.setSafetyGate(gate);
      const turn = planner.runTurn({
        ...params,
        userText: "Interact with this panel",
      });
      const physical = () =>
        commands.flatMap((d) => d.cmds).filter((c) => c.verb !== "release");
      try {
        await vi.waitFor(() => expect(checker).toHaveBeenCalled(), {
          interval: 5,
          timeout: 550,
        });
        const verb = line.startsWith("steer") ? "hold" : line.split(" ")[0];
        expect(queue.mock.calls[0]?.[0].command.verb).toBe(verb);
        expect(checker.mock.calls[0]?.[0].verb).toBe(verb);
        expect(physical()).toEqual([]);
        planner.cancelActiveTurn("user_stop");
        release();
        await turn;
        expect(physical()).toEqual([]);
        expect(
          commands
            .flatMap((d) => d.stream_updates ?? [])
            .some((u) => u.command),
        ).toBe(false);
      } finally {
        release();
        queue.mockRestore();
        await turn;
      }
    },
  );

  it.each([true, false])(
    "binds a mouse hold to a successful, explicit placement (%s)",
    async (placed) => {
      const holds: unknown[] = [];
      const { planner, commands } = fixture(
        async function* () {
          if (placed) yield "move 50 50\n";
          yield "hold mouse left\nrelease mouse\ndone\n";
        },
        {
          sendConfirmRequest(id, cmd, _summary, _seconds, binding) {
            if (binding.command.verb === "hold")
              holds.push(binding.command.target);
            queueMicrotask(() =>
              planner.handleConfirmResponse({
                confirm_id: id,
                cmd_id: cmd,
                check_id: binding.check_id,
                approved: true,
                source: "tab",
              }),
            );
          },
        },
      );
      const result = await planner.runTurn({
        ...params,
        userText: "Hold the mouse there and release it",
      });
      const sent = commands.flatMap((c) => c.cmds);
      if (placed) {
        expect(holds).toEqual([
          { x: 125, y: 125, space: "points", display: 2 },
        ]);
        expect(sent.find((c) => c.verb === "hold")?.target).toEqual(holds[0]);
        expect(sent.some((c) => c.verb === "release")).toBe(true);
      } else {
        expect(sent.some((c) => c.verb === "hold")).toBe(false);
        expect(holds).toEqual([]);
        expect(result.records[0]?.verdict.reason).toBe(
          "mouse_position_required",
        );
      }
    },
  );

  it.each(["start", "end"])(
    "asks before a drag with a risky %s and pins the observed frame",
    async (side) => {
      const checks: number[] = [];
      const { planner, ring, commands } = fixture(
        async function* () {
          yield "drag 50 50 250 50\n";
        },
        {
          sendConfirmRequest(id, cmd, _summary, _seconds, binding) {
            checks.push(binding.frame_seq);
            queueMicrotask(() =>
              planner.handleConfirmResponse({
                confirm_id: id,
                cmd_id: cmd,
                check_id: binding.check_id,
                approved: false,
              }),
            );
          },
        },
      );
      ring.setAxElements({
        ...table(1),
        elements: [
          {
            ...table(1).elements[0]!,
            name: "Pay",
            bounds: [side === "start" ? 100 : 200, 100, 50, 50],
          },
        ],
      });
      const result = await planner.runTurn({
        ...params,
        userText: "Drag the item",
      });
      expect(checks).toEqual([1]);
      expect(result.cancelledReason).toBe("confirm_denied");
      expect(commands).toHaveLength(0);
    },
  );

  it.each(["tab", "down"])(
    "burns an approval that went stale at %s without asking the model to retry",
    async (when) => {
      let plans = 0;
      const sent: number[] = [];
      const { planner, ring } = fixture(
        async function* () {
          plans++;
          yield "click 50 50\n";
        },
        {
          sendConfirmRequest(id, cmd, _summary, _seconds, binding) {
            queueMicrotask(() =>
              planner.handleConfirmResponse({
                confirm_id: id,
                cmd_id: cmd,
                check_id: binding.check_id,
                ...(when === "tab"
                  ? {
                      approved: false,
                      source: "cancel" as const,
                      code: "stale_context" as const,
                    }
                  : { approved: true, source: "tab" as const }),
              }),
            );
          },
          sendCommands(d) {
            sent.push(d.frame_seq);
            planner.handleCommandResult({
              cmd_id: d.cmd_id,
              ok: false,
              status: "skipped",
              code: "stale_context",
              error: "stale_context",
              observed: { skipped_before_down: "image_superseded" },
            });
            return true;
          },
        },
      );
      ring.setAxElements({
        ...table(1),
        elements: [
          { ...table(1).elements[0]!, name: "Pay", bounds: [100, 100, 50, 50] },
        ],
      });
      const result = await planner.runTurn({ ...params, maxTurns: 3 });
      expect(result.cancelledReason).toBe("stale_context");
      expect(plans).toBe(1);
      expect(sent).toEqual(when === "tab" ? [] : [1]);
    },
  );

  it("refuses a coordinate approval on a legacy companion without a patch check", async () => {
    const { planner, ring, commands } = fixture(
      async function* () {
        yield "click 50 50\n";
      },
      {
        sendConfirmRequest(id, cmd, _summary, _seconds, binding) {
          queueMicrotask(() =>
            planner.handleConfirmResponse({
              confirm_id: id,
              cmd_id: cmd,
              check_id: binding.check_id,
              approved: true,
              source: "tab",
            }),
          );
        },
      },
      1500,
      [],
      true,
    );
    ring.setAxElements({
      ...table(1),
      elements: [
        { ...table(1).elements[0]!, name: "Pay", bounds: [100, 100, 50, 50] },
      ],
    });
    const result = await planner.runTurn(params);
    expect(result.cancelledReason).toBe("guardian_unavailable");
    expect(commands).toHaveLength(0);
  });

  it.each(["observed", "current"])(
    "requests confirmation for a risky coordinate in the %s AX table",
    async (source) => {
      function button(seq: number, name: string): AxElementsData {
        return {
          ...table(seq),
          elements: [
            { ...table(seq).elements[0]!, name, bounds: [100, 100, 50, 50] },
          ],
        };
      }
      const { planner, ring, add, commands } = fixture(
        async function* () {
          add(meta(2));
          ring.setAxElements(button(2, source === "current" ? "Send" : "Next"));
          yield "click 50 50\n";
        },
        {
          sendConfirmRequest(id) {
            queueMicrotask(() =>
              planner.handleConfirmResponse({
                confirm_id: id,
                approved: false,
              }),
            );
          },
        },
      );
      ring.setAxElements(button(1, source === "observed" ? "Send" : "Next"));
      const result = await planner.runTurn(params);
      expect(result.cancelledReason).toBe("confirm_denied");
      expect(result.records[0]?.verdict.rule).toBe("rule3_always_confirm");
      expect(commands).toHaveLength(0);
    },
  );

  it.each(["click 50 50", "double 50 50", "press #2", "click #2"])(
    "checks the enclosing button when %s lands on its static label",
    async (line) => {
      const { planner, ring, commands } = fixture(
        async function* () {
          yield line + "\n";
        },
        {
          sendConfirmRequest(id) {
            queueMicrotask(() =>
              planner.handleConfirmResponse({
                confirm_id: id,
                approved: false,
              }),
            );
          },
        },
      );
      ring.setAxElements({
        ...table(1),
        elements: [
          {
            ...table(1).elements[0]!,
            name: "Send",
            bounds: [100, 100, 50, 50],
          },
          {
            n: 2,
            role: "AXStaticText",
            name: "Caption",
            bounds: [110, 120, 30, 10],
            actions: [],
          },
        ],
      });
      const result = await planner.runTurn(params);
      expect(result.cancelledReason).toBe("confirm_denied");
      expect(result.records[0]?.verdict.rule).toBe("rule3_always_confirm");
      expect(commands).toHaveLength(0);
    },
  );

  it.each(["planning", "confirmation"])(
    "does not click a control replaced during %s",
    async (phase) => {
      const put = (seq: number, name: string) => {
        add(meta(seq));
        ring.setAxElements({
          ...table(seq),
          elements: [
            { ...table(seq).elements[0]!, name, bounds: [100, 100, 50, 50] },
          ],
        });
      };
      const { planner, commands, add, ring } = fixture(
        async function* () {
          if (phase === "planning") put(3, "Other");
          yield "click 50 50\npress tab\n";
        },
        {
          sendConfirmRequest(id, cmdId, _summary, _seconds, binding) {
            put(3, "Other");
            queueMicrotask(() =>
              planner.handleConfirmResponse({
                confirm_id: id,
                approved: true,
                source: "tab",
                cmd_id: cmdId,
                check_id: binding.check_id,
              }),
            );
          },
        },
      );
      put(2, phase === "planning" ? "Next" : "Send");
      const result = await planner.runTurn(params);
      expect(result.records[0]?.commandResult?.code).toBe("stale_context");
      expect(commands).toHaveLength(0);
      expect(result.ok).toBe(false);
    },
  );

  it("rejects an unknown guide target even after drawing a valid marker", async () => {
    const labels: string[] = [];
    const { planner } = fixture(
      async function* () {
        yield 'point #1 "First"\npoint #9 "Missing"\ndone "bad"\n';
      },
      { sendInkDraw: (draw) => labels.push(draw.text ?? "") },
    );
    const result = await planner.runTurn({ ...params, mode: "guide" });
    expect(labels).toEqual(["First"]);
    expect(result.ok).toBe(false);
    expect(result.records[1]?.commandResult?.code).toBe("stale_context");
  });

  it("does not send cached controls to another instance of the same app", async () => {
    const { planner, commands, add } = fixture(async function* () {
      add(meta(2, { capture_pid: 11 }));
      yield "click 20 70\npress #1\n";
    });
    const result = await planner.runTurn(params);
    expect(commands).toHaveLength(0);
    expect(result.records[0]?.commandResult?.code).toBe("stale_context");
    expect(result.ok).toBe(false);
    expect(result.telemetry?.ttfaMs).toBeUndefined();
  });

  it.each([
    ["inspect 50 50 80 90\nclick 20 30", false],
    ["click 20 30\ninspect 50 50 80 90", false],
    ["inspect 50 50 80 90\nclick 20 30", true],
    ["click 20 30\ninspect 50 50 80 90", true],
  ] as const)(
    "checks the screen after a mixed inspection %s with fresh pixels %s",
    async (actions, fresh) => {
      const seen: number[] = [];
      const { planner, add, ring } = fixture(
        async function* (input) {
          seen.push(input.frameMeta!.seq);
          if (input.turnNumber === 1) yield actions + '\ndone "premature"\n';
          else {
            expect(input.inspectJpeg).toBeUndefined();
            yield 'done "checked"';
          }
        },
        {
          sendCommands(d) {
            const inspect = d.cmds[0]?.verb === "inspect";
            planner.handleCommandResult({
              cmd_id: d.cmd_id,
              ok: true,
              status: "succeeded",
              completed_monotonic_ms: 205,
              crop_jpeg_base64: inspect ? "AQ==" : undefined,
            });
            if (!inspect) {
              add(meta(2));
              if (fresh) {
                add(meta(3));
                ring.setAxElements(table(3));
              }
            }
            return true;
          },
          sendInspectRequest() {
            return false;
          },
        },
      );
      const result = await planner.runTurn({ ...params, maxTurns: 2 });
      expect(seen).toEqual(fresh ? [1, 3] : [1]);
      expect(result.ok).toBe(fresh);
      if (fresh) expect(result.doneSummary).toBe("checked");
      else expect(result.errorCode).toBe("no_post_action_frame");
    },
  );

  it.each([false, true])(
    "publishes completion only after a successful stream (failed=%s)",
    async (failed) => {
      const labels: string[] = [];
      const { planner } = fixture(
        async function* () {
          yield 'done "checked"\n';
          await new Promise<void>((resolve) => setImmediate(resolve));
          labels.push("end");
          if (failed) throw new Error("Connection closed");
        },
        {
          sendLabelUpdated(state) {
            labels.push(state);
          },
        },
      );
      const result = await planner.runTurn(params);
      expect(result.ok).toBe(!failed);
      expect(labels.slice(-2)).toEqual(["end", failed ? "error" : "done"]);
      expect(labels.filter((state) => state === "done")).toHaveLength(
        failed ? 0 : 1,
      );
    },
  );

  it.each([
    [
      "\u70b9\u51fb\u641c\u7d22\u7ed3\u679c",
      "press tab",
      "Opened",
      false,
      false,
    ],
    [
      "\u6253\u5f00\u8ba1\u7b97\u5668",
      "press tab",
      "Calculator opened",
      false,
      false,
    ],
    [
      "Open Settings, is Bluetooth enabled?",
      "press tab",
      "Enabled",
      false,
      true,
    ],
    [
      "\u6253\u5f00\u8bbe\u7f6e\uff0c\u84dd\u7259\u662f\u5426\u5f00\u542f\uff1f",
      "press tab",
      "Enabled",
      false,
      true,
    ],
    ["Show the results", "press tab", "Showing", false, false],
    ['Type "What is this?"', 'type "What is this?"', "Typed", false, false],
    [
      "\u641c\u7d22\u540e\u544a\u8bc9\u6211\u7ed3\u679c",
      "press tab",
      "Found",
      false,
      true,
    ],
    ["\u8ba1\u7b97\u4e00\u4e0b\u603b\u6570", "press tab", "23", false, true],
    ["Open the page and report the result", "press tab", "Found", false, true],
    ["Open the page. What is on it?", "press tab", "A map", false, true],
    ["\u8ba1\u7b97 98 *98", "press return", "9604", true, false],
    ["Calculate 98 * 98", "press return", "9604", false, false],
    [
      "\u8ba1\u7b97\u5b8c\u544a\u8bc9\u6211\u7ed3\u679c",
      "press return",
      "9604",
      false,
      true,
    ],
    ["Press W", "press w", "checked", false, false],
    ["What is on the screen?", "", "The button is ready", false, true],
    ["Tell me what happened", "press w", "Moved", true, true],
    ["Point to the button", "point 100 100", "Here it is", true, false],
    ["Hello", "", "Hello!", true, true],
    ["Hello", "", "Done", true, false],
  ] as const)(
    "reports completion separately from a conversational reply (%s, %s, %s)",
    async (userText, command, summary, fromSpeech, shouldReply) => {
      const labels: Array<[string, string | undefined]> = [];
      const replies: Array<[string, boolean]> = [];
      const { planner, add } = fixture(
        async function* (input) {
          if (command && input.turnNumber !== 2) yield command + "\n";
          yield 'done "' + summary + '"\n';
        },
        {
          sendCommands(data) {
            planner.handleCommandResult({
              cmd_id: data.cmd_id,
              ok: true,
              status: "succeeded",
              completed_monotonic_ms: 120,
            });
            add(meta(2));
            return true;
          },
          sendSay(text, speak) {
            replies.push([text, speak]);
          },
          sendLabelUpdated(state, label) {
            labels.push([state, label]);
          },
        },
      );
      const result = await planner.runTurn({
        ...params,
        userText,
        fromSpeech,
        maxTurns: 2,
      });
      expect(result.ok).toBe(true);
      expect(result.parseErrors).toEqual([]);
      expect(labels.at(-1)).toEqual(["done", "Done"]);
      expect(replies).toEqual(
        shouldReply ? [[summary, fromSpeech && !command]] : [],
      );
    },
  );

  it.each([
    ['say "Done"', 0],
    ['say "Pressed Tab."', 0],
    ['answer "\u8ba1\u7b97\u7ed3\u679c\u4e3a9604"', 0],
    ['answer "Completed."', 0],
    ['say "\u5df2\u5b8c\u6210\u3002"', 0],
    ['say "Which field?"', 1],
    ['say "Unable to confirm the result."', 1],
  ] as const)(
    "filters only status replies after an action: %s",
    async (line, count) => {
      const replies: string[] = [];
      const { planner, add } = fixture(
        async function* (input) {
          yield input.turnNumber === 1 ? "press tab\n" : line + "\ndone\n";
        },
        {
          sendCommands(d) {
            planner.handleCommandResult({
              cmd_id: d.cmd_id,
              ok: true,
              status: "succeeded",
              completed_monotonic_ms: 110,
            });
            add(meta(2));
            return true;
          },
          sendSay(t) {
            replies.push(t);
          },
          sendInkDraw(d) {
            if (d.shape === "answer") replies.push(d.text ?? "");
          },
        },
      );
      await planner.runTurn({ ...params, userText: "Press Tab", maxTurns: 2 });
      expect(replies).toHaveLength(count);
    },
  );

  it.each(["ordinary", "rm -rf /"])(
    "previews typing but never sends a prefix before checking the suffix %s",
    async (suffix) => {
      const labels: string[] = [];
      const prefix = "A long progress message containing several words ";
      const { planner, commands } = fixture(
        async function* () {
          yield 'type "' + prefix;
          expect(labels).toContain("Preparing text");
          expect(commands).toHaveLength(0);
          yield suffix + '"\n';
        },
        { sendLabelUpdated: (_state, label) => labels.push(label) },
      );
      const result = await planner.runTurn({
        ...params,
        requiresVision: false,
        enableLiveTyping: true,
        awaitCommandResults: true,
      });
      const inputs = commands.flatMap((data) =>
        data.cmds.filter((cmd) => cmd.verb === "type"),
      );
      expect(
        commands.flatMap((data) => data.stream_updates ?? []),
      ).toHaveLength(0);
      if (suffix === "ordinary") {
        expect(inputs).toHaveLength(1);
        expect(inputs[0]?.args).toContain(prefix + suffix);
        expect(result.records[0]?.commandResult?.ok).toBe(true);
      } else {
        expect(inputs).toHaveLength(0);
        expect(result.records[0]?.verdict.outcome).toBe("block");
      }
    },
  );

  it.each([true, false])(
    "fails a disconnected typing stream (receipts=%s)",
    async (awaitCommandResults) => {
      const sent: ComputerCommandsData[] = [];
      const { planner } = fixture(
        async function* () {
          yield 'type "Hello there"\n';
        },
        {
          sendCommands(data) {
            sent.push(data);
            return false;
          },
        },
      );
      const result = await planner.runTurn({
        ...params,
        requiresVision: false,
        enableLiveTyping: true,
        awaitCommandResults,
      });
      expect(result.ok).toBe(false);
      expect(result.records.some((record) => record.executed)).toBe(false);
      if (awaitCommandResults) {
        expect(sent[0]?.cmds[0]?.verb).toBe("type");
        expect(result.records[0]?.commandResult?.error).toBe(
          "command_not_sent",
        );
      }
    },
  );

  it.each(["wait 500", "inspect 10 10 60 60"])(
    "rejects same-step completion after %s when the observation is missing",
    async (line) => {
      const { planner } = fixture(async function* (input) {
        if (input.turnNumber === 1) yield line + '\ndone "premature"\n';
        else yield 'done "still stale"';
      });
      const result = await planner.runTurn({ ...params, maxTurns: 2 });
      expect(result.ok).toBe(false);
      expect(result.telemetry?.turnsUsed).toBe(1);
      expect(result.records.map((r) => r.command.verb)).not.toContain("done");
    },
  );

  it.each(["wait 500", "inspect 10 10 60 60"])(
    "shows the result of %s to the next model step before accepting done",
    async (line) => {
      const { planner, add, ring } = fixture(
        async function* (input) {
          if (input.turnNumber === 1) yield line + '\ndone "premature"\n';
          else {
            expect(input.confirmedCommands).toEqual([line]);
            if (line === "wait 500") expect(input.frameMeta?.seq).toBe(3);
            else expect(input.inspectJpeg?.[0]).toBe(42);
            yield 'done "checked"';
          }
        },
        {
          sendCommands(d) {
            const inspect = d.cmds[0]?.verb === "inspect";
            planner.handleCommandResult({
              cmd_id: d.cmd_id,
              ok: true,
              completed_monotonic_ms: 205,
              crop_jpeg_base64: inspect ? "Kg==" : undefined,
            });
            if (!inspect) {
              add(meta(3));
              ring.setAxElements(table(3));
            }
            return true;
          },
        },
      );
      const result = await planner.runTurn({ ...params, maxTurns: 2 });
      expect(result).toMatchObject({ ok: true, doneSummary: "checked" });
    },
  );

  it("keeps the receipt budget available after a fixed ten-second wait", async () => {
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
    try {
      let sleepMode: ComputerCommandsData["sleep_mode"];
      const { planner, add, ring } = fixture(
        async function* (input) {
          if (input.turnNumber === 1) yield "click 50 50\nwait 10000\n";
          else yield 'done "verified"';
        },
        {
          sendCommands(d) {
            if (d.cmds[0]?.verb === "wait") {
              sleepMode = d.sleep_mode;
              setTimeout(() => {
                planner.handleCommandResult({ cmd_id: d.cmd_id, ok: true });
                add(meta(3));
                ring.setAxElements(table(3));
              }, 10_010);
            } else {
              planner.handleCommandResult({ cmd_id: d.cmd_id, ok: true });
            }
            return true;
          },
        },
        15_000,
      );
      const pending = planner.runTurn({ ...params, maxTurns: 2 });
      await vi.advanceTimersByTimeAsync(10_020);
      expect(sleepMode).toBe("fixed");
      expect(await pending).toMatchObject({
        ok: true,
        doneSummary: "verified",
      });
    } finally {
      vi.useRealTimers();
    }
  });

  it("cancels a long wait immediately and ignores the late receipt", async () => {
    const sent: string[] = [];
    const { planner } = fixture(
      async function* () {
        yield "wait 10000\nclick 50 50\n";
      },
      {
        sendCommands(d) {
          sent.push(d.cmd_id);
          queueMicrotask(() => planner.cancelActiveTurn("user_takeover"));
          return true;
        },
      },
    );
    const result = await planner.runTurn({ ...params, maxTurns: 2 });
    expect(result.cancelledReason).toBe("user_takeover");
    expect(sent).toHaveLength(1);
    expect(planner.handleCommandResult({ cmd_id: sent[0]!, ok: true })).toBe(
      false,
    );
  });

  it("ignores unrelated inspect responses and uses only the matched high resolution image", async () => {
    const { planner, add } = fixture(
      async function* (input) {
        if (input.turnNumber === 1) yield "inspect 50 50 80 90\n";
        else {
          expect(input.frameMeta?.width).toBe(2000);
          expect(input.frameJpeg?.[0]).toBe(4);
          expect(input.inspectJpeg).toBeUndefined();
          yield 'done "read"';
        }
      },
      {
        sendInspectRequest(d) {
          add(meta(2, { request_id: "other", tile_budget_tier: "inspect" }));
          add(meta(3));
          setImmediate(() =>
            add(
              meta(4, {
                request_id: d.request_id,
                tile_budget_tier: "inspect",
                width: 2000,
              }),
            ),
          );
          return true;
        },
      },
    );
    expect(
      (await planner.runTurn({ ...params, maxTurns: 2 })).doneSummary,
    ).toBe("read");
  });

  it.each([false, true])(
    "requires a successful correction after a rejected click (corrected=%s)",
    async (corrected) => {
      let attempts = 0;
      const { planner, add, ring } = fixture(
        async function* (input) {
          if (input.turnNumber === 1) yield "click 510 420\n";
          else if (corrected && input.turnNumber === 2) yield "click 820 610\n";
          else yield 'done "Finished"\n';
        },
        {
          sendCommands(data) {
            if (data.cmds[0]?.verb !== "click") return true;
            const ok = ++attempts === 2;
            planner.handleCommandResult({
              cmd_id: data.cmd_id,
              ok,
              status: ok ? "succeeded" : "error",
              completed_monotonic_ms: 100 * attempts + 10,
            });
            add(meta(attempts + 1));
            ring.setAxElements(table(attempts + 1));
            return true;
          },
        },
      );
      const result = await planner.runTurn({ ...params, maxTurns: 3 });
      expect(attempts).toBe(corrected ? 2 : 1);
      expect(result.ok).toBe(corrected);
      if (!corrected) expect(result.errorCode).toBe("command_failed");
    },
  );

  it.each(["skipped", "error"] as const)(
    "halts the batch and rejects done on an old screen after status %s",
    async (status) => {
      let sent = 0;
      let turns = 0;
      const { planner, add } = fixture(
        async function* () {
          turns++;
          if (turns === 1) yield 'click 42 37\npress tab\ndone "no"\n';
          else yield 'done "not verified"\n';
        },
        {
          sendCommands(d) {
            sent++;
            planner.handleCommandResult({
              cmd_id: d.cmd_id,
              ok: status === "skipped",
              status,
              completed_monotonic_ms: 205,
            });
            add(meta(2));
            return true;
          },
        },
      );
      const result = await planner.runTurn({ ...params, maxTurns: 2 });
      expect(turns).toBe(1);
      expect(sent).toBe(1);
      expect(result.ok).toBe(false);
      expect(result.records[0]?.executed).toBe(false);
      expect(result.telemetry?.ttfaMs).toBeUndefined();
    },
  );

  it.each(['done "bad"', "click 42 37", "inspect 50 50 80 90"])(
    "does not accept %s as proof of recovery without new pixels",
    async (line) => {
      const sent: string[] = [];
      const { planner } = fixture(
        async function* (input) {
          if (input.turnNumber === 1) yield "click 42 37\n";
          else if (input.turnNumber === 2) yield line + "\n";
          else yield 'done "still unverified"';
        },
        {
          sendCommands(d) {
            const verb = d.cmds[0]!.verb;
            sent.push(verb);
            planner.handleCommandResult({
              cmd_id: d.cmd_id,
              ok: verb === "inspect",
            });
            return true;
          },
        },
      );
      const result = await planner.runTurn({
        ...params,
        requiresVision: false,
        maxTurns: 3,
      });
      expect(result.ok).toBe(false);
      expect(result.errorCode).toBe("command_failed");
      expect(sent).toEqual(
        line.startsWith("inspect") ? ["click", "inspect"] : ["click"],
      );
    },
  );

  it.each([
    ["changed", "skipped", true],
    ["unavailable", "skipped", false],
    ["changed", "error", false],
  ] as const)(
    "rechecks a scrolled link only after a proven pre-down skip (%s, %s)",
    async (pixel, status, canRecheck) => {
      let attempt = 0;
      const { planner, commands, ring, add } = fixture(
        async function* (input) {
          attempt++;
          if (attempt === 1) yield "scroll 200 300 0 120\n";
          else if (attempt === 2) yield "click 220 300\nclick 220 300\n";
          else if (attempt === 3) {
            expect(input.frameMeta?.seq).toBe(3);
            yield "click 530 420\n";
          } else yield "done\n";
        },
        {
          sendCommands(data) {
            commands.push(data);
            const skipped = commands.length === 2;
            planner.handleCommandResult({
              cmd_id: data.cmd_id,
              ok: !skipped,
              status: skipped ? status : "succeeded",
              ...(skipped
                ? {
                    code: "stale_context" as const,
                    aborted_at: 0,
                    observed: {
                      skipped_before_down: "image_superseded",
                      pixel_check: pixel,
                    },
                  }
                : {}),
              completed_monotonic_ms: 100 * commands.length + 5,
            });
            const seq = commands.length + 1;
            add(meta(seq));
            ring.setAxElements({
              ...table(seq),
              elements: [
                {
                  ...table(seq).elements[0]!,
                  role: "AXLink",
                  name: "Page " + seq,
                },
              ],
            });
            return true;
          },
        },
      );
      const result = await planner.runTurn({
        ...params,
        userText: "Click the reference link in this tab",
        maxTurns: 4,
      });
      expect(commands.map((cmd) => cmd.cmds[0]!.line)).toEqual([
        "scroll 200 300 0 120",
        "click 220 300",
        ...(canRecheck ? ["click 530 420"] : []),
      ]);
      expect(result.ok).toBe(canRecheck);
    },
  );

  it("locates a single link on a new frame after scrolling, even for one streamed chunk", async () => {
    const observations: number[] = [];
    const { planner, add, ring, commands } = fixture(
      async function* (input) {
        observations.push(input.frameMeta!.seq);
        if (observations.length === 1) {
          yield "scroll 200 300 0 120\nclick 220 300\ndone\n";
        } else if (observations.length === 2) {
          yield "click 530 420\n";
        } else yield "done\n";
      },
      {
        sendCommands(data) {
          commands.push(data);
          const seq = commands.length + 1;
          planner.handleCommandResult({
            cmd_id: data.cmd_id,
            ok: true,
            status: "succeeded",
            completed_monotonic_ms: 100 * seq - 15,
          });
          add(meta(seq));
          ring.setAxElements({
            ...table(seq),
            elements: [
              {
                ...table(seq).elements[0]!,
                role: "AXLink",
                name: "Page " + seq,
              },
            ],
          });
          return true;
        },
      },
    );
    const result = await planner.runTurn({
      ...params,
      userText: "Click the reference link in this tab",
      maxTurns: 3,
    });
    expect(commands.flatMap((d) => d.cmds.map((c) => c.line))).toEqual([
      "scroll 200 300 0 120",
      "click 530 420",
    ]);
    expect(observations).toEqual([1, 2, 3]);
    expect(result.ok, result.error).toBe(true);
  });

  it("does not use a pre-scroll frame or a claimed completion to follow a link", async () => {
    const plans = vi.fn();
    const { planner, add, commands } = fixture(
      async function* () {
        plans();
        yield "scroll 200 300 0 120\n";
        yield "click 220 300\ndone\n";
      },
      {
        sendCommands(data) {
          commands.push(data);
          planner.handleCommandResult({
            cmd_id: data.cmd_id,
            ok: true,
            status: "succeeded",
            completed_monotonic_ms: 205,
          });
          add(meta(2)); // A later delivery, acquired 5 ms before the receipt.
          return true;
        },
      },
    );
    const result = await planner.runTurn({
      ...params,
      userText:
        "\u8bf7\u70b9\u51fb\u6587\u7ae0\u7684\u4ecb\u7ecd\u94fe\u63a5\uff0c\u7559\u5728\u5f53\u524d\u7a97\u53e3\u3002",
      maxTurns: 3,
    });
    expect(result).toMatchObject({
      ok: false,
      errorCode: "no_post_action_frame",
    });
    expect(plans).toHaveBeenCalledTimes(1);
    expect(commands.flatMap((d) => d.cmds.map((c) => c.line))).toEqual([
      "scroll 200 300 0 120",
    ]);
  });

  it("observes again after an invalid answer during link verification without sending another click", async () => {
    let attempts = 0;
    const { planner, commands, add, ring } = fixture(
      async function* (input) {
        attempts++;
        if (attempts === 1) yield "click #1\n";
        else if (attempts === 2) throw new InvalidReasoningBoundary();
        else {
          expect(input.linkPhase).toBe("loading");
          expect(input.frameMeta?.seq).toBe(4);
          yield "done\n";
        }
      },
      {
        sendCommands(data) {
          commands.push(data);
          planner.handleCommandResult({
            cmd_id: data.cmd_id,
            ok: true,
            status: "succeeded",
            completed_monotonic_ms: 205,
          });
          add(meta(3));
          ring.setAxElements({
            ...table(3),
            elements: [
              { ...table(3).elements[0]!, role: "AXLink", name: "Arrival" },
            ],
          });
          return true;
        },
        sendInspectRequest() {
          add(meta(4));
          ring.setAxElements(table(4));
          return true;
        },
      },
    );
    const result = await planner.runTurn({
      ...params,
      userText: "Click the reference link in this tab",
      maxTurns: 3,
    });
    expect(result.ok, result.error).toBe(true);
    expect(commands.map((d) => d.cmds[0]!.line)).toEqual(["click #1"]);
    expect(attempts).toBe(3);
  });

  it.each(["one chunk", "separate chunks", "split label"] as const)(
    "does not preview or draw a search result on the submitting page (%s)",
    async (split) => {
      const draw = vi.fn<PlannerDispatchSink["sendInkDraw"]>();
      const frames: number[] = [];
      const before = (seq: number) => ({
        ...table(seq),
        elements: [
          {
            ...table(seq).elements[0]!,
            role: "AXComboBox",
            name: "Search",
            bounds: [250, 170, 70, 36] as const,
          },
        ],
      });
      const visualUpdates: string[] = [];
      const { planner, add, ring, commands } = fixture(
        async function* (input) {
          frames.push(input.frameMeta!.seq);
          if (frames.length === 1) {
            const submit = 'click #1\ntype "orchard"\npress return\n';
            const old = 'circle 221 120 55 "departing"\ndone\n';
            if (split === "one chunk") yield submit + old;
            else if (split === "separate chunks") {
              yield submit;
              yield old;
            } else {
              yield submit + old.slice(0, -9);
              yield old.slice(-9);
            }
          } else yield "circle 600 510 70\ndone\n";
        },
        {
          sendInkDraw: draw,
          sendCommands(data) {
            if (data.stream_updates?.length) {
              visualUpdates.push(...data.stream_updates.map((s) => s.op));
              return true;
            }
            commands.push(data);
            planner.handleCommandResult({
              cmd_id: data.cmd_id,
              ok: true,
              status: "succeeded",
              completed_monotonic_ms: 205,
            });
            if (data.cmds[0]!.verb === "press") {
              add(meta(3));
              ring.setAxElements(before(3));
              setTimeout(() => {
                add(meta(4));
                ring.setAxElements({
                  ...table(4),
                  elements: [
                    {
                      ...table(4).elements[0]!,
                      role: "AXLink",
                      name: "Result",
                    },
                  ],
                });
              }, 40);
            }
            return true;
          },
        },
      );
      ring.setAxElements(before(1));
      const outcome = await planner.runTurn({
        ...params,
        userText: "Search Google for orchard and then circle the first result",
        maxTurns: 3,
      });
      expect(visualUpdates).toEqual([]);
      expect(frames).toEqual([1, 4]);
      expect(draw).toHaveBeenCalledTimes(1);
      expect(commands.flatMap((d) => d.cmds.map((c) => c.verb))).toEqual([
        "click",
        "type",
        "press",
      ]);
      expect(outcome.ok, outcome.error).toBe(true);
    },
  );

  it("rejects a displacement that cannot fit either orientation of a complete chessboard", async () => {
    let phase = 0;
    const { planner, commands, add, ring } = fixture(
      async function* () {
        yield ["drag 250 750 250 500\n", "drag 302 669 302 511\n", "done\n"][
          phase++
        ] ?? "done\n";
      },
      {
        sendCommands(d) {
          commands.push(d);
          planner.handleCommandResult({
            cmd_id: d.cmd_id,
            ok: true,
            status: "succeeded",
            completed_monotonic_ms: 205,
          });
          add(
            meta(3, {
              frame_gen: 2,
              width: 1512,
              height: 982,
              active_display_rect: [0, 0, 1512, 982],
            }),
          );
          return true;
        },
      },
    );
    add(
      meta(2, {
        frame_gen: 2,
        width: 1512,
        height: 982,
        active_display_rect: [0, 0, 1512, 982],
      }),
    );
    ring.setAxElements(table(2));
    const result = await planner.runTurn({
      ...params,
      userText: "On this chessboard move e2 to e4. Only this move.",
      coordinateSpace: "norm1000",
      maxTurns: 3,
    });
    expect(
      commands.flatMap((d) => d.cmds.map((c) => c.line)),
      result.error,
    ).toEqual(["drag 302 669 302 511"]);
    expect(result.ok, result.error).toBe(true);
  });

  it("recovers a lost submission still with a single read of the same window", async () => {
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout", "performance"] });
    try {
      const observed: number[] = [];
      const read = vi.fn(
        (
          request: Parameters<
            NonNullable<PlannerDispatchSink["sendInspectRequest"]>
          >[0],
        ) => {
          expect(request.tier).toBe("standard");
          expect(request.read_labels).not.toBe(true);
          add(meta(2, { request_id: request.request_id }));
          ring.setAxElements(table(2));
          return true;
        },
      );
      const { planner, add, ring, commands } = fixture(
        async function* (input) {
          if (input.axElements) observed.push(input.axElements.frame_seq);
          yield 'done "observed"';
        },
        { sendInspectRequest: read },
        3_000,
      );
      const pending = planner.runTurn({
        ...params,
        targetPid: 10,
        targetBundleId: "test",
        submittedMonotonicMs: 195,
      });
      await vi.advanceTimersByTimeAsync(200);
      expect(read).not.toHaveBeenCalled();
      expect(observed).toEqual([]);
      await vi.advanceTimersByTimeAsync(1_801);
      expect(read).toHaveBeenCalledTimes(1);
      expect((await pending).ok).toBe(true);
      expect(observed).toEqual([2]);
      expect(commands).toEqual([]);
      expect(ring.pendingWaiterCount).toBe(0);
    } finally {
      vi.useRealTimers();
    }
  });

  it.each([
    "fast",
    "cancelled",
    "other-pid",
    "other-generation",
    "switch-on-refresh",
    "switch-during-ax",
    "owner-during-ax",
    "expired",
    "stale",
    "no-reply",
  ])("keeps the submission fence and original timeout on %s", async (event) => {
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout", "performance"] });
    try {
      const model = vi.fn();
      const read = vi.fn(() => {
        if (event === "switch-on-refresh") {
          add(meta(2, { display_id: 3, frame_gen: 2 }));
          ring.setAxElements(table(2));
        } else if (
          event === "switch-during-ax" ||
          event === "owner-during-ax"
        ) {
          add(meta(2));
          setTimeout(() => {
            if (event === "switch-during-ax")
              add(meta(3, { display_id: 3, frame_gen: 2 }));
            else add(meta(3, { capture_pid: 77 }));
            ring.setAxElements(table(2));
          }, 5);
        } else if (event === "stale") {
          add(meta(2, { capture_monotonic_ms: 194 }));
          ring.setAxElements(table(2));
        }
        return true;
      });
      const { planner, ring, commands, add } = fixture(
        async function* () {
          model();
          yield 'done "observed"';
        },
        { sendInspectRequest: read },
        3_000,
      );
      const pending = planner.runTurn({
        ...params,
        targetPid: 10,
        targetBundleId: "test",
        submittedMonotonicMs: 195,
      });
      await vi.advanceTimersByTimeAsync(80);
      if (event === "fast") {
        add(meta(2));
        ring.setAxElements(table(2));
      } else if (event === "other-pid") add(meta(2, { capture_pid: 13 }));
      else if (event === "other-generation")
        add(meta(2, { frame_gen: 2, capture_monotonic_ms: 194 }));
      else if (event === "cancelled") planner.cancelActiveTurn("user_stop");
      // Advance synchronously to simulate a blocked event loop before refresh.
      if (event === "expired") vi.advanceTimersByTime(1_921);
      await vi.advanceTimersByTimeAsync(event === "expired" ? 0 : 1_921);
      expect(ring.pendingWaiterCount).toBe(0);
      expect(read).toHaveBeenCalledTimes(
        [
          "stale",
          "no-reply",
          "switch-on-refresh",
          "switch-during-ax",
          "owner-during-ax",
        ].includes(event)
          ? 1
          : 0,
      );
      expect((await pending).ok).toBe(event === "fast");
      expect(model).toHaveBeenCalledTimes(event === "fast" ? 1 : 0);
      expect(commands).toEqual([]);
    } finally {
      vi.useRealTimers();
    }
  });

  it("rescans the submitted chess image when an identical AX table was coalesced", async () => {
    const seen: (number | undefined)[] = [];
    const seenRequests: (number | undefined)[] = [];
    const { planner, ring, add } = fixture(
      async function* (input) {
        seen.push(input.axElements?.frame_seq);
        yield "done\n";
      },
      {
        sendInspectRequest(req) {
          seenRequests.push(req.ax_frame_seq);
          if (req.ax_frame_seq !== 2) return false;
          ring.setAxElements({ ...table(2), elements: table(1).elements });
          return true;
        },
      },
    );
    ring.setAxElements(table(1));
    add(meta(2));
    await planner.runTurn({
      ...params,
      userText: "On this chessboard move e2 to e4. Only this move.",
      targetPid: 10,
      submittedMonotonicMs: 195,
    });
    expect(seenRequests).toEqual([2]);
    expect(seen).toEqual([2]);
  });

  it("reuses the first board scan when a large control table trails the image by 193 ms", async () => {
    const seen: (number | undefined)[] = [];
    const poll = vi.fn(() => false);
    const { planner, ring, add } = fixture(
      async function* (input) {
        seen.push(input.axElements?.frame_seq);
        yield "done\n";
      },
      { sendInspectRequest: poll },
    );
    add(meta(2));
    const arrival = setTimeout(
      () =>
        ring.setAxElements({
          ...board(),
          frame_seq: 2,
          table_id: "table-2",
          truncated: true,
        }),
      193,
    );
    try {
      await planner.runTurn({
        ...params,
        userText: "On this chessboard move e2 to e4. Only this move.",
        targetPid: 10,
        submittedMonotonicMs: 195,
      });
      expect(seen).toEqual([2]);
      expect(poll).not.toHaveBeenCalled();
    } finally {
      clearTimeout(arrival);
    }
  });

  it("rejects an off-board proposal when the matching table arrives during inference", async () => {
    const { planner, ring, commands } = fixture(async function* () {
      ring.setAxElements(board());
      yield "drag 480 680 480 520\n";
    });
    ring.setAxElements({ ...table(1), elements: [] });
    await planner.runTurn({
      ...params,
      userText: "On this chessboard move e2 to e4. Only this move.",
    });
    expect(commands).toHaveLength(0);
  });

  it("does not trust the old board if a same-frame rescan removes it", async () => {
    const { planner, ring, commands } = fixture(async function* () {
      ring.setAxElements({
        ...table(1),
        table_id: "replacement",
        elements: [],
      });
      yield "drag 560 680 560 520\n";
    });
    ring.setAxElements(board());
    await planner.runTurn({
      ...params,
      userText: "On this chessboard move e2 to e4. Only this move.",
    });
    expect(commands).toHaveLength(0);
  });

  it("uses a fresh chessboard control table arriving just after the first JPEG", async () => {
    const seen: (number | undefined)[] = [];
    const { planner, ring, add } = fixture(async function* (input) {
      seen.push(input.axElements?.frame_seq);
      yield "done\n";
    });
    add(meta(2));
    setTimeout(() => ring.setAxElements(table(2)), 80);
    await planner.runTurn({
      ...params,
      userText: "On this chessboard move e2 to e4. Only this move.",
      targetPid: 10,
      submittedMonotonicMs: 195,
    });
    expect(seen).toEqual([2]);
  });

  it.each(["success", "legacy", "lost"] as const)(
    "binds only the initial unqualified key to the spoken focus: %s",
    async (status) => {
      const { planner, commands, add } = fixture(
        async function* (input) {
          yield input.turnNumber === 1 ? "press tab\n" : "done\n";
        },
        {
          sendCommands(d) {
            commands.push(d);
            planner.handleCommandResult({
              cmd_id: d.cmd_id,
              ok: status === "success",
              status: status === "success" ? "succeeded" : "skipped",
              code: status === "success" ? undefined : "stale_context",
              completed_monotonic_ms: 130,
            });
            add(meta(2));
            return true;
          },
        },
        1400,
        status === "legacy" ? [] : ["speech_focus_v1"],
      );
      const result = await planner.runTurn({
        ...params,
        userText: "Press Tab",
        maxTurns: 2,
        fromSpeech: true,
        speechSeq: 13,
      });
      expect(commands.map((c) => c.input_speech_seq)).toEqual(
        status === "legacy" ? [] : [13],
      );
      expect(result.ok).toBe(status === "success");
    },
  );
  it("does not silently pass a link blocked by a sign-in page", async () => {
    const labels: string[] = [];
    const { planner, add, ring } = fixture(
      async function* (input) {
        yield input.linkPhase === "locate"
          ? "click 242 145\n"
          : 'done "Sign-in required"\n';
      },
      {
        sendLabelUpdated(state) {
          labels.push(state);
        },
        sendCommands(d) {
          planner.handleCommandResult({
            cmd_id: d.cmd_id,
            ok: true,
            status: "succeeded",
            completed_monotonic_ms: 225,
          });
          add(meta(3));
          return true;
        },
      },
    );
    ring.clearSensitive();
    add(meta(2));
    const result = await planner.runTurn({
      ...params,
      userText: "Click the reference link in this tab",
      maxTurns: 3,
    });
    expect(result.ok).toBe(false);
    expect(result.errorCode).toBe("unverified_result");
    expect(labels.at(-1)).toBe("error");
  });
  it("only observes after following a link, even when loading changes its index", async () => {
    const clear = vi.fn();
    const phases: (string | undefined)[] = [];
    const { planner, ring, add, commands } = fixture(
      async function* (input) {
        phases.push(input.linkPhase);
        if (phases.length === 1) yield "click #1\nclick #1\ndone\n";
        else if (phases.length === 2) yield "click #2\n";
        else yield "done\n";
      },
      {
        sendInkClear: clear,
        sendCommands(data) {
          commands.push(data);
          planner.handleCommandResult({
            cmd_id: data.cmd_id,
            ok: true,
            status: "succeeded",
            completed_monotonic_ms: 225,
          });
          add(meta(3));
          ring.setAxElements({
            ...table(3),
            elements: [
              {
                ...table(3).elements[0]!,
                role: "AXLink",
                n: 2,
                name: "New page",
              },
            ],
          });
          return true;
        },
      },
    );
    const r = await planner.runTurn({
      ...params,
      userText: "Click the reference link in this tab",
      maxTurns: 3,
    });
    expect(r.ok, r.error).toBe(true);
    expect(clear).toHaveBeenCalledTimes(1);
    expect(phases).toEqual(["locate", "loading", "loading"]);
    expect(commands.map((d) => d.cmds[0]!.line)).toEqual(["click #1"]);
  });

  it.each([
    ["Collect two passes. Verify the count.", "Collect one", 2],
    [
      "\u5e2e\u6211\u83b7\u53d6\u4e24\u4e2a\u4ee3\u5e01\u3002\u8bf7\u6838\u5bf9\u6570\u91cf",
      "\u83b7\u53d6\u4e00\u4e2a",
      2,
    ],
    ["Claim 2 passes", "Claim 1", 2],
    ["Collect two passes. Verify the count.", "Next page", 3],
  ] as const)(
    "bounds successful unit activations without assuming a required click count (%s, %s)",
    async (userText, label, expected) => {
      const { planner, add, ring, commands } = fixture(
        async function* (request) {
          const action =
            label === "Claim 1"
              ? request.turnNumber === 2
                ? "click 640 195"
                : "click 150 195"
              : "press #1";
          yield request.turnNumber! <= 3 ? action + "\n" : "done\n";
        },
        {
          sendCommands(d) {
            commands.push(d);
            planner.handleCommandResult({
              cmd_id: d.cmd_id,
              ok: true,
              status: "succeeded",
              completed_monotonic_ms: 205,
            });
            render(commands.length + 2);
            return true;
          },
        },
      );
      function render(seq: number) {
        add(meta(seq));
        ring.setAxElements({
          ...table(seq),
          elements: [
            {
              ...table(seq).elements[0]!,
              name: label,
              bounds: [150 + (seq % 2) * 240, 180, 120, 35],
            },
          ],
        });
      }
      render(2);
      const result = await planner.runTurn({
        ...params,
        userText,
        maxTurns: 5,
      });
      expect(commands).toHaveLength(expected);
      if (expected === 2) expect(result.ok, result.error).toBe(true);
    },
  );

  it("never replays a complete calculator expression after the requested equals receipt", async () => {
    const bundle = "com.apple.calculator";
    const observed = (seq: number) =>
      meta(seq, { capture_bundle_id: bundle, frontmost_bundle_id: bundle });
    const plans = [
      "press #1\npress #2\npress #3\npress #2\npress #4\npress #1",
      "press #1",
      "done",
    ];
    const prompts: string[] = [];
    const { planner, commands, add, ring } = fixture(
      async function* (input) {
        prompts.push(buildFencedPlannerPrompt(input).user);
        yield (plans.shift() ?? "done") + "\n";
      },
      {
        sendCommands(d) {
          commands.push(d);
          planner.handleCommandResult({
            cmd_id: d.cmd_id,
            ok: true,
            status: "succeeded",
            completed_monotonic_ms: 205,
          });
          render(2 + commands.length);
          return true;
        },
      },
    );
    function render(seq: number) {
      add(observed(seq));
      ring.setAxElements({
        ...table(seq),
        target_bundle_id: bundle,
        elements: ["All Clear", "7", "Subtract", "Equals"].map((name, i) => ({
          n: i + 1,
          name,
          role: "AXButton",
          actions: ["AXPress"],
          bounds: [160 + 50 * i, 180, 40, 32] as const,
        })),
      });
    }
    render(2);
    const result = await planner.runTurn({
      ...params,
      userText: "Clear the display. Enter 7-7 and press equals.",
      maxTurns: 5,
    });
    expect(commands.flatMap((d) => d.cmds.map((c) => c.line))).toEqual([
      "press #1",
      "press #2",
      "press #3",
      "press #2",
      "press #4",
    ]);
    expect(prompts[1]).toContain("Equals was pressed");
    expect(result.ok, result.error).toBe(true);
  });

  it("rejects a proposed drag across the wrong squares without generating a move", async () => {
    const requests: string[] = [];
    const { planner, commands, ring } = fixture(async function* (turn) {
      requests.push(buildFencedPlannerPrompt(turn).user);
      yield "drag 520 756 520 504\ndone\n";
    });
    ring.setAxElements(board());
    const result = await planner.runTurn({
      ...params,
      userText: "On this chessboard move e2 to e4. Only this move.",
      maxTurns: 3,
    });
    expect(commands).toHaveLength(0);
    expect(result.ok).toBe(false);
    expect(requests[0]).toContain("e2 @560,680");
    expect(requests[0]).toContain("e4 @560,520");
  });

  function board(): AxElementsData {
    return {
      ...table(1),
      elements: [
        {
          n: 1,
          name: "",
          role: "AXGroup",
          actions: ["AXPress"],
          bounds: [200, 180, 320, 320],
        },
      ],
    };
  }

  it("requires a single visible board and presents both possible orientations", () => {
    const axes = board();
    const view = (axElements: AxElementsData) =>
      buildFencedPlannerPrompt({
        ...params,
        turnId: "test",
        turnNumber: 1,
        frameJpeg: new Uint8Array([1]),
        userText: "On this chessboard move e2 to e4. Only this move.",
        frameMeta: meta(1),
        axElements,
      }).user;
    expect(view(axes)).toContain("e2 @480,280");
    const item = axes.elements[0]!;
    for (const changes of [
      { frame_seq: 0 },
      { target_pid: 99 },
      { elements: [] },
      {
        elements: [
          item,
          { ...item, n: 2, bounds: [530, 180, 320, 320] as const },
        ],
      },
      ...[
        { in_dialog: true },
        { enabled: false },
        { role: "AXButton" },
        { bounds: [240, 260, 320, 320] as const },
        { bounds: [200, 180, 320, 120] as const },
      ].map((change) => ({ elements: [{ ...item, ...change }] })),
    ])
      expect(view({ ...axes, ...changes })).not.toContain("Square centers");
  });

  it.each([
    ['done "verified"', true],
    ['done "unverified"', false],
    ['done "unclear"', false],
  ] as const)(
    "resolves an ambiguous drop report once with no second gesture (%s)",
    async (reply, accepted) => {
      const plans = ["drag 250 500 780 500", 'done "One drop"', reply];
      const { planner, commands, add } = fixture(
        async function* () {
          yield (plans.shift() ?? "done") + "\n";
        },
        {
          sendCommands(d) {
            commands.push(d);
            planner.handleCommandResult({
              cmd_id: d.cmd_id,
              ok: true,
              status: "succeeded",
              completed_monotonic_ms: 205,
            });
            add(meta(3));
            return true;
          },
        },
      );
      const result = await planner.runTurn({
        ...params,
        userText: "Drag to the blue circle and release once.",
        maxTurns: 5,
      });
      expect(result.ok).toBe(accepted);
      expect(plans).toHaveLength(0);
      expect(commands).toHaveLength(1);
    },
  );

  describe("fixed pixel scroll", () => {
    const down = "scroll 90 100 0 240";
    const up = "scroll 90 100 0 -320";
    const cn =
      "\u53ea\u5728\u6eda\u52a8\u533a\u57df\u5411\u4e0b\u6eda\u52a8 240 \u50cf\u7d20\u3002";

    async function trial(userText: string, plans: string[], outcome = "ok") {
      const prompts: string[] = [];
      const { planner, commands, add } = fixture(
        async function* (input) {
          prompts.push(input.feedback?.join(" ") ?? "");
          yield (plans.shift() ?? "done") + "\n";
        },
        {
          sendCommands(d) {
            commands.push(d);
            if (outcome === "timeout" || outcome === "unacknowledged")
              return true;
            planner.handleCommandResult({
              cmd_id: d.cmd_id,
              ok: outcome !== "unknown",
              ...(outcome === "partial"
                ? { aborted_at: 0 }
                : outcome === "unknown" || outcome === "contradiction"
                  ? { code: "effect_unknown" as const }
                  : { status: "succeeded" as const }),
              completed_monotonic_ms: 205,
            });
            if (outcome !== "no-frame") add(meta(2 + commands.length));
            return true;
          },
        },
      );
      const result = await planner.runTurn({
        ...params,
        userText,
        awaitCommandResults: outcome !== "unacknowledged",
        maxTurns: 5,
      });
      return {
        result,
        prompts,
        lines: commands.flatMap((d) => d.cmds.map((c) => c.line)),
      };
    }

    it("recognizes only an explicit direction and pixel unit for a single task", () => {
      expect(requestedPixelScroll(cn)).toEqual({ dx: 0, dy: 240 });
      expect(requestedPixelScroll("Scroll left 5000px.")).toEqual({
        dx: -5000,
        dy: 0,
      });
      expect(
        requestedPixelScroll("Please scroll down exactly 34 pixels!"),
      ).toEqual({ dx: 0, dy: 34 });
      expect(
        requestedPixelScroll("\u8bf7\u5411\u53f3\u6eda\u52a8120\u50cf\u7d20"),
      ).toEqual({ dx: 120, dy: 0 });
      for (const line of [
        "Scroll down 5001 px",
        "Scroll down 0 px",
        "Scroll down by 240.5px",
        "Scroll down a little",
        "Scroll down 240px?",
        "Scroll up 2 pages",
        "Scroll down 240",
        "Don't scroll down 240 pixels",
        'Type "scroll down 240px"',
        "Scroll down 240px in both panes",
        "Scroll down 240 pixels in four panels",
        "Scroll down 240px in the game while holding Shift",
        "\u5728\u6e38\u620f\u4e2d\u6309\u4f4fW\u5411\u4e0b\u6eda\u52a8240\u50cf\u7d20",
        "\u57283\u4e2a\u7a97\u53e3\u5411\u4e0b\u6eda\u52a8240\u50cf\u7d20",
        "Scroll down 240 pixels twice",
        "Scroll down 240px, then type your name",
        "\u4e0d\u8981\u5411\u4e0b\u6eda\u52a8 240 \u50cf\u7d20",
        "\u5728\u4e24\u4e2a\u7a97\u53e3\u5404\u5411\u4e0b\u6eda\u52a8240\u50cf\u7d20",
      ])
        expect(requestedPixelScroll(line), line).toBeUndefined();
    });

    it.each(["AXWindow", "AXScrollArea"])(
      "checks a known %s again before scrolling",
      async (role) => {
        const target = (name: string): AxElementsData => ({
          ...table(1),
          elements: [
            {
              n: 1,
              name,
              role,
              bounds: [100, 100, 800, 450],
              enabled: true,
              actions: [],
            },
          ],
        });
        const { planner, commands, ring } = fixture(async function* () {
          ring.setAxElements(target("Replacement"));
          yield down + "\n";
        });
        ring.setAxElements(target("Original"));
        const result = await planner.runTurn({ ...params, userText: cn });
        expect(commands).toHaveLength(0);
        expect(result.ok).toBe(false);
      },
    );

    it.each(["app", "display", "late", "unchanged"])(
      "rejects unrelated or unverified scroll evidence: %s",
      async (change) => {
        const other = meta(4, {
          capture_pid: 11,
          frontmost_bundle_id: "other",
          capture_bundle_id: "other",
        });
        const { planner, commands, add } = fixture(
          async function* (input) {
            if (input.turnNumber === 1) yield down + "\n";
            else {
              if (change === "late") add(other);
              yield 'done "verified"\n';
            }
          },
          {
            sendCommands(d) {
              commands.push(d);
              planner.handleCommandResult({
                cmd_id: d.cmd_id,
                ok: true,
                status: "succeeded",
                completed_monotonic_ms: 205,
              });
              add(
                change === "app"
                  ? other
                  : meta(
                      3,
                      change === "display"
                        ? { display_id: 3 }
                        : change === "unchanged"
                          ? {
                              verification_cmd_id: d.cmd_id,
                              screen_unchanged_after_action: true,
                            }
                          : {},
                    ),
              );
              return true;
            },
          },
        );
        const result = await planner.runTurn({
          ...params,
          userText: cn,
          maxTurns: 3,
        });
        expect(result.ok).toBe(false);
        expect(commands).toHaveLength(1);
      },
    );

    it("does not replay after the receipt, including a suffix and a new target", async () => {
      const t = await trial(cn, [
        down + "\n" + down + "\nclick 100 100\ndone",
        "scroll 110 120 0 240",
        "done",
      ]);
      expect(t.lines).toEqual([down]);
      expect(t.result.ok).toBe(true);
      expect(t.prompts).toHaveLength(3);
      expect(t.prompts[1]).toContain("Do not scroll again");
    });

    it.each([
      "scroll 90 100 0 320",
      "scroll 90 100 12 -320",
      "scroll 90 100 0 -160",
      "scroll 90 100 0 -321",
      "press pagedown",
      "click 100 100",
    ])(
      "requires one exact vector before dispatch instead of %s",
      async (wrong) => {
        const t = await trial("Scroll up by 320 pixels in the sidebar.", [
          wrong,
          up,
          'done "verified"',
        ]);
        expect(t.lines).toEqual([up]);
        expect(t.result.ok).toBe(true);
      },
    );

    it("never treats an early done or a reported miss as proof", async () => {
      const empty = await trial(cn, ["done"]);
      expect(empty.lines).toEqual([]);
      expect(empty.result.ok).toBe(false);
      const miss = await trial("Scroll down 240px.", [
        down,
        'done "unverified"',
      ]);
      expect(miss.lines).toEqual([down]);
      expect(miss.result.ok).toBe(false);
    });

    it.each([
      "partial",
      "unknown",
      "timeout",
      "no-frame",
      "unacknowledged",
      "contradiction",
    ])("does not resend or claim success on %s", async (outcome) => {
      const t = await trial(cn, [down, down, "done"], outcome);
      expect(t.lines).toEqual([down]);
      expect(t.result.ok).toBe(false);
    });

    it.each([
      "Scroll down 240 pixels twice",
      "Scroll down until you find the article",
      "Scroll down 240 px in each window",
      "Scroll down 240 pixels and click next",
      "Scroll down 2 pages",
      "Scroll down 5",
      "\u6bcf\u6b21\u5411\u4e0b\u6eda\u52a8 240 \u50cf\u7d20\uff0c\u76f4\u5230\u7ed3\u675f",
    ])("keeps multiple steps for %s", async (userText) => {
      const t = await trial(userText, [down, down, "done"]);
      expect(t.lines).toEqual([down, down]);
    });
  });

  it("keeps a reported miss incomplete after a single drag receipt", async () => {
    const states: string[] = [];
    const { planner, commands, add } = fixture(
      async function* (input) {
        yield input.turnNumber === 1
          ? "drag 456 657 456 501\n"
          : 'done "Pawn still on e2"\n';
      },
      {
        sendLabelUpdated(state) {
          states.push(state);
        },
        sendCommands(d) {
          commands.push(d);
          planner.handleCommandResult({
            cmd_id: d.cmd_id,
            ok: true,
            status: "succeeded",
            completed_monotonic_ms: 205,
          });
          add(meta(3));
          return true;
        },
      },
    );
    const result = await planner.runTurn({
      ...params,
      userText: "On this chessboard move e2 to e4. Only this move.",
      maxTurns: 3,
    });
    expect(result.errorCode).toBe("unverified_result");
    expect(commands).toHaveLength(1);
    expect(states.at(-1)).toBe("error");
  });

  it.each([
    ["Drag the orange piece over the target and release once.", 1],
    [
      "\u628a\u5706\u7247\u62d6\u5165\u5706\u5708\uff0c\u677e\u5f00\u4e00\u6b21\u3002",
      1,
    ],
    ["Drag the piece twice", 2],
    ["Click once, then drag both items to the tray", 2],
    ["\u62d6\u52a8\u4e00\u6b21\uff0c\u7136\u540e\u518d\u62d6\u4e00\u6b21", 2],
  ] as const)(
    "checks the requested number of drops before dispatch for %s",
    async (userText, count) => {
      const drag = "drag 456 657 740 657";
      const plans = [
        drag + "\n" + drag,
        ...(count === 1 ? [drag] : []),
        "done",
      ];
      const { planner, add, commands } = fixture(
        async function* () {
          yield (plans.shift() ?? "done") + "\n";
        },
        {
          sendCommands(d) {
            commands.push(d);
            planner.handleCommandResult({
              cmd_id: d.cmd_id,
              ok: true,
              status: "succeeded",
              completed_monotonic_ms: 205,
            });
            add(meta(2 + commands.length));
            return true;
          },
        },
      );
      const result = await planner.runTurn({
        ...params,
        userText,
        maxTurns: 4,
      });
      expect(commands.flatMap((d) => d.cmds.map((c) => c.line))).toEqual(
        Array(count).fill(drag),
      );
      expect(result.ok, result.error).toBe(true);
    },
  );

  it("limits a single chess move to one verified drag even with a click suffix", async () => {
    const plans = [
      "click 426 628\nclick 455 579\ndone\n",
      "drag 456 657 456 501\nclick 456 423\ndone\n",
      "click 426 628\ndone\n",
      "done\n",
    ];
    const { planner, commands, add } = fixture(
      async function* () {
        yield plans.shift() ?? "done\n";
      },
      {
        sendCommands(d) {
          commands.push(d);
          planner.handleCommandResult({
            cmd_id: d.cmd_id,
            ok: true,
            status: "succeeded",
            completed_monotonic_ms: 205,
          });
          add(meta(2 + commands.length));
          return true;
        },
      },
    );
    const result = await planner.runTurn({
      ...params,
      userText:
        "On this chessboard move the pawn from e2 to e4. Only this move.",
      maxTurns: 4,
    });
    expect(commands.flatMap((d) => d.cmds.map((c) => c.line))).toEqual([
      "drag 456 657 456 501",
    ]);
    expect(result.ok, result.error).toBe(true);
    expect(plans).toHaveLength(0);
  });

  it("does not accept a single chess move without a receipt", async () => {
    const { planner, commands } = fixture(async function* () {
      yield "done\n";
    });
    const result = await planner.runTurn({
      ...params,
      userText:
        "\u5728\u56fd\u9645\u8c61\u68cb\u68cb\u76d8\u4e0a\u628a g8 \u7684\u9a6c\u8d70\u5230 f6\u3002\u53ea\u8d70\u8fd9\u4e00\u6b65\u3002",
    });
    expect(commands).toHaveLength(0);
    expect(result.ok).toBe(false);
  });

  it("retires the previous page mark after a screenshot-only link click", async () => {
    const clear = vi.fn();
    const { planner, ring, add, commands } = fixture(
      async function* (input) {
        expect(input.axElements).toBeUndefined();
        yield input.linkPhase === "locate" ? "click 242 145\n" : "done\n";
      },
      {
        sendInkClear: clear,
        sendCommands(d) {
          commands.push(d);
          expect(clear).not.toHaveBeenCalled();
          planner.handleCommandResult({
            cmd_id: d.cmd_id,
            ok: true,
            status: "succeeded",
            completed_monotonic_ms: 225,
          });
          add(meta(3));
          return true;
        },
      },
    );
    ring.clearSensitive();
    add(meta(2));
    const result = await planner.runTurn({
      ...params,
      userText: "Click the reference link in this tab",
      maxTurns: 3,
    });
    expect(result.ok, result.error).toBe(true);
    expect(commands).toHaveLength(1);
    expect(clear).toHaveBeenCalledTimes(1);
  });

  it.each([
    "Search Google for orchard",
    "\u5728\u5f53\u524d Google \u7a97\u53e3\u91cc\u641c\u7d22 orchard\uff0c\u7b49\u641c\u7d22\u7ed3\u679c\u51fa\u73b0\u3002",
  ])(
    "waits for a post-submit page change without clicking or narrating the departing page (%s)",
    async (userText) => {
      const sendSay = vi.fn();
      const seen: number[] = [];
      const phases: (string | undefined)[] = [];
      const results = (seq: number, name: string) => ({
        ...table(seq),
        elements: [
          {
            ...table(seq).elements[0]!,
            name,
            role: name === "Results" ? "AXLink" : "AXComboBox",
            bounds: [250, 170, 70, 36] as const,
          },
        ],
      });
      const { planner, add, ring, commands } = fixture(
        async function* (input) {
          seen.push(input.frameMeta!.seq);
          phases.push(input.searchPhase);
          if (seen.length === 1)
            yield 'click #1\ntype "orchard"\npress return\nclick #1\n';
          else if (seen.length === 2)
            yield 'click #1\ntype "orchard"\npress return\n';
          else yield 'done "Results loaded"\n';
        },
        {
          sendSay,
          sendCommands(data) {
            commands.push(data);
            planner.handleCommandResult({
              cmd_id: data.cmd_id,
              ok: true,
              status: "succeeded",
              completed_monotonic_ms: 205,
            });
            if (data.cmds[0]!.verb === "press") {
              add(meta(3));
              ring.setAxElements(results(3, "Suggest"));
              setTimeout(() => {
                add(meta(4));
                ring.setAxElements(results(4, "Results"));
              }, 70);
            }
            return true;
          },
        },
      );
      ring.setAxElements(results(1, "Search"));
      const r = await planner.runTurn({
        ...params,
        userText,
        maxTurns: 3,
      });
      expect(r.ok, r.error).toBe(true);
      expect(commands.flatMap((c) => c.cmds.map((i) => i.verb))).toEqual([
        "click",
        "type",
        "press",
      ]);
      expect(sendSay).not.toHaveBeenCalled();
      expect(seen).toEqual([1, 4, 4]);
      expect(phases).toEqual(["query", "results", "results"]);
    },
  );

  it("keeps a stale game retry on one decision per new frame", async () => {
    const observations: number[] = [];
    const inputs: string[] = [];
    let feedback = "";
    const { planner, add } = fixture(
      async function* (input) {
        observations.push(input.frameMeta!.seq);
        if (observations.length === 1) yield "click 300 350\n";
        else if (observations.length === 2) {
          feedback = input.feedback?.join(" ") ?? "";
          yield "steer d\n";
        } else yield "done\n";
      },
      {
        sendCommands(data) {
          inputs.push(data.cmds[0]!.line);
          const skipped = inputs.length === 1;
          planner.handleCommandResult({
            cmd_id: data.cmd_id,
            ok: !skipped,
            status: skipped ? "skipped" : "succeeded",
            code: skipped ? "stale_context" : "ok",
            ...(skipped
              ? {
                  aborted_at: 0,
                  observed: { skipped_before_down: "image_superseded" },
                }
              : {}),
            completed_monotonic_ms: 100 * inputs.length + 20,
          });
          add(meta(inputs.length + 1));
          return true;
        },
      },
    );
    const result = await planner.runTurn({
      ...params,
      userText: "Play Poke Survivor. Dodge enemies until death.",
      maxTurns: 3,
    });
    expect(result.ok).toBe(true);
    expect(observations).toEqual([1, 2, 3]);
    expect(inputs).toEqual(["click 300 350", "hold d", "release all"]);
    expect(feedback).toMatch(/steer/);
    expect(feedback).not.toContain("hold, wait, release");
  });

  it("stops when cancellation arrives before the input interruption", async () => {
    const sent: string[] = [];
    const { planner, add } = fixture(
      async function* () {
        yield 'wait 5000\nclick 80 70\ndone "bad"';
      },
      {
        sendCommands(d) {
          sent.push(d.cmds[0]!.verb);
          planner.handleCommandResult({
            cmd_id: d.cmd_id,
            ok: false,
            status: "skipped",
            code: "cancelled",
            completed_monotonic_ms: 205,
          });
          add(meta(3));
          return true;
        },
      },
    );
    const result = await planner.runTurn({ ...params, maxTurns: 2 });
    expect(result.cancelledReason).toBe("command_cancelled");
    expect(result.ok).toBe(false);
    expect(sent).toEqual(["wait"]);
  });

  it("does not use a later network timestamp as a freshness proof after input", async () => {
    const { planner, add, commands } = fixture(async function* () {
      yield "press w";
    });
    planner.recordPhysicalInterrupt(150);
    add(meta(2, { capture_monotonic_ms: undefined, capture_ntp_ms: 999999 }));
    const result = await planner.runTurn(params);
    expect(commands).toHaveLength(0);
    expect(result.errorCode).toBe("stale_context");
  });

  it.each([
    ["error", undefined],
    ["skipped", 1],
    [undefined, undefined],
  ] as const)(
    "does not replay an ambiguous stale receipt (%s, index %s)",
    async (status, aborted_at) => {
      let calls = 0;
      const { planner, add } = fixture(
        async function* () {
          calls++;
          yield 'click 50 50\ndone "bad"';
        },
        {
          sendCommands(data) {
            planner.handleCommandResult({
              cmd_id: data.cmd_id,
              ok: false,
              status,
              code: "stale_context",
              aborted_at,
            });
            add(meta(3));
            return true;
          },
        },
      );
      const result = await planner.runTurn({ ...params, maxTurns: 4 });
      expect(result).toMatchObject({ ok: false, errorCode: "stale_context" });
      expect(calls).toBe(1);
    },
  );

  it.each([undefined, 0])(
    "replans from a fresh observation after a known failure (index %s)",
    async (aborted_at) => {
      const { planner, add, ring } = fixture(
        async function* (input) {
          if (input.turnNumber === 1) yield "click 50 50\n";
          else {
            expect(input.frameMeta?.seq).toBe(6);
            expect(input.axElements?.frame_seq).toBe(6);
            expect(input.feedback?.length).toBeGreaterThan(0);
            yield 'done "verified"';
          }
        },
        {
          sendCommands(d) {
            planner.handleCommandResult({
              cmd_id: d.cmd_id,
              ok: false,
              status: "skipped",
              code: "stale_context",
              aborted_at,
              completed_monotonic_ms: 205,
            });
            add(meta(2)); // Captured before completion.
            add(meta(3, { capture_pid: 33 }));
            add(meta(4, { capture_bundle_id: "other" }));
            add(meta(5, { capture_monotonic_ms: undefined }));
            ring.setAxElements(table(3, 33));
            setImmediate(() => {
              add(meta(6));
              ring.setAxElements(table(6));
            });
            return true;
          },
        },
      );
      const result = await planner.runTurn({ ...params, maxTurns: 2 });
      expect(result.ok).toBe(true);
      expect(result.telemetry?.steps?.[0]?.postFrameSeq).toBe(6);
    },
  );

  it("checks the held modifier at execution and refuses a late confirmation", async () => {
    let confirm = "";
    const { planner, commands } = fixture(
      async function* () {
        yield "hold cmd\npress return\npress tab\n";
      },
      {
        sendConfirmRequest(id, cmdId, _summary, _seconds, binding) {
          const approved = confirm === "";
          confirm = id;
          queueMicrotask(() =>
            planner.handleConfirmResponse({
              confirm_id: id,
              approved,
              source: "tab",
              cmd_id: cmdId,
              check_id: binding.check_id,
            }),
          );
        },
      },
    );
    const result = await planner.runTurn(params);
    expect(result.cancelledReason).toBe("confirm_denied");
    expect(result.records[1]?.verdict.rule).toBe("rule3_always_confirm");
    expect(confirm).not.toBe("");
    expect(
      planner.handleConfirmResponse({ confirm_id: confirm, approved: true }),
    ).toBe(false);
    expect(commands.map((c) => c.cmds[0]?.verb)).toEqual(["hold", "release"]);
  });

  it("releases old holds before the next task even while its generator is still open", async () => {
    const sent: string[] = [];
    let closeOld!: () => void;
    let closeNew!: () => void;
    let releaseId = "";
    const oldStream = new Promise<void>((resolve) => {
      closeOld = resolve;
    });
    const newStream = new Promise<void>((resolve) => {
      closeNew = resolve;
    });
    const { planner } = fixture(
      async function* (input) {
        if (input.userText === "first") {
          yield "hold a\n";
          await oldStream;
        } else {
          yield "hold b\n";
          await newStream;
        }
      },
      {
        sendCommands(d) {
          const line = d.cmds[0]!.line;
          sent.push(line);
          if (line === "release all" && !releaseId) releaseId = d.cmd_id;
          else planner.handleCommandResult({ cmd_id: d.cmd_id, ok: true });
          return true;
        },
      },
    );
    const first = planner.runTurn({ ...params, userText: "first" });
    await new Promise<void>((resolve) => setImmediate(resolve));
    const second = planner.runTurn({ ...params, userText: "second" });
    await new Promise<void>((resolve) => setImmediate(resolve));
    const beforeAck = [...sent];
    planner.handleCommandResult({ cmd_id: releaseId, ok: true });
    await new Promise<void>((resolve) => setImmediate(resolve));
    closeOld();
    const oldResult = await first;
    const afterOldExit = [...sent];
    closeNew();
    await second;
    expect(oldResult.cancelledReason).toBe("superseded_by_new_turn");
    expect(beforeAck).toEqual(["hold a", "release all"]);
    expect(afterOldExit).toEqual(["hold a", "release all", "hold b"]);
    expect(sent).toEqual([...afterOldExit, "release all"]);
  });

  it.each(["drive", "background"] as const)(
    "cleans up %s holds on a display switch without attaching the new target",
    async (mode) => {
      const sent: ComputerCommandsData[] = [];
      const planned: string[] = [];
      let finish!: () => void;
      const wait = new Promise<void>((resolve) => {
        finish = resolve;
      });
      const { planner, add } = fixture(
        async function* (input) {
          planned.push(input.userText);
          if (input.userText === "first") {
            yield "hold a\n";
            await wait;
          } else yield 'done "verified"';
        },
        {
          sendCommands(d) {
            sent.push(d);
            if (d.cmds[0]?.verb !== "release")
              planner.handleCommandResult({ cmd_id: d.cmd_id, ok: true });
            return true;
          },
        },
      );
      const first = planner.runTurn({
        ...params,
        mode,
        targetBundleId: "test",
        userText: "first",
      });
      await new Promise<void>((resolve) => setImmediate(resolve));
      add(meta(2, { frame_gen: 2, display_id: 3, capture_pid: 21 }));
      planner.onDisplayOrAppStateChanged(2, "other");
      finish();
      expect((await first).cancelledReason).toBe("stale_display_frame");
      expect(sent.map((d) => d.cmds[0]?.line)).toEqual([
        "hold a",
        "release all",
      ]);
      const cleanup = sent[1]!;
      expect(cleanup).toEqual({
        cmd_id: expect.any(String),
        mode,
        target_bundle_id: "test",
        frame_seq: 2,
        frame_gen: 2,
        batch_seq: expect.any(Number),
        cmds: [{ line: "release all", verb: "release", args: ["all"] }],
      });
      expect(cleanup.batch_seq).toBeGreaterThan(sent[0]!.batch_seq!);
      const second = planner.runTurn({ ...params, userText: "second" });
      await new Promise<void>((resolve) => setImmediate(resolve));
      expect(planned).toEqual(["first"]);
      expect(
        planner.handleCommandResult({ cmd_id: sent[0]!.cmd_id, ok: true }),
      ).toBe(false);
      expect(
        planner.handleCommandResult({ cmd_id: cleanup.cmd_id, ok: true }),
      ).toBe(true);
      expect((await second).ok).toBe(true);
      expect(planned).toEqual(["first", "second"]);
    },
  );

  it.each(["stale", "timeout", "held", "not_sent"])(
    "retries a %s cleanup only for the old owner and ignores its late result",
    async (failure) => {
      const planned: string[] = [];
      const drains: ComputerCommandsData[] = [];
      const { planner, add } = fixture(
        async function* (input) {
          planned.push(input.userText);
          yield input.userText === "first" ? "hold a\n" : 'done "verified"';
        },
        {
          sendCommands(d) {
            if (d.cmds[0]?.verb !== "release") {
              planner.handleCommandResult({ cmd_id: d.cmd_id, ok: true });
              return true;
            }
            drains.push(d);
            if (drains.length > 1) return true;
            if (failure === "not_sent") return false;
            if (failure === "held")
              planner.handleCommandResult({
                cmd_id: d.cmd_id,
                ok: true,
                held_modifiers: ["shift"],
              });
            if (failure === "stale")
              planner.handleCommandResult({
                cmd_id: d.cmd_id,
                ok: false,
                code: "stale_display_frame",
              });
            return true;
          },
        },
      );
      await planner.runTurn({
        ...params,
        userText: "first",
        targetBundleId: "test",
      });
      const blocked = await planner.runTurn({ ...params, userText: "blocked" });
      expect(blocked.cancelledReason).toBe("input_release_failed");
      add(meta(4, { frame_gen: 3, display_id: 4 }));
      const third = planner.runTurn({
        ...params,
        mode: "guide",
        userText: "third",
      });
      await new Promise<void>((resolve) => setImmediate(resolve));
      expect(drains).toHaveLength(2);
      const retry = drains[1]!;
      expect(retry).toMatchObject({
        mode: "drive",
        target_bundle_id: "test",
        frame_seq: 4,
        frame_gen: 3,
      });
      expect(retry.cmd_id).not.toBe(drains[0]!.cmd_id);
      expect(
        planner.handleCommandResult({ cmd_id: drains[0]!.cmd_id, ok: true }),
      ).toBe(false);
      expect(planned).toEqual(["first"]);
      expect(
        planner.handleCommandResult({ cmd_id: retry.cmd_id, ok: true }),
      ).toBe(true);
      expect((await third).ok).toBe(true);
      expect(planned).toEqual(["first", "third"]);
    },
  );

  it("keeps the cleanup receipt registered through synchronous cancellation", async () => {
    let cleanup = "";
    const { planner } = fixture(
      async function* (input) {
        yield input.userText === "first" ? "hold a\n" : 'done "verified"';
      },
      {
        sendCommands(d) {
          if (d.cmds[0]?.verb === "release") {
            cleanup = d.cmd_id;
            planner.cancelActiveTurn("user_takeover");
          } else planner.handleCommandResult({ cmd_id: d.cmd_id, ok: true });
          return true;
        },
      },
    );
    await planner.runTurn({ ...params, userText: "first" });
    expect(planner.handleCommandResult({ cmd_id: cleanup, ok: true })).toBe(
      true,
    );
    expect((await planner.runTurn(params)).ok).toBe(true);
  });

  it("retains a rejected cleanup on a transport without receipts", async () => {
    let attempts = 0;
    const { planner } = fixture(
      async function* (input) {
        yield input.userText === "first" ? "hold a\n" : 'done "verified"';
      },
      {
        sendCommands(d) {
          return d.cmds[0]?.verb !== "release" || ++attempts > 1;
        },
      },
    );
    const legacy = { ...params, awaitCommandResults: false };
    await planner.runTurn({ ...legacy, userText: "first" });
    expect((await planner.runTurn(legacy)).cancelledReason).toBe(
      "input_release_failed",
    );
    expect((await planner.runTurn(legacy)).ok).toBe(true);
    expect(attempts).toBe(2);
  });

  it.each(["cancelled", "skipped"])(
    "does not start a replacement when input release is %s",
    async (scenario) => {
      const planned: string[] = [];
      let releaseId = "";
      const { planner } = fixture(
        async function* (input) {
          planned.push(input.userText);
          yield input.userText === "first" ? "hold a\n" : 'done "verified"';
        },
        {
          sendCommands(d) {
            if (d.cmds[0]?.verb === "release") releaseId = d.cmd_id;
            else planner.handleCommandResult({ cmd_id: d.cmd_id, ok: true });
            return true;
          },
        },
      );
      await planner.runTurn({ ...params, userText: "first" });
      const second = planner.runTurn({ ...params, userText: "second" });
      if (scenario === "skipped") {
        planner.handleCommandResult({
          cmd_id: releaseId,
          ok: true,
          status: "skipped",
        });
        expect((await second).cancelledReason).toBe("input_release_failed");
      } else {
        planner.cancelActiveTurn("user_takeover");
        expect((await second).cancelledReason).toBe("user_takeover");
        const third = planner.runTurn({ ...params, userText: "third" });
        await new Promise<void>((resolve) => setImmediate(resolve));
        expect(planned).toEqual(["first"]);
        expect(
          planner.handleCommandResult({ cmd_id: releaseId, ok: true }),
        ).toBe(true);
        expect((await third).ok).toBe(true);
      }
      expect(planned).not.toContain("second");
    },
  );

  it("stops after an unconfirmed write before dispatching a dependent action", async () => {
    const sent: string[] = [];
    let calls = 0;
    const { planner, add } = fixture(
      async function* () {
        calls++;
        yield 'type #1 "sample"\npress tab\ndone "bad"';
      },
      {
        sendCommands(data) {
          sent.push(data.cmds[0]!.verb);
          planner.handleCommandResult({
            cmd_id: data.cmd_id,
            ok: false,
            status: "error",
            code: "effect_unknown",
          });
          add(meta(3));
          return true;
        },
      },
    );
    const result = await planner.runTurn({ ...params, maxTurns: 3 });
    expect(sent).toEqual(["type"]);
    expect(calls).toBe(1);
    expect(result).toMatchObject({ ok: false, errorCode: "effect_unknown" });
  });

  it("never retries an unacknowledged action even if a fresh frame arrives", async () => {
    let turns = 0;
    const { planner, add } = fixture(
      async function* () {
        turns++;
        yield 'click 80 70\ndone "bad"';
      },
      {
        sendCommands() {
          add(meta(3));
          return true;
        },
      },
    );
    const res = await planner.runTurn({ ...params, maxTurns: 2 });
    expect(turns).toBe(1);
    expect(res.ok).toBe(false);
    expect(res.errorCode).toBe("command_result_timeout");
    expect(res.records[0]?.commandResult?.error).toBe("command_result_timeout");
  });

  it.each([
    [undefined, 10, true],
    [4, 4, false],
  ] as const)(
    "lets a continuous task verify after eight actions and respects a caller limit of %s",
    async (limit, expectedRounds, verified) => {
      const adapter = new CodexCliModelAdapter({ model: "gpt-6.3-astra" });
      let rounds = 0;
      adapter.planStream = async function* (input) {
        rounds++;
        expect(input.frameMeta?.seq).toBe(rounds);
        // Distinct controls, spaced 50 desktop points apart. The one-pixel
        // jitter case is covered separately by the modality guard tests.
        yield rounds === 10
          ? 'done "verified"'
          : "click " + (400 + 100 * rounds) + " 320";
      };
      const { planner, add, ring } = fixture(adapter.planStream, {
        sendCommands(d) {
          planner.handleCommandResult({
            cmd_id: d.cmd_id,
            ok: true,
            status: "succeeded",
            completed_monotonic_ms: rounds * 100 + 10,
          });
          add(meta(rounds + 1));
          ring.setAxElements(table(rounds + 1));
          return true;
        },
      });
      planner.setModelAdapter(adapter);
      const result = await planner.runTurn({ ...params, maxTurns: limit });
      expect(rounds).toBe(expectedRounds);
      expect(result.ok).toBe(verified);
      if (!verified) expect(result.errorCode).toBe("unverified_result");
    },
  );

  it.each([
    [true, "", 1],
    [false, "", 0],
    [true, "Private instructions", 0],
  ] as const)(
    "prepares only enabled stock Astra before a companion connects (%s, %s)",
    async (enabled, systemPrompt, calls) => {
      const model = new CodexCliModelAdapter({
        model: "gpt-6.3-astra",
        supportsVision: true,
      });
      const prepare = vi.spyOn(model, "prepare").mockImplementation(() => {});
      const engine = new SkydiveEngine({
        enabled,
        settings: {
          provider: model.provider,
          modelName: model.model,
          systemPrompt,
          mode: "drive",
        },
        modelAdapter: model,
      });
      vi.spyOn(engine.server, "start").mockResolvedValue("test");
      try {
        await engine.start();
        expect(prepare).toHaveBeenCalledTimes(calls);
        if (calls)
          expect(prepare).toHaveBeenCalledWith({
            mode: "drive",
            coordinateSpace: "pixels",
            systemPrompt: undefined,
          });
      } finally {
        await engine.stop();
      }
    },
  );

  it("still supports offline dry-run diagnostics", async () => {
    const engine = new SkydiveEngine({
      settings: { provider: "fake", mode: "guide" },
    });
    expect((await engine.runDryRunCheck()).ok).toBe(true);
    await engine.stop("shutdown");
  });
});

function choices(
  seq: number,
  label = seq % 2 ? "Leaf" : "Pine",
): AxElementsData {
  const options = seq % 2 ? ["Leaf", "Pine"] : ["Pine", "Leaf"];
  return {
    ...table(seq),
    elements: [
      {
        n: 21,
        role: "AXHeading",
        name: "Pick " + label,
        enabled: true,
        bounds: [200, 160, 240, 48],
        actions: [],
      },
      {
        n: 25,
        role: "AXWindow",
        name: "Panel",
        bounds: [100, 100, 680, 440],
        actions: [],
      },
      ...options.map((name, i) => ({
        // Chrome can expose a named button without AXPress on its first scan.
        n: seq * 2 + i,
        role: "AXButton",
        name,
        enabled: true,
        bounds: [200 + i * 120, 240, 100, 44] as const,
        actions: ["AXShowMenu"],
      })),
    ],
  };
}

function menu(seq: number): AxElementsData {
  const [heading, top, bottom] = [
    ["Home", "Settings", "History"],
    ["Settings", "General", "Fonts"],
    ["Fonts", "Spacing", "Style"],
    ["Spacing", "Short", "Tall"],
  ][seq - 1]!;
  const base = { actions: [], enabled: true };
  const press = { role: "AXButton", actions: ["AXPress"], enabled: true };
  return {
    ...table(seq),
    elements: [
      {
        ...base,
        n: 1,
        role: "AXWindow",
        name: "Test",
        bounds: [100, 100, 800, 450],
      },
      {
        ...base,
        n: 2,
        role: "AXWebArea",
        name: "Navigation",
        bounds: [100, 140, 800, 390],
      },
      {
        ...base,
        n: 4,
        role: "AXHeading",
        name: heading!,
        bounds: [200, 175, 440, 44],
      },
      { ...press, n: 7, name: top!, bounds: [200, 240, 440, 44] },
      { ...press, n: 8, name: bottom!, bounds: [200, 290, 440, 44] },
    ],
  };
}

describe("Bounded menu navigation", () => {
  async function navigate(
    change: (next: AxElementsData) => AxElementsData = (next) => next,
    line = 'path #7 "Fonts" "Spacing"',
    legacy = false,
    userText = "Settings > Fonts > Spacing",
  ) {
    const adapter = new CodexCliModelAdapter({ model: "gpt-6.3-astra" });
    const sent: ComputerCommandsData[] = [];
    const planned: number[] = [];
    const scans: number[] = [];
    const { planner, add, ring } = fixture(adapter.planStream, {
      sendCommands(d) {
        sent.push(d);
        planner.handleCommandResult({
          cmd_id: d.cmd_id,
          ok: true,
          status: "succeeded",
          completed_monotonic_ms: d.frame_seq * 100 + 10,
        });
        const next = d.frame_seq + 1;
        add(meta(next));
        ring.setAxElements(next === 2 ? change(menu(next)) : menu(next));
        return true;
      },
      sendInspectRequest(d) {
        if (d.ax_frame_seq !== 2) return false;
        scans.push(d.ax_frame_seq);
        ring.setAxElements({ ...menu(2), table_id: "late" });
        return true;
      },
    });
    planner.setModelAdapter(adapter);
    if (legacy) add(meta(2, { can_verify_choice: undefined }));
    ring.setAxElements(menu(legacy ? 2 : 1));
    adapter.planStream = async function* (input) {
      planned.push(input.frameMeta!.seq);
      if (planned.length === 1)
        expect(input.pathFollow).toBe(legacy ? undefined : true);
      yield planned.length === 1 ? line : 'done "checked"';
    };
    const result = await planner.runTurn({
      ...params,
      userText,
      maxTurns: 4,
    });
    return { sent, planned, scans, result };
  }

  it("resolves each label in a new menu and leaves verification to the model", async () => {
    const { result, sent, planned } = await navigate();
    expect(result.ok).toBe(true);
    expect(planned).toEqual([1, 4]);
    expect(sent.map((d) => d.cmds.map((cmd) => cmd.element))).toEqual(
      [7, 8, 7].map((index, i) => [
        { index, table_id: "table-" + (i + 1), cue_index: 4 },
      ]),
    );
  });

  it("reads again when a row disappears before the heading updates", async () => {
    const { sent, scans } = await navigate((page) => ({
      ...page,
      elements: menu(1).elements.slice(0, -1),
    }));
    expect(scans).toEqual([2]);
    expect(sent.map((d) => d.frame_seq)).toEqual([1, 2, 3]);
    expect(sent[1]?.cmds[0]?.element?.table_id).toBe("late");
  });

  it("also refreshes when the new heading precedes the new rows", async () => {
    const { sent, scans } = await navigate((page) => ({
      ...page,
      elements: [...page.elements.slice(0, 3), ...menu(1).elements.slice(3)],
    }));
    expect(scans).toEqual([2]);
    expect(sent.map((d) => d.frame_seq)).toEqual([1, 2, 3]);
  });

  it.each(["", "This change is permanent"])(
    "stops on a separate message, including unnamed text",
    async (name) => {
      const { sent, planned } = await navigate((page) => ({
        ...page,
        elements: [
          ...page.elements,
          {
            n: 10,
            role: "AXStaticText",
            name,
            bounds: [220, 360, 300, 40],
            actions: [],
          },
        ],
      }));
      expect(sent).toHaveLength(1);
      expect(planned).toEqual([1, 2]);
    },
  );

  it.each([
    "Open Settings only",
    "Fonts > Spacing",
    "Settings > Spacing > Fonts",
    "Settings > Fonts > Spacings",
  ])(
    "rejects destinations added or reordered by the model: %s",
    async (request) => {
      const { sent } = await navigate(undefined, undefined, false, request);
      expect(sent).toHaveLength(0);
    },
  );

  it.each([
    ["wrong heading", 4, { name: "Help" }],
    ["duplicate", 7, { name: "Fonts" }],
    ["missing", 8, { name: "Font" }],
    ["disabled", 8, { enabled: false }],
    ["sensitive", 7, { name: "Delete" }],
    ["another window", 1, { name: "Other" }],
    ["new web area", 2, { name: "Other" }],
    ["another heading", 7, { role: "AXHeading", actions: [] }],
    ["form", 7, { role: "AXTextField", actions: [] }],
    ["dialog", 7, { role: "AXSheet", actions: [] }],
  ] as const)("stops before clicking on %s", async (_, n, changes) => {
    const { sent, planned } = await navigate((page) => ({
      ...page,
      elements: page.elements.map((e) =>
        e.n === n ? { ...e, ...changes } : e,
      ),
    }));
    expect(sent).toHaveLength(1);
    expect(planned).toEqual([1, 2]);
  });

  it.each([
    "path #7 Fonts",
    'path #7 "Fonts" "Fonts"',
    'path #7 "History"',
    'path #7 "Delete"',
    'path #7 "Fonts" "Spacing" "Tall"',
    'path #2 "Fonts"',
  ])("rejects invalid paths without partial input: %s", async (line) => {
    const { sent } = await navigate(undefined, line);
    expect(sent).toHaveLength(0);
  });

  it("requires a companion that validates the cue at mouse down", async () => {
    const { sent } = await navigate(undefined, 'path #8 "Spacing"', true);
    expect(sent).toHaveLength(0);
  });
});

describe("Model-authorized matching", () => {
  it.each(["late", "mixed"] as const)(
    "pairs %s browser controls with post-action pixels without a second capture",
    async (kind) => {
      const adapter = new CodexCliModelAdapter({ model: "gpt-6.3-astra" });
      const sends: number[] = [],
        refreshed: number[] = [];
      const { planner, add, ring } = fixture(adapter.planStream, {
        sendCommands(d) {
          sends.push(d.frame_seq);
          planner.handleCommandResult({
            cmd_id: d.cmd_id,
            ok: true,
            status: "succeeded",
            completed_monotonic_ms: d.frame_seq * 100 + 10,
          });
          add(meta(d.frame_seq + 1));
          const page = choices(d.frame_seq, "Leaf");
          ring.setAxElements({
            ...page,
            elements:
              kind === "mixed" && sends.length === 1
                ? page.elements.map((e) =>
                    e.role === "AXButton" ? { ...e, name: "Pine" } : e,
                  )
                : page.elements,
            frame_seq: d.frame_seq + 1,
            table_id: "post-" + d.frame_seq,
          });
          return true;
        },
        sendInspectRequest(d) {
          expect(d.ax_frame_seq).toBe(2);
          refreshed.push(d.ax_frame_seq!);
          ring.setAxElements({ ...choices(2, "Pine"), table_id: "late" });
          return true;
        },
      });
      planner.setModelAdapter(adapter);
      ring.setAxElements(choices(1));
      adapter.planStream = async function* (input) {
        yield input.turnNumber === 1 ? "follow #21 #2 2" : 'done "checked"';
      };
      const result = await planner.runTurn({ ...params, maxTurns: 3 });
      expect(result.ok).toBe(true);
      expect(sends).toEqual([1, 2]);
      expect(refreshed).toEqual([2]);
    },
  );

  it("voice continue retires follow after an acknowledged press while the next cue is being read", async () => {
    const adapter = new CodexCliModelAdapter({ model: "gpt-6.3-astra" });
    const planned: number[] = [];
    const sent: number[] = [];
    const { planner, add, ring } = fixture(adapter.planStream, {
      sendCommands(data) {
        sent.push(data.frame_seq);
        planner.handleCommandResult({
          cmd_id: data.cmd_id,
          ok: true,
          status: "succeeded",
          completed_monotonic_ms: 110,
        });
        add(meta(2));
        ring.setAxElements({ ...choices(1), frame_seq: 2, table_id: "post" });
        return true;
      },
      sendInspectRequest(request) {
        if (request.ax_frame_seq === 2) {
          planner.holdExecution();
          planner.releaseHold(true);
          ring.setAxElements({ ...choices(2, "Pine"), table_id: "late" });
        } else {
          add(meta(3, { request_id: request.request_id }));
          ring.setAxElements(choices(3, "Pine"));
        }
        return true;
      },
    });
    planner.setModelAdapter(adapter);
    ring.setAxElements(choices(1));
    adapter.planStream = async function* (input) {
      planned.push(input.frameMeta!.seq);
      yield input.turnNumber === 1 ? "follow #21 #2 2" : 'done "checked"';
    };
    const result = await planner.runTurn({ ...params, maxTurns: 3 });
    expect(result.ok, result.error).toBe(true);
    expect(sent).toEqual([1]);
    expect(planned).toEqual([1, 3]);
  });

  it("dispatches one fresh, checked click per changing cue, then returns to Astra for verification", async () => {
    const adapter = new CodexCliModelAdapter({ model: "gpt-6.3-astra" });
    const modelFrames: number[] = [];
    const sent: ComputerCommandsData[] = [];
    const { planner, add, ring } = fixture(adapter.planStream, {
      sendCommands(d) {
        sent.push(d);
        const next = sent.length + 1;
        planner.handleCommandResult({
          cmd_id: d.cmd_id,
          ok: true,
          status: "succeeded",
          completed_monotonic_ms: next * 100 - 5,
        });
        add(meta(next));
        ring.setAxElements(choices(next));
        return true;
      },
    });
    planner.setModelAdapter(adapter);
    ring.setAxElements(choices(1));
    adapter.planStream = async function* (input) {
      modelFrames.push(input.frameMeta!.seq);
      if (modelFrames.length === 1) {
        expect(input.followLimit).toBe(3);
        yield "fol";
        yield 'low #21 #2 3\nclick 20 20\ndone "early"';
      } else {
        expect(input.followLimit).toBeUndefined();
        expect(input.feedback?.at(-1)).toContain("3 of 3");
        yield 'done "observed"';
      }
    };
    const result = await planner.runTurn({ ...params, maxTurns: 4 });
    expect(result.ok).toBe(true);
    expect(modelFrames).toEqual([1, 4]);
    expect(sent.map((d) => d.cmds[0]?.element)).toEqual([
      { table_id: "table-1", index: 2, cue_index: 21 },
      { table_id: "table-2", index: 4, cue_index: 21 },
      { table_id: "table-3", index: 6, cue_index: 21 },
    ]);
    expect(result.telemetry?.steps?.map((s) => s.source)).toEqual([
      "model",
      "follow",
      "follow",
      "model",
    ]);
    expect(result.telemetry?.steps?.[1]?.modelMs).toBeUndefined();
  });

  it.each([
    "unseen",
    "duplicate",
    "different cue",
    "unchanged",
    "old scan",
    "stale",
    "timeout",
    "takeover",
    "sensitive",
    "over budget",
    "invalid binding",
    "incomplete",
    "no receipt clock",
    "unpaired frame",
    "overlay",
    "other window",
    "disconnected group",
  ] as const)("does not continue on %s", async (scenario) => {
    const adapter = new CodexCliModelAdapter({ model: "gpt-6.3-astra" });
    let calls = 0,
      actions = 0;
    const { planner, add, ring } = fixture(adapter.planStream, {
      sendCommands(d) {
        actions++;
        if (scenario === "takeover") {
          planner.cancelActiveTurn("user_takeover");
          return true;
        }
        if (scenario !== "timeout")
          planner.handleCommandResult({
            cmd_id: d.cmd_id,
            ok: true,
            status: "succeeded",
            completed_monotonic_ms:
              scenario === "no receipt clock" ? undefined : 160,
          });
        add(meta(2));
        let next = choices(2, scenario === "unchanged" ? "Leaf" : "Pine");
        if (scenario === "unseen")
          next = {
            ...next,
            elements: next.elements.map((e) =>
              e.name === "Leaf" ? { ...e, name: "New" } : e,
            ),
          };
        if (scenario === "duplicate")
          next = {
            ...next,
            elements: [...next.elements, { ...next.elements[1]!, n: 12 }],
          };
        if (scenario === "different cue")
          next = {
            ...next,
            elements: next.elements.map((e) =>
              e.n === 21 ? { ...e, name: "Skip Pine" } : e,
            ),
          };
        if (scenario === "sensitive")
          next = {
            ...next,
            elements: next.elements.map((e) =>
              e.name === "Leaf" ? { ...e, name: "Delete" } : e,
            ),
          };
        if (scenario === "unpaired frame") add(meta(3));
        if (scenario === "overlay")
          next = {
            ...next,
            elements: [
              ...next.elements,
              {
                n: 84,
                role: "AXLink",
                name: "Delete",
                enabled: true,
                bounds: [220, 240, 50, 40],
                actions: ["AXPress"],
              },
            ],
          };
        if (scenario === "other window")
          next = {
            ...next,
            elements: [
              ...next.elements,
              {
                n: 85,
                role: "AXWindow",
                name: "Other",
                bounds: [110, 110, 300, 300],
                actions: [],
              },
            ],
          };
        if (scenario === "disconnected group")
          next = {
            ...next,
            elements: next.elements.map((e) =>
              e.name === "Pine" ? { ...e, bounds: [500, 300, 100, 44] } : e,
            ),
          };
        if (scenario === "incomplete") next = { ...next, truncated: true };
        if (scenario !== "old scan") ring.setAxElements(next);
        return true;
      },
    });
    planner.setModelAdapter(adapter);
    ring.setAxElements(choices(1));
    adapter.planStream = async function* () {
      if (++calls > 1) {
        yield 'done "stopped"';
        return;
      }
      if (scenario === "stale") {
        yield "follow ";
        add(meta(2));
        ring.setAxElements(choices(2));
        yield "#21 #2 3";
      } else {
        yield scenario === "over budget"
          ? "follow #21 #2 4"
          : scenario === "invalid binding"
            ? "follow #21 #3 2"
            : "follow #21 #2 3";
      }
    };
    const result = await planner.runTurn({ ...params, maxTurns: 4 });
    expect(actions).toBe(
      ["stale", "invalid binding", "over budget"].includes(scenario) ? 0 : 1,
    );
    if (scenario === "timeout" || scenario === "takeover")
      expect(result.ok).toBe(false);
    else expect(calls).toBe(2);
  });
});

function drawing(seq: number, change = false): AxElementsData {
  return {
    ...table(seq),
    elements: [
      {
        n: 1,
        role: "AXWindow",
        name: "Window",
        bounds: [100, 100, 800, 450],
        actions: [],
      },
      {
        n: 2,
        role: "AXWebArea",
        name: "Panel",
        bounds: [120, 122, change ? 700 : 740, 380],
        actions: [],
      },
    ],
  };
}

describe("On-device text observations", () => {
  it.each([
    "unavailable",
    "short budget",
    "shrunk",
    "overlap",
    "late resize",
  ] as const)(
    "binds a revised answer only to an unchanged canvas and keeps a verification step (%s)",
    async (condition) => {
      const model = new CodexCliModelAdapter({ model: "gpt-6.2-sol" });
      const seen: number[] = [];
      const { planner, ring, add, commands } = fixture(model.planStream);
      planner.setModelAdapter(model);
      function panel(seq: number, shrink = false) {
        const base = drawing(seq, shrink);
        ring.setAxElements({
          ...base,
          elements: [
            ...base.elements,
            {
              n: 4,
              role: "AXWindow",
              name: "Controls",
              actions: [],
              bounds: [
                106,
                condition === "overlap" ? 130 : 100,
                65,
                15,
              ] as const,
            },
          ],
        });
      }
      add(meta(2, { can_read_labels: true }));
      panel(2);
      model.planStream = async function* (input) {
        const seq = input.frameMeta!.seq;
        seen.push(seq);
        if (seq === 2) {
          expect(input.visualFollow).toBe(
            condition === "overlap" ? undefined : true,
          );
          add(meta(3, { can_read_labels: true, replaced_surface_seq: 2 }));
          panel(3, condition === "shrunk");
          await new Promise<void>((r) => setImmediate(r));
          if (!input.generationSignal?.aborted) yield 'done "no update"';
          return;
        }
        if (seq === 3) {
          if (condition === "short budget" || condition === "shrunk") {
            expect(input.canvasReplacement).toBeUndefined();
            yield 'done "fresh"';
            return;
          }
          expect(input.canvasReplacement?.frame).toBe(input.frameMeta);
          add(meta(4, { can_read_labels: true }));
          panel(4, true);
          if (condition === "unavailable") throw new CodexUpdateUnavailable();
          yield "click 1486 230";
          return;
        }
        expect(seq).toBe(4);
        expect(input.canvasReplacement).toBeUndefined();
        yield 'done "rechecked"';
      };
      const result = await planner.runTurn({
        ...params,
        maxTurns: condition === "short budget" ? 3 : 5,
      });
      expect(commands).toEqual([]);
      expect(seen).toEqual(
        condition === "overlap"
          ? [2]
          : condition === "late resize" || condition === "unavailable"
            ? [2, 3, 4]
            : [2, 3],
      );
      expect(result.ok).toBe(true);
    },
  );

  it.each([
    "replacement",
    "partial",
    "started",
    "different owner",
    "inspection",
    "unrelated",
  ] as const)(
    "only abandons an untouched answer on verified canvas replacement (%s)",
    async (condition) => {
      const model = new CodexCliModelAdapter({ model: "gpt-6.2-sol" });
      const seen: number[] = [];
      const { planner, ring, add, commands } = fixture(model.planStream);
      planner.setModelAdapter(model);
      add(meta(2, { can_read_labels: true }));
      ring.setAxElements(drawing(2));
      model.planStream = async function* (input) {
        const seq = input.frameMeta!.seq;
        seen.push(seq);
        if (seq === 2) {
          expect(input.visualFollow).toBe(true);
          if (condition === "started") yield "done ";
          add(
            meta(3, {
              replaced_surface_seq: condition === "unrelated" ? 1 : 2,
              capture_pid: condition === "different owner" ? 11 : 10,
              request_id: condition === "inspection" ? "scan" : undefined,
            }),
            condition !== "partial",
          );
          await new Promise<void>((r) => setImmediate(r));
          if (input.generationSignal?.aborted) return;
          yield condition === "started" ? '"complete"' : 'done "unchanged"';
          return;
        }
        expect(input.axElements).toBeUndefined();
        add(meta(4, { replaced_surface_seq: 3 }));
        await new Promise<void>((r) => setImmediate(r));
        yield 'done "new"';
      };
      const result = await planner.runTurn({ ...params, maxTurns: 5 });
      expect(result.ok).toBe(true);
      expect(seen).toEqual(condition === "replacement" ? [2, 3] : [2]);
      expect(commands).toEqual([]);
    },
  );

  it.each([
    "matched",
    "combined",
    "tall word",
    "new image",
    "image moved",
    "second refusal",
    "unspecified stale",
    "ambiguous",
    "new label",
    "new surface",
    "old cue",
    "no labels",
    "one request",
    "unexpected heading",
    "wrong name",
    "wrong tile",
    "takeover",
    "changed layout",
    "changed text",
    "overlap",
    "other controls",
    "changed app",
    "sensitive",
    "out of bounds",
    "new neighbor",
    "missing receipt",
    "late image",
  ] as const)(
    "checks each visual choice against the current observation: %s",
    async (scenario) => {
      const adapter = new CodexCliModelAdapter({ model: "gpt-6.3-astra" });
      const frames: number[] = [],
        sent: ComputerCommandsData[] = [];
      let seq = 2,
        scans = 0;
      const previews: number[] = [];
      const { planner, ring, add } = fixture(adapter.planStream, {
        sendLabelUpdated(state, _title, _detail, _table, frame, area) {
          if (!area) return;
          expect(state).toBe("thinking");
          expect(area).toEqual([120, 122, 740, 380]);
          previews.push(frame!);
        },
        sendInspectRequest(d) {
          expect(d.read_labels).toBe(true);
          expect(d.rect).toEqual([120, 122, 740, 380]);
          const first =
            scans++ === 0 ||
            (scans === 2 &&
              ["new image", "second refusal", "unspecified stale"].includes(
                scenario,
              ));
          if (!first && scenario === "takeover") {
            planner.cancelActiveTurn("user_takeover");
            return true;
          }
          const cue = first || scenario === "old cue" ? "Leaf" : "Pine";
          const names = first
            ? ["Leaf", "Pine", "Rose"]
            : ["Rose", "Leaf", "Pine"];
          if (!first && scenario === "new label") names[1] = "Cloud";
          if (scenario === "sensitive") names[1] = "Delete";
          const labels: NonNullable<
            MediaFrameMetaData["visual_labels"]
          >[number][] = [
            {
              text:
                (!first && scenario === "changed text" ? "Skip " : "Pick ") +
                cue,
              bounds: [200, 161, 150, 36],
            },
            ...names.map((text, i) => ({
              text,
              bounds: [200 + 125 * i, 252, 60, 20] as const,
            })),
          ];
          if (!first && scenario === "tall word")
            labels[3] = { text: "Pine", bounds: [450, 246, 60, 32] };
          if (!first && scenario === "ambiguous")
            labels.push({ text: "Pine", bounds: [600, 252, 60, 20] });
          if (!first && scenario === "overlap")
            labels.push({ text: "X", bounds: [460, 255, 15, 12] });
          if (!first && scenario === "new neighbor")
            labels.push({ text: "Delete", bounds: [575, 252, 60, 20] });
          if (!first && scenario === "out of bounds")
            labels[1] = { text: "Rose", bounds: [201, 252, -60, 20] };
          if (!first && scenario === "changed layout")
            labels[3] = { text: "Pine", bounds: [478, 252, 60, 20] };
          const version = ++seq;
          add(
            meta(version, {
              can_read_labels: true,
              request_id: d.request_id,
              visual_labels: scenario === "no labels" ? undefined : labels,
              capture_pid: !first && scenario === "changed app" ? 11 : 10,
            }),
          );
          ring.setAxElements(
            drawing(version, !first && scenario === "new surface"),
          );
          if (!first && scenario === "late image")
            add(meta(++seq, { can_read_labels: true }));
          return true;
        },
        sendCommands(d) {
          sent.push(d);
          const refuse =
            (sent.length === 1 &&
              ["new image", "image moved", "unspecified stale"].includes(
                scenario,
              )) ||
            scenario === "second refusal";
          if (scenario !== "missing receipt")
            planner.handleCommandResult({
              cmd_id: d.cmd_id,
              ok: !refuse,
              status: refuse ? "skipped" : "succeeded",
              code: refuse ? "stale_context" : "ok",
              observed:
                refuse && scenario !== "unspecified stale"
                  ? { skipped_before_down: "image_superseded" }
                  : undefined,
              received_monotonic_ms: seq * 100 + 15,
              completed_monotonic_ms: seq * 100 + 20,
            });
          const inline = scenario === "combined" && sent.length === 1;
          add(
            meta(++seq, {
              can_read_labels: true,
              visual_labels: inline
                ? [
                    { text: "Pick Pine", bounds: [200, 161, 150, 36] },
                    { text: "Rose", bounds: [200, 252, 60, 20] },
                    { text: "Leaf", bounds: [325, 252, 60, 20] },
                    { text: "Pine", bounds: [450, 252, 60, 20] },
                  ]
                : undefined,
            }),
          );
          ring.setAxElements(drawing(seq));
          return true;
        },
      });
      add(meta(seq, { can_read_labels: true }));
      const initial = drawing(seq);
      ring.setAxElements(
        scenario === "other controls"
          ? {
              ...initial,
              elements: [
                ...initial.elements,
                {
                  n: 3,
                  role: "AXLink",
                  actions: ["AXPress"],
                  name: "Link",
                  bounds: [200, 252, 20, 20],
                },
              ],
            }
          : initial,
      );
      planner.setModelAdapter(adapter);
      adapter.planStream = async function* (input) {
        frames.push(input.frameMeta!.seq);
        expect(previews).toEqual(scenario === "other controls" ? [] : [2]);
        if (frames.length > 1) {
          expect(input.followLimit).toBeUndefined();
          expect(input.frameMeta!.seq).toBe(seq);
          yield 'done "checked"';
          return;
        }
        if (scenario === "other controls") {
          expect(input.visualFollow).toBeUndefined();
          yield 'done "no choice"';
          return;
        }
        expect(input.visualFollow).toBe(true);
        if (scenario === "one request") {
          yield 'done "observed"';
          return;
        }
        const heading =
          scenario === "unexpected heading"
            ? "Skip Leaf"
            : scenario === "wrong name"
              ? "Pick Pine"
              : "Pick Leaf";
        const name = scenario === "wrong name" ? "Pine" : "Leaf";
        const target = scenario === "wrong tile" ? 520 : 260;
        yield "follow " +
          target +
          ' 324 "' +
          heading +
          '" "' +
          name +
          '" 2\nclick 40 40\ndone "wrong"';
      };
      const result = await planner.runTurn({ ...params, maxTurns: 4 });
      if (scenario === "new image" || scenario === "second refusal") {
        expect(frames).toHaveLength(2);
        expect(sent.map((d) => d.cmds[0]?.target?.x)).toEqual(
          scenario === "new image" ? [230, 230, 480] : [230, 230],
        );
        expect(sent.map((d) => d.frame_seq)).toEqual(
          scenario === "new image" ? [3, 5, 7] : [3, 5],
        );
      } else if (
        scenario === "matched" ||
        scenario === "combined" ||
        scenario === "tall word"
      ) {
        const combined = scenario === "combined";
        expect(scans).toBe(combined ? 1 : 2);
        expect(result.ok).toBe(true);
        expect(frames).toEqual([2, combined ? 5 : 6]);
        expect(sent.map((d) => d.frame_seq)).toEqual([3, combined ? 4 : 5]);
        expect(sent.map((d) => d.cmds[0]?.read_labels_after)).toEqual([
          true,
          undefined,
        ]);
        expect(sent.map((d) => d.cmds[0]?.target?.x)).toEqual([230, 480]);
        expect(result.telemetry?.steps?.map((s) => s.source)).toEqual([
          "model",
          "follow",
          "model",
        ]);
        expect(result.telemetry?.steps?.[0]?.actionFrameSeq).toBe(3);
        expect(result.telemetry?.steps?.[0]?.captureToQueueMs).toBe(15);
        expect(result.telemetry?.steps?.[1]?.modelMs).toBeUndefined();
      } else {
        const skip = [
          "sensitive",
          "unexpected heading",
          "wrong name",
          "wrong tile",
          "one request",
          "other controls",
          "no labels",
        ].includes(scenario);
        expect(sent).toHaveLength(skip ? 0 : 1);
        if (["one request", "other controls"].includes(scenario))
          expect(scans).toBe(0);
        if (["takeover", "missing receipt"].includes(scenario))
          expect(result.ok).toBe(false);
      }
    },
  );
});

describe("physical takeover and receipts", () => {
  it.each([false, true])(
    "voice continue needs fresh pixels without held keys (takeover %s)",
    async (takeover) => {
      const seen: number[] = [];
      const sent: string[] = [];
      const requests: string[] = [];
      let verified = false;
      const { planner, add, ring } = fixture(
        async function* (input) {
          seen.push(input.frameMeta!.seq);
          if (seen.length === 1) {
            planner.holdExecution("speech_onset", 5);
            if (takeover) {
              planner.recordPhysicalInterrupt(130);
              planner.notifyUserInteraction("keyboard", 9);
              add(meta(2, { interruption_revision: 9, resume_ready: true }));
            }
            planner.releaseHold(true);
            yield "release shift\nclick 410 200\ndone old\n";
          } else if (seen.length === 2) {
            expect(input.axElements).toBeUndefined();
            expect(input.frameJpeg?.[0]).toBe(6);
            yield "move 350 290\n";
          } else yield 'done "rechecked"\n';
        },
        {
          sendInspectRequest({ request_id }) {
            requests.push(request_id);
            const ready = takeover
              ? { interruption_revision: 9, resume_ready: true }
              : {};
            add(meta(3, { ...ready, capture_monotonic_ms: 100 }));
            if (takeover) {
              add(meta(4, { interruption_revision: 8, resume_ready: true }));
              add(meta(5, { interruption_revision: 9, resume_ready: false }));
            }
            add(meta(6, { ...ready, request_id }), false);
            setImmediate(() => {
              verified = true;
              ring.pushJpeg(6, Date.now(), new Uint8Array([6]));
            });
            return true;
          },
          sendCommands(data) {
            sent.push(
              (verified ? "fresh" : "stale") +
                "-" +
                data.frame_seq +
                "-" +
                data.cmds[0]?.line,
            );
            planner.handleCommandResult({
              cmd_id: data.cmd_id,
              ok: true,
              status: "succeeded",
            });
            add(meta(7));
            return true;
          },
        },
      );
      const result = await planner.runTurn({ ...params, maxTurns: 3 });
      expect(result.ok, result.error).toBe(true);
      expect(requests).toEqual([expect.stringMatching(/^verify-/)]);
      expect(seen).toEqual([1, 6, 7]);
      expect(sent).toEqual(["fresh-6-move 350 290"]);
    },
  );

  it("voice continue drops obsolete mouse placement before a later hold", async () => {
    const { planner, add, commands } = fixture(
      async function* (input) {
        if (input.turnNumber === 1) {
          yield "move 50 50\n";
          await new Promise<void>((resolve) => setImmediate(resolve));
          planner.holdExecution();
          planner.releaseHold(true);
        } else yield "hold mouse left\n";
      },
      {
        sendInspectRequest({ request_id }) {
          add(meta(3, { request_id }));
          return true;
        },
        sendConfirmRequest(id, cmd, _summary, _seconds, binding) {
          planner.handleConfirmResponse({
            confirm_id: id,
            cmd_id: cmd,
            check_id: binding.check_id,
            approved: true,
            source: "tab",
          });
        },
      },
    );
    const result = await planner.runTurn({
      ...params,
      userText: "Hold the mouse there",
      maxTurns: 2,
    });
    expect(commands.flatMap((c) => c.cmds.map((cmd) => cmd.line))).toEqual([
      "move 50 50",
    ]);
    expect(result.records.at(-1)?.verdict.reason).toBe(
      "mouse_position_required",
    );
  });

  it("voice continue bounds retries when every last step is interrupted", async () => {
    let calls = 0;
    const { planner, add, commands } = fixture(
      async function* () {
        ++calls;
        planner.holdExecution();
        planner.releaseHold(true);
        yield "click 420 360\n";
      },
      {
        sendInspectRequest({ request_id }) {
          add(meta(calls + 1, { request_id }));
          return true;
        },
      },
    );
    const result = await planner.runTurn(params);
    expect(calls).toBe(4);
    expect(result.errorCode).toBe("unverified_result");
    expect(commands).toEqual([]);
  });

  it("voice continue fails closed when the screen refresh is unavailable", async () => {
    const { planner, commands } = fixture(
      async function* (input) {
        if (input.turnNumber === 1) {
          planner.holdExecution();
          planner.releaseHold(true);
        }
        yield "click 420 360\n";
      },
      { sendInspectRequest: () => false },
    );
    const result = await planner.runTurn({ ...params, maxTurns: 2 });
    expect(result.errorCode).toBe("no_inspect_frame");
    expect(commands).toEqual([]);
  });

  it("drops a late command from the old stream after a stale speech hold", async () => {
    const seen: number[] = [];
    const { planner, add, commands } = fixture(async function* (input) {
      seen.push(input.frameMeta!.seq);
      if (seen.length === 1) {
        planner.holdExecution();
        add(meta(2));
        planner.releaseHold();
        // A second brief hold cannot revive the first observation.
        planner.holdExecution();
        planner.releaseHold();
        yield 'click 410 200\ndone "old"\n';
      } else yield 'done "fresh"\n';
    });
    const result = await planner.runTurn({ ...params, maxTurns: 2 });
    expect(commands).toEqual([]);
    expect(seen).toEqual([1, 2]);
    expect(result.doneSummary).toBe("fresh");
  });

  it.each(["takeover", "speech"])(
    "never lets a stale done hide an unknown effect after %s",
    async (pause) => {
      const labels: string[] = [];
      let count = 0;
      const { planner, add } = fixture(
        async function* (input) {
          if (input.turnNumber === 2) {
            yield 'done "old success"\n';
            await new Promise<void>((resolve) => setImmediate(resolve));
            if (pause === "speech") {
              planner.holdExecution();
              add(meta(3));
              planner.releaseHold();
            } else {
              planner.notifyUserInteraction("keyboard", 9);
              add(meta(3, { interruption_revision: 9, resume_ready: true }));
            }
          } else
            yield input.turnNumber === 1
              ? "click 310 320\n"
              : "click 460 320\n";
        },
        {
          sendLabelUpdated(state, text) {
            if (state === "done") labels.push(text);
          },
          sendCommands(data) {
            count++;
            planner.handleCommandResult({
              cmd_id: data.cmd_id,
              ok: count === 1,
              status: count === 1 ? "succeeded" : "error",
              code: count === 1 ? "ok" : "effect_unknown",
            });
            if (count === 1) add(meta(2));
            return true;
          },
        },
      );
      const result = await planner.runTurn({
        ...params,
        userText: "Collect two tickets",
        maxTurns: 3,
      });
      expect(count).toBe(2);
      expect(result).toMatchObject({ ok: false, errorCode: "effect_unknown" });
      expect(
        result.records.some((r) => r.command.verb === "done" && r.executed),
      ).toBe(false);
      expect(labels).toEqual([]);
    },
  );

  it.each([
    ["steer none", "Invalid answer", "parse_error"],
    ["Invalid answer", "", "empty_response"],
    ["", "Invalid answer", "parse_error"],
  ] as const)(
    "limits mixed validation failures to one retry (%s → %s)",
    async (first, second, code) => {
      let calls = 0;
      const { planner, commands } = fixture(async function* () {
        yield [first, second, "press w"][calls++] ?? "done";
      });
      const result = await planner.runTurn({
        ...params,
        userText: "Play Poke Survivor. Move using WASD.",
        maxTurns: 6,
      });
      expect(result.errorCode).toBe(code);
      expect(calls).toBe(2);
      expect(commands).toHaveLength(0);
      expect(result.telemetry).toMatchObject({
        emptyActionCount: 1,
        validationRetryCount: 1,
      });
    },
  );

  it.each(["hi", "89+89"])(
    "preserves a screen-free reply to %s across a display refresh",
    async (text) => {
      const replies: string[] = [];
      const { planner, add, commands } = fixture(
        async function* (input) {
          expect(input.frameJpeg).toBeUndefined();
          expect(input.axElements).toBeUndefined();
          add(meta(2, { frame_gen: 2 }));
          planner.onDisplayOrAppStateChanged(2, "test");
          yield 'done "complete reply"\n';
        },
        {
          sendSay: (value) => {
            replies.push(value);
          },
        },
      );
      const r = await planner.runTurn({
        ...params,
        userText: text,
        mode: "guide",
        answerOnly: true,
        requiresVision: false,
      });
      expect(r.ok).toBe(true);
      expect(replies).toEqual(["complete reply"]);
      expect(commands).toHaveLength(0);
    },
  );

  it.each(["click 150 250", 'type "no"', "hold w", "circle 20 40 120 150"])(
    "refuses a non-reply %s on a refreshed text-only turn",
    async (line) => {
      const inks: unknown[] = [];
      const { planner, add, commands } = fixture(
        async function* () {
          add(meta(2, { frame_gen: 2 }));
          planner.onDisplayOrAppStateChanged(2, "test");
          yield line + '\ndone "bad"\n';
        },
        {
          sendInkDraw: (i) => {
            inks.push(i);
          },
        },
      );
      const r = await planner.runTurn({
        ...params,
        userText: "hi",
        mode: "guide",
        answerOnly: true,
        requiresVision: false,
      });
      expect(r.ok).toBe(false);
      expect(inks).toHaveLength(0);
      expect(commands).toHaveLength(0);
    },
  );

  it.each(["user_stop", "secure_input", "protected_app"])(
    "honors %s on a refreshed screen-free reply",
    async (reason) => {
      const replies: string[] = [];
      const { planner, add, commands } = fixture(
        async function* () {
          add(meta(2, { frame_gen: 2 }));
          planner.onDisplayOrAppStateChanged(2, "test");
          planner.cancelActiveTurn(reason);
          yield 'done "late"';
        },
        {
          sendSay: (value) => {
            replies.push(value);
          },
        },
      );
      const r = await planner.runTurn({
        ...params,
        userText: "hi",
        mode: "guide",
        answerOnly: true,
        requiresVision: false,
      });
      expect(r.cancelledReason).toBe(reason);
      expect(replies).toHaveLength(0);
      expect(commands).toHaveLength(0);
    },
  );

  it("still cancels a screen-based answer on a display refresh", async () => {
    const { planner, add, commands } = fixture(async function* () {
      add(meta(2, { frame_gen: 2 }));
      planner.onDisplayOrAppStateChanged(2, "test");
      yield 'done "stale"';
    });
    const r = await planner.runTurn({
      ...params,
      userText: "What does this say?",
      mode: "guide",
      readScreen: true,
    });
    expect(r.cancelledReason).toBe("stale_display_frame");
    expect(commands).toHaveLength(0);
  });

  it("reports provider throttling on a timed out text turn without replaying it", async () => {
    const labels: string[] = [];
    const { planner, commands } = fixture(
      async function* (input) {
        input.onRateLimited?.();
        planner.cancelActiveTurn("turn_timeout");
        yield 'done "late"';
      },
      {
        sendLabelUpdated(state, label) {
          if (state === "error") labels.push(label);
        },
      },
    );
    const result = await planner.runTurn({
      ...params,
      mode: "guide",
      userText: "hi",
      requiresVision: false,
      answerOnly: true,
    });
    expect(result.cancelledReason).toBe("turn_timeout");
    expect(result.telemetry?.rateLimited).toBe(true);
    expect(labels).toEqual(["Model rate limit reached"]);
    expect(commands).toEqual([]);
  });

  it("refreshes the picture on transport retry without reporting a rate limit", async () => {
    const seen: number[] = [];
    const { planner, commands, add } = fixture(
      async function* (input) {
        seen.push(input.frameMeta?.seq ?? 0);
        if (input.turnNumber === 1) {
          input.onProviderRetry?.();
          add(meta(2));
          yield "click 420 360\n";
        } else yield 'done "Rechecked"\n';
      },
      {
        sendInspectRequest({ request_id }) {
          add(meta(3, { request_id }));
          return true;
        },
      },
    );
    const result = await planner.runTurn({ ...params, maxTurns: 2 });
    expect(seen).toEqual([1, 3]);
    expect(commands).toHaveLength(0);
    expect(result.telemetry?.rateLimited).toBeUndefined();
    expect(result.doneSummary).toBe("Rechecked");
  });

  it("keeps release cleanup when an interrupted stream resumes", async () => {
    const sent: string[] = [];
    const { planner, add } = fixture(
      async function* (input) {
        if (input.turnNumber === 1) {
          yield "hold shift\n";
          await new Promise<void>((resolve) => setImmediate(resolve));
          planner.holdExecution();
          expect(sent).toEqual(["hold shift", "release all"]);
          add(meta(2));
          planner.releaseHold();
          yield "click 410 200\nrelease shift\n";
        } else yield "done\n";
      },
      {
        sendConfirmRequest(id, cmdId, _, _seconds, binding) {
          planner.handleConfirmResponse({
            confirm_id: id,
            approved: true,
            source: "tab",
            cmd_id: cmdId,
            check_id: binding?.check_id,
          });
        },
        sendInspectRequest({ request_id }) {
          add(meta(3, { request_id }));
          return true;
        },
        sendCommands(d) {
          sent.push(d.cmds[0]!.line);
          planner.handleCommandResult({
            cmd_id: d.cmd_id,
            ok: true,
            status: "succeeded",
          });
          return true;
        },
      },
    );
    const result = await planner.runTurn({ ...params, maxTurns: 2 });
    expect(result.ok, result.error).toBe(true);
    expect(sent).toEqual(["hold shift", "release all"]);
  });

  it("resumes only with a complete post-quiet image from this interruption", async () => {
    const seen: number[] = [];
    const { planner, add, ring } = fixture(async function* (input) {
      seen.push(input.frameMeta?.seq ?? -1);
      if (seen.length === 1) {
        yield "wait 1\n";
        planner.recordPhysicalInterrupt(150);
        planner.notifyUserInteraction("keyboard", 9);
        add(meta(2, { interruption_revision: 8, resume_ready: true }));
        add(meta(3, { interruption_revision: 9, resume_ready: false }));
        add(meta(4, { interruption_revision: 9, resume_ready: true }), false);
        setTimeout(() => ring.pushJpeg(4, Date.now(), new Uint8Array([4])), 30);
      } else yield 'done "resumed"\n';
    });
    const result = await planner.runTurn({ ...params, maxTurns: 2 });
    expect(result.ok).toBe(true);
    expect(seen).toEqual([1, 4]);
  });
  it("never replays a cursor-relative instant action after the user takes over", async () => {
    let sent = 0;
    const { planner, add } = fixture(
      async function* () {
        yield "done";
      },
      {
        sendCommands(data) {
          if (data.cmds[0]?.verb === "click") {
            sent++;
            if (sent === 1) {
              planner.notifyUserInteraction("click", 3);
              add(meta(2, { interruption_revision: 3, resume_ready: true }));
            }
            planner.handleCommandResult({
              cmd_id: data.cmd_id,
              ok: true,
              status: "succeeded",
              code: "ok",
            });
          }
          return true;
        },
      },
    );
    const result = await planner.runTurn({
      ...params,
      resolveInstantLines: () => ["click 12 50"],
    });
    expect(result.cancelledReason).toBe("user_takeover");
    expect(sent).toBe(1);
  });
  it("does not replan a click whose receipt was lost during takeover", async () => {
    let calls = 0;
    const { planner, add } = fixture(
      async function* () {
        calls += 1;
        yield "click 17 25\n";
      },
      {
        sendCommands(data) {
          if (data.cmds[0]?.verb === "click") {
            planner.notifyUserInteraction("click", 2);
            add(meta(2, { interruption_revision: 2, resume_ready: true }));
            planner.handleCommandResult({
              cmd_id: data.cmd_id,
              ok: false,
              status: "error",
              code: "effect_unknown",
            });
          }
          return true;
        },
      },
    );
    const result = await planner.runTurn({ ...params, maxTurns: 2 });
    expect(result.ok).toBe(false);
    expect(calls).toBe(1);
    expect(result.error).toContain("effect_unknown");
  });
});

describe("Display navigation and post-action observations", () => {
  function mosaic() {
    return meta(2, {
      displays: [
        {
          display_id: 2,
          scale: 2,
          is_active: true,
          rect: [100, 100, 800, 450],
        },
        { display_id: 3, scale: 1, rect: [-800, -150, 800, 450] },
      ],
      tiles: [
        { display_id: 2, pixel_rect: [0, 0, 1600, 810] },
        { display_id: 3, pixel_rect: [720, 820, 160, 70] },
      ],
    });
  }

  it("uses only the large view to map input and annotation coordinates", () => {
    const display = new MultiDisplayComposition();
    display.updateFromMeta(mosaic());
    expect(display.toGlobalPoint(1000, 0, "norm1000").x).toBe(899);
    for (const space of ["pixels", "norm1000"] as const) {
      const xy = display.fromGlobalPoint(500, 325, space);
      expect(xy).toEqual(space === "pixels" ? [800, 405] : [500, 450]);
      expect(display.toGlobalPoint(...xy, space)).toEqual({
        x: 500,
        y: 325,
        displayId: 2,
      });
      expect(display.toGlobalRect(0, 0, ...xy, space)).toMatchObject({
        x: 100,
        y: 100,
        width: 400,
        height: 225,
      });
    }
  });

  it.each(["move", "click"])(
    "treats %s on a thumbnail as navigation without moving the physical pointer",
    async (verb) => {
      const seen: number[] = [];
      const { planner, add, commands } = fixture(
        async function* (input) {
          seen.push(input.frameMeta!.display_id);
          if (input.turnNumber === 1) {
            yield verb + " 800 855\nclick 40 40\n";
          } else {
            expect(input.frameJpeg?.[0]).toBe(3);
            expect(input.axElements).toBeUndefined();
            yield 'done "Observed the other display"';
          }
        },
        {
          sendInspectRequest(req) {
            expect(req).toMatchObject({
              tier: "standard",
              peek_display_id: 3,
              source_frame_gen: 1,
            });
            add(
              meta(3, {
                frame_gen: 2,
                request_id: req.request_id,
                display_id: 3,
                active_display_rect: [-800, -150, 800, 450],
              }),
            );
            planner.onDisplayOrAppStateChanged(2, "test", req.request_id);
            return true;
          },
        },
      );
      add(mosaic());
      const result = await planner.runTurn({ ...params, maxTurns: 2 });
      expect(result.ok, result.error).toBe(true);
      expect(seen).toEqual([2, 3]);
      expect(commands).toHaveLength(0);
    },
  );

  it.each(["unrelated display", "wrong request", "rejected"])(
    "prevents a stale action when a display request returns %s",
    async (scenario) => {
      const { planner, add, commands } = fixture(
        async function* () {
          yield "click 800 855\nclick 50 50\n";
        },
        {
          sendInspectRequest(req) {
            if (scenario === "rejected") return false;
            const id = scenario === "wrong request" ? "stale" : req.request_id;
            add(
              meta(3, {
                frame_gen: 2,
                request_id: id,
                display_id: scenario === "unrelated display" ? 4 : 3,
              }),
            );
            planner.onDisplayOrAppStateChanged(2, "test", id);
            return true;
          },
        },
      );
      add(mosaic());
      const result = await planner.runTurn({ ...params, maxTurns: 2 });
      expect(result.ok).toBe(false);
      expect(commands).toHaveLength(0);
    },
  );

  it.each(["click 700 820", "drag 200 40 800 850"])(
    "never maps an invalid strip target to the desktop for %s",
    async (line) => {
      const inspect = vi.fn(() => true);
      const { planner, add, commands } = fixture(
        async function* () {
          yield line + "\n";
        },
        { sendInspectRequest: inspect },
      );
      add(mosaic());
      const result = await planner.runTurn({ ...params, maxTurns: 2 });
      expect(result.ok).toBe(false);
      expect(inspect).not.toHaveBeenCalled();
      expect(commands).toHaveLength(0);
    },
  );

  it.each([
    "click 1544 56",
    "click 1488 100",
    "drag 100 200 1544 168",
    "inspect 1480 60 10 30",
    "box 1450 40 50 50",
    "circle 1480 200 12",
    "circle 1400 200 1510 240",
    "ink pen3 120 200 1544 168 50 160",
  ])(
    "blocks input, inspection, or ink across the right strip for %s",
    async (line) => {
      const inspect = vi.fn(() => true),
        draw = vi.fn();
      const { planner, add, commands } = fixture(
        async function* () {
          yield line + "\nclick 100 100\n";
        },
        { sendInspectRequest: inspect, sendInkDraw: draw },
      );
      add({
        ...mosaic(),
        tiles: [
          { display_id: 2, pixel_rect: [0, 0, 1488, 900] },
          { display_id: 3, pixel_rect: [1494, 140, 100, 56] },
        ],
      });
      const result = await planner.runTurn({ ...params, maxTurns: 2 });
      expect(result.ok).toBe(false);
      expect(inspect).not.toHaveBeenCalled();
      expect(draw).not.toHaveBeenCalled();
      expect(commands).toHaveLength(0);
    },
  );

  it.each([
    "missing",
    "refresh",
    "late old frame",
    "missing timestamp",
    "optional vision",
  ])(
    "requires new pixels after local vision input with %s",
    async (scenario) => {
      const seen: number[] = [];
      const { planner, commands, add } = fixture(
        () => {
          throw new Error("Expected local adapter");
        },
        {
          sendInspectRequest(req) {
            if (scenario !== "refresh") return false;
            add(
              meta(3, {
                request_id: req.request_id,
                tile_budget_tier: "inspect",
              }),
            );
            return true;
          },
        },
      );
      planner.setModelAdapter({
        provider: "openai-compatible",
        id: "local",
        model: "local",
        supportsVision: true,
        async *planStream(input) {
          seen.push(input.frameMeta!.seq);
          if (input.turnNumber === 1) {
            yield "click 350 300\n";
            await new Promise<void>((resolve) => setImmediate(resolve));
            if (scenario === "late old frame") add(meta(2));
            if (scenario === "missing timestamp")
              add(meta(2, { capture_monotonic_ms: undefined }));
          } else {
            yield 'done "Confirmed"';
          }
        },
      });
      const result = await planner.runTurn({
        ...params,
        requiresVision: scenario === "optional vision" ? false : undefined,
        maxTurns: 2,
      });
      expect(commands).toHaveLength(1);
      expect(seen).toEqual(scenario === "refresh" ? [1, 3] : [1]);
      if (scenario === "refresh") expect(result.ok, result.error).toBe(true);
      else expect(result.errorCode).toBe("no_post_action_frame");
    },
  );
});

describe("Guide annotations", () => {
  it("fits an AX text line without swallowing neighboring rows", async () => {
    const draw = vi.fn<PlannerDispatchSink["sendInkDraw"]>();
    const { planner, commands, ring } = fixture(
      async function* () {
        yield "circle #4\ndone\n";
      },
      { sendInkDraw: draw },
    );
    ring.setAxElements({
      ...table(1),
      elements: [
        {
          n: 4,
          name: "16 July",
          role: "AXStaticText",
          bounds: [325, 451, 113, 46],
          actions: [],
        },
      ],
    });
    const result = await planner.runTurn({ ...params, mode: "guide" });
    expect(result.ok, result.error).toBe(true);
    expect(draw.mock.calls[0]![0].rect).toEqual([313, 443, 137, 50]);
    expect(commands).toHaveLength(0);
  });

  it("projects both corners of a text box before enclosing it", async () => {
    const draw = vi.fn<PlannerDispatchSink["sendInkDraw"]>();
    const { planner, commands } = fixture(
      async function* () {
        yield "circle 100 100 385 240\ndone\n";
      },
      { sendInkDraw: draw },
    );
    const result = await planner.runTurn({
      ...params,
      mode: "guide",
      coordinateSpace: "norm1000",
    });
    expect(result.ok, result.error).toBe(true);
    expect(draw.mock.calls[0]![0].rect).toEqual([180, 145, 228, 63]);
    expect(commands).toHaveLength(0);
  });
  it.each(["circle 250 400 50", "arc 250 400 50 30 300"])(
    "preserves one physical radius and the projected center for %s on a 16:9 screen",
    async (shape) => {
      const draw = vi.fn<PlannerDispatchSink["sendInkDraw"]>();
      const { planner, commands } = fixture(
        async function* () {
          yield shape + "\ndone\n";
        },
        { sendInkDraw: draw },
      );
      const result = await planner.runTurn({
        ...params,
        mode: "guide",
        coordinateSpace: "norm1000",
      });
      expect(result.ok, result.error).toBe(true);
      expect(draw.mock.calls[0]![0].rect).toEqual([260, 240, 80, 80]);
      expect(commands).toHaveLength(0);
    },
  );
  it.each([
    ["line 20 30 100 200", "line", undefined],
    ["polyline 20 30 100 200 120 40", "polyline", undefined],
    ["rect 20 30 100 200", "rect", undefined],
    ["fill 20 30 100 200", "fill", undefined],
    ["arc 200 200 100 30 300", "arc", undefined],
    ['platter 20 30 "Drag this"', "platter", undefined],
    ["ink pen 20 30 100 200", "ink", "pen"],
    ["ink pen7 20 30 100 200", "ink", "pen7"],
    ["ink marker 20 30 100 200", "ink", "marker"],
    ["ink eraser 20 30", "ink", "eraser"],
    ['ink text1 20 30 "Notice"', "ink", "text1"],
  ] as const)(
    "converts %s once and never sends system input",
    async (line, shape, tool) => {
      const draw = vi.fn<PlannerDispatchSink["sendInkDraw"]>();
      const { planner, commands } = fixture(
        async function* () {
          yield line.slice(0, 4);
          yield line.slice(4) + "\ndone\n";
        },
        { sendInkDraw: draw },
      );
      const result = await planner.runTurn({ ...params, mode: "guide" });
      expect(result.ok, result.error).toBe(true);
      expect(commands).toHaveLength(0);
      expect(draw).toHaveBeenCalledTimes(1);
      const ink = draw.mock.calls[0]![0];
      expect(ink.shape).toBe(shape);
      expect(ink.tool).toBe(tool);
      expect(ink.clip).toEqual([100, 100, 800, 450]);
      if (shape === "line") expect(ink.end).toEqual([150, 200]);
      if (shape === "arc") expect(ink.angles).toEqual([30, 300]);
      if (shape === "polyline" || shape === "ink")
        expect(ink.points?.[0]).toEqual([110, 115]);
      if (shape === "rect" || shape === "fill")
        expect(ink.rect).toEqual([110, 115, 50, 100]);
    },
  );

  it.each([
    "ink pen8 20 30",
    "ink pen 20 30 50",
    "ink eraser 20 920",
    "arc 200 200 100 1 361",
    "polyline 200 200",
    "polyline " + "20 20 ".repeat(257),
  ])("rejects malformed or out-of-bounds drawing commands", async (line) => {
    const draw = vi.fn();
    const { planner, commands } = fixture(
      async function* () {
        yield line + "\n";
      },
      { sendInkDraw: draw },
    );
    await planner.runTurn({ ...params, mode: "guide" });
    expect(draw).not.toHaveBeenCalled();
    expect(commands).toHaveLength(0);
  });
});

it("hides other-display controls without changing their stable AX identifiers", async () => {
  const { planner, add, ring, commands } = fixture(async function* (input) {
    expect(input.axElements?.elements.map((el) => el.n)).toEqual([9]);
    expect(input.axRendered?.body).not.toContain("Foreign");
    yield "press #1\n";
  });
  add(
    meta(2, {
      displays: [
        { display_id: 2, scale: 2 },
        { display_id: 3, scale: 1 },
      ],
    }),
  );
  const observed = table(2);
  ring.setAxElements({
    ...observed,
    elements: [
      {
        ...observed.elements[0]!,
        name: "Foreign",
        bounds: [-400, 200, 100, 50],
      },
      {
        ...observed.elements[0]!,
        n: 9,
        name: "Local",
        bounds: [140, 200, 100, 50],
      },
    ],
  });
  const result = await planner.runTurn(params);
  expect(result.records[0]?.commandResult?.code).toBe("stale_context");
  expect(commands).toHaveLength(0);
});
