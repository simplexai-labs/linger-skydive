import { onTestFinished, describe, expect, it, vi } from "vitest";
import {
  FakeModelAdapter,
  SkydiveEngine,
  type AxElementsData,
  type ComputerCommandsData,
  type ComputerInspectRequestData,
  type MediaFrameMetaData,
} from "../packages/core/src/index.js";

const target = { targetPid: 42, submittedMonotonicMs: 150 };
const app = "com.example.board";
const area = [120, 60, 800, 480] as const;
const label = {
  text: "详情",
  bounds: [300, 150, 100, 40],
  ax_actionable: true,
  ax_target: {
    pid: 42,
    role: "AXButton",
    actions: ["AXPress"],
    name: "详情",
    bounds: [290, 140, 120, 60],
    enabled: true,
    is_default: false,
    is_cancel: false,
    in_dialog: false,
    shortcut: "",
  },
} as const;
const table = (seq: number): AxElementsData => ({
  frame_seq: seq,
  table_id: "ax-" + seq,
  target_pid: 42,
  target_bundle_id: app,
  truncated: false,
  elements: [
    { n: 1, role: "AXWindow", name: "Board", bounds: area, actions: [] },
  ],
});
const button = { n: 2, ...label.ax_target };
const click = "点击“详情”";

function setup(granted = true) {
  const model = vi.fn(() => ['done "model"']);
  const engine = new SkydiveEngine({
    settings: { mode: "drive", provider: "fake", coordinateSpace: "pixels" },
    modelAdapter: new FakeModelAdapter({ scriptedLines: model }),
    awaitCommandResults: true,
  });
  onTestFinished(() => engine.stop());
  const reads: ComputerInspectRequestData[] = [];
  const sent: ComputerCommandsData[] = [];
  const send = vi
    .spyOn(engine.server, "sendJson")
    .mockImplementation((type, data) => {
      if (
        type === "computer.inspect.request" &&
        "read_labels" in data &&
        data.read_labels
      ) {
        const request = data as ComputerInspectRequestData;
        reads.push(request);
        return fixture.inspect(request);
      }
      if (type === "computer.commands") {
        const command = data as ComputerCommandsData;
        sent.push(command);
        queueMicrotask(() =>
          engine.server.emit("message", {
            type: "computer.command.results",
            data: fixture.rejectInput
              ? {
                  cmd_id: command.cmd_id,
                  ok: false,
                  status: "skipped",
                  code: "guardian_denied",
                }
              : { cmd_id: command.cmd_id, ok: true, status: "executed" },
          }),
        );
      }
      return true;
    });
  if (granted)
    engine.server.emit("message", {
      type: "permissions.status",
      data: {
        screen_recording: "granted",
        accessibility: "granted",
        microphone: "denied",
        relaunch_required: false,
      },
    });
  function observe(
    seq: number,
    extra: Partial<MediaFrameMetaData> = {},
    ax: AxElementsData | null = table(seq),
  ) {
    const meta: MediaFrameMetaData = {
      seq,
      display_id: 2,
      frame_gen: 3,
      active_display_rect: [0, 0, 1200, 800],
      width: 1200,
      height: 800,
      scale: 1,
      displays: [],
      cursor: { x: 420, y: 220 },
      capture_pid: 42,
      capture_bundle_id: app,
      frontmost_bundle_id: app,
      can_read_labels: true,
      capture_monotonic_ms: seq * 100,
      tile_budget_tier: "standard",
      ...extra,
    };
    engine.composition.updateFromMeta(meta);
    engine.frameRing.pushMeta(meta);
    if (ax) engine.frameRing.setAxElements(ax);
    engine.frameRing.pushJpeg(seq, Date.now(), Uint8Array.of(seq));
  }
  const fixture = {
    engine,
    model,
    sent,
    reads,
    observe,
    send,
    rejectInput: false,
    inspect({ request_id }: ComputerInspectRequestData) {
      observe(3, { request_id, visual_labels: [label] });
      return true;
    },
  };
  return fixture;
}

describe("First-turn on-demand Tier 0 OCR", () => {
  it("uses a fresh native hit without a cached AX table", async () => {
    const f = setup();
    f.observe(1, {}, null);
    f.inspect = ({ request_id }) => {
      f.observe(3, { request_id, visual_labels: [label] }, null);
      return true;
    };
    const run = f.engine.runTurn(click, target);
    f.observe(2, {}, null);
    expect(await run).toMatchObject({ ok: true });
    expect(f.reads).toMatchObject([{ rect: [0, 0, 1200, 800] }]);
    expect(f.sent).toMatchObject([
      { frame_seq: 3, cmds: [{ target: { x: 350, y: 170 } }] },
    ]);
    expect(f.model).not.toHaveBeenCalled();
  });

  it.each([
    "no grant",
    "guide",
    "disabled",
    "sensitive",
    "descriptive",
    "multi-step",
    "protected",
  ])("skips the on-demand read for %s", async (kind) => {
    const f = setup(kind !== "no grant");
    f.observe(1);
    const text =
      kind === "sensitive"
        ? 'click "Pay"'
        : kind === "descriptive"
          ? "圈出一张照片"
          : kind === "multi-step"
            ? 'click "详情" and press enter'
            : click;
    const run = f.engine.runTurn(text, {
      ...target,
      ...(kind === "guide" ? { mode: "guide" as const } : {}),
    });
    f.observe(
      2,
      kind === "disabled"
        ? { can_read_labels: false }
        : kind === "protected"
          ? { frontmost_bundle_id: "com.apple.systempreferences" }
          : {},
    );
    await run;
    expect(f.reads).toEqual([]);
    expect(f.sent).toEqual([]);
  });

  it.each([
    "window replaced",
    "stale table",
    "superseded",
    "revoked",
    "request failed",
  ])("never dispatches a late label after %s", async (kind) => {
    const f = setup();
    f.observe(1);
    f.inspect = ({ request_id }) => {
      if (kind === "request failed") return false;
      if (kind === "revoked")
        f.engine.server.emit("message", {
          type: "permissions.status",
          data: {
            screen_recording: "denied",
            accessibility: "granted",
            microphone: "denied",
            relaunch_required: false,
          },
        });
      f.observe(
        3,
        { request_id, visual_labels: [label] },
        kind === "window replaced"
          ? {
              ...table(3),
              elements: table(3).elements.map((el) => ({
                ...el,
                name: "Other",
              })),
            }
          : kind === "stale table"
            ? table(2)
            : table(3),
      );
      if (kind === "superseded") f.observe(4);
      return true;
    };
    const run = f.engine.runTurn(click, target);
    f.observe(2);
    expect((await run).ok).toBe(false);
    expect(f.reads).toHaveLength(1);
    expect(f.sent).toEqual([]);
    expect(f.model).not.toHaveBeenCalled();
  });

  it("times out after one request and ignores an unrelated reply", async () => {
    vi.useFakeTimers();
    try {
      const f = setup();
      f.observe(1);
      f.inspect = () => {
        f.observe(3, { request_id: "other", visual_labels: [label] });
        return true;
      };
      const run = f.engine.runTurn(click, target);
      f.observe(2);
      await vi.advanceTimersByTimeAsync(600);
      expect(await run).toMatchObject({
        ok: false,
        errorCode: "instant_target_unavailable",
      });
      expect(f.reads).toHaveLength(1);
      expect(f.sent).toEqual([]);
      expect(f.engine.frameRing.pendingWaiterCount).toBe(0);
      expect(f.model).not.toHaveBeenCalled();
    } finally {
      vi.useRealTimers();
    }
  });

  it("does not claim success when native input is rejected", async () => {
    const f = setup();
    f.rejectInput = true;
    f.observe(1);
    const run = f.engine.runTurn(click, target);
    f.observe(2);
    const result = await run;
    expect(result.ok).toBe(false);
    expect(f.reads).toHaveLength(1);
    expect(f.sent).toHaveLength(1);
    expect(f.model).not.toHaveBeenCalled();
  });

  it.each(["cold", "no AX index", "previous OCR"])(
    "reads once from the submitted window (%s)",
    async (kind) => {
      const { engine, observe, reads, sent, model } = setup();
      if (kind !== "cold")
        observe(
          1,
          kind === "previous OCR"
            ? {
                visual_labels: [
                  {
                    ...label,
                    bounds: [200, 150, 100, 40],
                    ax_target: {
                      ...label.ax_target,
                      bounds: [190, 140, 120, 60],
                    },
                  },
                ],
              }
            : {},
        );
      const run = engine.runTurn(click, target);
      expect(reads).toHaveLength(0);
      observe(2);
      const result = await run;
      expect(reads).toEqual([
        {
          request_id: expect.any(String),
          tier: "standard",
          rect: area,
          read_labels: true,
        },
      ]);
      expect(model).not.toHaveBeenCalled();
      expect(sent).toMatchObject([
        { frame_seq: 3, cmds: [{ target: { x: 350, y: 170 } }] },
      ]);
      expect(result).toMatchObject({
        ok: true,
        telemetry: {
          instantFastPath: true,
          steps: [
            { source: "instant", frameSeq: 3, labelReadMs: expect.any(Number) },
          ],
        },
      });
    },
  );

  it("does not widen a drive-mode annotation into an input", async () => {
    const f = setup();
    f.observe(1);
    f.inspect = ({ request_id }) => {
      f.observe(3, {
        request_id,
        visual_labels: [
          { text: label.text, bounds: label.bounds, ax_actionable: false },
        ],
      });
      return true;
    };
    const run = f.engine.runTurn('highlight "详情"', target);
    f.observe(2);
    expect(await run).toMatchObject({
      ok: true,
      telemetry: { instantFastPath: true },
    });
    expect(f.reads).toHaveLength(1);
    expect(f.sent).toEqual([]);
    expect(f.model).not.toHaveBeenCalled();
    expect(f.send.mock.calls.filter(([type]) => type === "ink.draw")).toEqual([
      [
        "ink.draw",
        expect.objectContaining({ shape: "highlight", rect: label.bounds }),
      ],
    ]);
  });

  const editor = { ...target, fromEditor: true, targetBundleId: app };

  it("resolves the editor request on the first submitted generation", async () => {
    const f = setup();
    f.observe(1, { frame_gen: 2 }, table(0));
    const run = f.engine.runTurn(click, editor);
    f.observe(2, {}, { ...table(2), elements: [button] });
    expect((await run).ok).toBe(true);
    expect(f.sent).toMatchObject([
      { frame_seq: 2, frame_gen: 3, cmds: [{ line: "press #2" }] },
    ]);
    expect(f.reads).toEqual([]);
    expect(f.model).not.toHaveBeenCalled();
  });

  it.each([
    ["display", { display_id: 4 }],
    ["epoch", { exclusion_epoch: 5 }],
    ["interruption", { interruption_revision: 9 }],
    ["older generation", { frame_gen: 1 }],
    ["area", { active_display_rect: [0, 0, 1050, 800] as const }],
  ] as const)(
    "does not reuse the draft after a change to %s",
    async (_, change) => {
      const f = setup();
      f.observe(1, { frame_gen: 2 }, table(0));
      const run = f.engine.runTurn(click, editor);
      f.observe(2, change, { ...table(2), elements: [button] });
      expect((await run).ok).toBe(false);
      expect(f.sent).toEqual([]);
      expect(f.reads).toEqual([]);
      expect(f.model).not.toHaveBeenCalled();
    },
  );

  it.each(["name", "identifier", "bounds", "missing", "second"])(
    "blocks a same-process window change across editor generations (%s)",
    async (kind) => {
      const f = setup();
      const win = { ...table(1).elements[0]!, ax_identifier: "document-one" };
      f.observe(1, { frame_gen: 2 }, { ...table(1), elements: [win, button] });
      const run = f.engine.runTurn(click, editor);
      const other =
        kind === "name"
          ? { ...win, name: "Other" }
          : kind === "identifier"
            ? { ...win, ax_identifier: "other" }
            : kind === "bounds"
              ? { ...win, bounds: [250, 70, 620, 470] as const }
              : win;
      const wins =
        kind === "missing"
          ? []
          : kind === "second"
            ? [win, { ...win, n: 5 }]
            : [other];
      f.observe(2, {}, { ...table(2), elements: [...wins, button] });
      expect((await run).ok).toBe(false);
      expect(f.sent).toEqual([]);
      expect(f.reads).toEqual([]);
      expect(f.model).not.toHaveBeenCalled();
    },
  );

  it.each(["secure", "truncated", "dialog"])(
    "rejects %s state arriving with a valid OCR hit",
    async (kind) => {
      const f = setup();
      f.observe(1);
      f.inspect = ({ request_id }) => {
        const win = table(3).elements[0]!;
        const extra =
          kind === "secure"
            ? [{ ...button, n: 4, role: "AXSecureTextField" }]
            : [];
        f.observe(
          3,
          { request_id, visual_labels: [label] },
          {
            ...table(3),
            truncated: kind === "truncated",
            elements: [{ ...win, in_dialog: kind === "dialog" }, ...extra],
          },
        );
        return true;
      };
      const run = f.engine.runTurn(click, target);
      f.observe(2);
      expect((await run).ok).toBe(false);
      expect(f.sent).toEqual([]);
      expect(f.model).not.toHaveBeenCalled();
    },
  );

  it.each([false, true])(
    "waits for current controls when the label read is empty (delivered=%s)",
    async (delivered) => {
      const f = setup();
      f.observe(1);
      f.inspect = ({ request_id }) => {
        f.observe(3, { request_id, visual_labels: [] }, null);
        if (delivered)
          setTimeout(() => f.engine.frameRing.setAxElements(table(3)), 10);
        return true;
      };
      const run = f.engine.runTurn(click, target);
      f.observe(2);
      const result = await run;
      expect(result.ok).toBe(delivered);
      expect(f.sent).toEqual([]);
      expect(f.model).toHaveBeenCalledTimes(delivered ? 1 : 0);
      expect(f.engine.frameRing.pendingWaiterCount).toBe(0);
    },
  );

  it("prefers a submitted AX hit even when no index was cached", async () => {
    const f = setup();
    f.observe(1);
    const run = f.engine.runTurn(click, target);
    f.observe(2, {}, { ...table(2), elements: [button] });
    expect((await run).ok).toBe(true);
    expect(f.reads).toEqual([]);
    expect(f.model).not.toHaveBeenCalled();
    expect(f.sent).toMatchObject([
      { frame_seq: 2, cmds: [{ line: "press #2" }] },
    ]);
  });

  it.each(["duplicate", "risky", "secure", "truncated"])(
    "never reads past a submitted %s AX table and escalates to the model",
    async (kind) => {
      const f = setup();
      f.observe(1);
      const run = f.engine.runTurn(click, target);
      const elements =
        kind === "duplicate"
          ? [button, { ...button, n: 3 }]
          : kind === "risky"
            ? [{ ...button, in_dialog: true }]
            : kind === "secure"
              ? [{ ...button, role: "AXSecureTextField" }]
              : [];
      f.observe(
        2,
        {},
        { ...table(2), truncated: kind === "truncated", elements },
      );
      expect(await run).toMatchObject({
        ok: true,
        telemetry: { instantFastPath: undefined },
      });
      expect(f.reads).toEqual([]);
      expect(f.sent).toEqual([]);
      expect(f.model).toHaveBeenCalledTimes(1);
    },
  );

  it.each([
    ["other app", { capture_bundle_id: "com.example.other" }],
    ["other PID", { capture_pid: 99 }],
    ["wrong display", { display_id: 3 }],
    ["old generation", { frame_gen: 2 }],
    ["other exclusion", { exclusion_epoch: 9 }],
    ["old capture", { capture_monotonic_ms: 200 }],
    ["secure input", { secure_input: true }],
    [
      "stray box",
      {
        visual_labels: [
          {
            ...label,
            bounds: [10, 10, 60, 20],
            ax_target: { ...label.ax_target, bounds: [5, 5, 70, 40] },
          },
        ],
      },
    ],
  ] as const)("fails closed after one read with %s", async (_, change) => {
    const f = setup();
    f.observe(1);
    f.inspect = ({ request_id }) => {
      f.observe(3, { request_id, visual_labels: [label], ...change });
      return true;
    };
    const run = f.engine.runTurn(click, target);
    f.observe(2);
    expect(await run).toMatchObject({
      ok: false,
      errorCode: "instant_target_unavailable",
    });
    expect(f.reads).toHaveLength(1);
    expect(f.sent).toEqual([]);
    expect(f.model).not.toHaveBeenCalled();
  });

  it.each([
    ["duplicate", { visual_labels: [label, label] }],
    ["unverified", { visual_labels: [{ ...label, ax_target: undefined }] }],
    [
      "risk",
      {
        visual_labels: [
          { ...label, ax_target: { ...label.ax_target, is_default: true } },
        ],
      },
    ],
  ] as const)(
    "escalates cleanly to the model after one read with %s on the same valid window",
    async (_, change) => {
      const f = setup();
      f.observe(1);
      f.inspect = ({ request_id }) => {
        f.observe(3, { request_id, visual_labels: [label], ...change });
        return true;
      };
      const run = f.engine.runTurn(click, target);
      f.observe(2);
      expect(await run).toMatchObject({
        ok: true,
        telemetry: { instantFastPath: undefined },
      });
      expect(f.reads).toHaveLength(1);
      expect(f.sent).toEqual([]);
      expect(f.model).toHaveBeenCalledTimes(1);
    },
  );

  it("escalates quoted single-click on a borderless/dialog window even when pre-submit latestAx belonged to a previous PID", async () => {
    const f = setup();
    f.model.mockImplementation(() => ["press #2", 'done "claimed"']);
    // Pre-submit state: frame 27 captured new PID 42, while latestAx is still PID 19 from previous board.
    f.observe(
      27,
      { frame_gen: 3, capture_monotonic_ms: 2700 },
      { ...table(23), target_pid: 19 },
    );
    const run = f.engine.runTurn("点击一次「领取一张」，请只点一次。", {
      fromEditor: true,
      targetPid: 42,
      targetBundleId: app,
      submittedMonotonicMs: 2750,
    });
    const claimBtn = {
      ...button,
      name: "领取一张",
      in_dialog: true,
    };
    f.observe(
      28,
      { frame_gen: 4, capture_monotonic_ms: 2800 },
      {
        ...table(28),
        elements: [
          {
            n: 1,
            role: "AXWindow",
            name: "Skydive Practice",
            bounds: area,
            actions: [],
            in_dialog: true,
          },
          claimBtn,
        ],
      },
    );
    const res = await run;
    expect(res).toMatchObject({
      ok: true,
      telemetry: { instantFastPath: undefined },
    });
    expect(f.reads).toEqual([]);
    expect(f.model).toHaveBeenCalledTimes(1);
    expect(f.sent).toMatchObject([
      { frame_seq: 28, cmds: [{ line: "press #2" }] },
    ]);
  });

  it("deduplicates concurrent drainHeldInputs waiters across stopSession and a successor turn", async () => {
    let holdAcked = false;
    let releaseCmdId: string | undefined;
    const model = vi
      .fn()
      .mockImplementationOnce(() => ["hold space", "wait 5000"])
      .mockImplementationOnce(() => ['done "resumed"']);
    const engine = new SkydiveEngine({
      settings: { mode: "drive", provider: "fake", coordinateSpace: "pixels" },
      modelAdapter: new FakeModelAdapter({ scriptedLines: model }),
      awaitCommandResults: true,
    });
    onTestFinished(() => engine.stop());
    vi.spyOn(engine.server, "sendJson").mockImplementation((type, data) => {
      if (type === "computer.commands") {
        const cmd = data as ComputerCommandsData;
        if (cmd.cmds[0]?.verb === "release") {
          releaseCmdId = cmd.cmd_id;
          return true;
        }
        queueMicrotask(() => {
          engine.server.emit("message", {
            type: "computer.command.results",
            data: { cmd_id: cmd.cmd_id, ok: true, status: "executed" },
          });
          if (cmd.cmds[0]?.verb === "hold") holdAcked = true;
        });
      }
      return true;
    });
    const meta: MediaFrameMetaData = {
      seq: 1,
      display_id: 2,
      frame_gen: 3,
      active_display_rect: [0, 0, 1200, 800],
      width: 1200,
      height: 800,
      scale: 1,
      displays: [],
      cursor: { x: 420, y: 220 },
      capture_pid: 42,
      capture_bundle_id: app,
      frontmost_bundle_id: app,
      capture_monotonic_ms: 100,
      tile_budget_tier: "standard",
    };
    engine.composition.updateFromMeta(meta);
    engine.frameRing.pushMeta(meta);
    engine.frameRing.pushJpeg(1, Date.now(), Uint8Array.of(1));

    const firstTurn = engine.runTurn("hold space briefly");
    await vi.waitFor(() => expect(holdAcked).toBe(true));
    engine.stopSession("user_stop");
    await vi.waitFor(() => expect(releaseCmdId).toBeDefined());

    // Attach a second concurrent drainHeldInputs waiter alongside #finishDriveLease's waiter while release receipt is still in flight.
    const abort2 = new AbortController();
    const secondDrain = engine.planner.drainHeldInputs(abort2.signal);
    queueMicrotask(() =>
      engine.server.emit("message", {
        type: "computer.command.results",
        data: { cmd_id: releaseCmdId!, ok: true, status: "executed" },
      }),
    );
    expect(await secondDrain).toBe(true);
    await firstTurn;
    expect(await engine.runTurn("hi")).toMatchObject({ ok: true });
  });
});
