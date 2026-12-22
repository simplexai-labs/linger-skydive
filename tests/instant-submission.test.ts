import { once } from "node:events";
import { describe, expect, it, onTestFinished, vi } from "vitest";
import {
  BINARY_KIND_JPEG,
  FakeModelAdapter,
  InstantCommandMatcher,
  SkydiveControlClient,
  SkydiveEngine,
  type AxElementsData,
  type ComputerCommandsData,
  type HostToCompanionMessage,
  type MediaFrameMetaData,
} from "../packages/core/src/index.js";

function frame(seq: number, x: number, y: number): MediaFrameMetaData {
  return {
    seq,
    display_id: 1,
    frame_gen: 1,
    width: 800,
    height: 400,
    scale: 2,
    active_display_rect: [0, 0, 1600, 800],
    displays: [],
    cursor: { x, y },
    capture_monotonic_ms: seq * 100,
    capture_pid: 42,
    capture_bundle_id: "com.example.editor",
    frontmost_bundle_id: "com.example.editor",
  };
}

function buttons(seq: number, names: readonly string[]): AxElementsData {
  return {
    table_id: "table-" + seq,
    frame_seq: seq,
    target_bundle_id: "com.example.editor",
    target_pid: 42,
    truncated: false,
    elements: names.map((name, i) => ({
      n: i + 1,
      name,
      role: "AXButton",
      actions: ["AXPress"],
      bounds: [100 + i * 160, 200, 100, 38],
    })),
  };
}

function observe(
  engine: SkydiveEngine,
  meta: MediaFrameMetaData,
  ax?: AxElementsData,
) {
  engine.composition.updateFromMeta(meta);
  engine.frameRing.pushMeta(meta);
  if (ax) engine.frameRing.setAxElements(ax);
  engine.frameRing.pushJpeg(meta.seq, Date.now(), new Uint8Array([meta.seq]));
}

function instantEngine(route?: string) {
  const seen: [string, number | undefined, number | undefined][] = [];
  const engine = new SkydiveEngine({
    settings: { mode: "drive", provider: "fake", coordinateSpace: "pixels" },
    awaitCommandResults: false,
    voiceRouterModel: route
      ? {
          async classify() {
            return route;
          },
        }
      : undefined,
    modelAdapter: new FakeModelAdapter({
      scriptedLines(input) {
        seen.push([input.mode, input.frameMeta?.seq, input.frameJpeg?.[0]]);
        if (!input.frameMeta) return ['done "remembered"'];
        return [route ? 'type "no"' : "press #1", 'done "attempt"'];
      },
    }),
  });
  onTestFinished(() => engine.stop());
  const sent: ComputerCommandsData[] = [];
  vi.spyOn(engine.server, "sendJson").mockImplementation((type, data) => {
    if (type === "computer.commands") sent.push(data as ComputerCommandsData);
    return true;
  });
  return { engine, sent, seen };
}

const submission = { submittedMonotonicMs: 150, targetPid: 42 };
const original = buttons(1, ["Next", "Back"]);

describe("Instant commands on submission", () => {
  it.each([
    "\u6253\u5f00\u8ba1\u7b97\u5668\u8ba1\u7b97 98 *98",
    "\u6253\u5f00\u8ba1\u7b97\u5668\u8ba1\u7b97\u4e5d\u5341\u516b\u4e58\u4ee5\u4e5d\u5341\u516b",
    "Open Calculator and calculate 98*98",
    "98\u00d798 \u7b49\u4e8e\u591a\u5c11\uff1f",
    "九十八乘以九十八等于多少",
    "98乘以98等于多少？",
  ])(
    "submits the entire spoken operation or question once, never a partial: %s",
    async (text) => {
      const { engine, sent } = instantEngine(
        '{"intent":"open_app","app":"Calculator"}',
      );
      const classify = vi.spyOn(engine.voiceRouter, "classify");
      const run = vi.spyOn(engine, "runTurn").mockResolvedValue({
        ok: true,
        turnId: "speech",
        records: [],
        parseErrors: [],
      });
      observe(engine, frame(1, 10, 40), original);
      engine.server.emit("message", {
        type: "voice.speculative_pause",
        data: { seq: 1, pause_ms: 360, partial_text: text },
      });
      expect(run).not.toHaveBeenCalled();
      expect(sent).toHaveLength(0);
      const finished = once(engine, "turnCompleted");
      engine.server.emit("message", {
        type: "input.text",
        data: {
          text,
          source: "voice",
          target_pid: 42,
          submitted_monotonic_ms: 150,
        },
      });
      await finished;
      expect(classify).not.toHaveBeenCalled();
      expect(run).toHaveBeenCalledExactlyOnceWith(
        text,
        expect.objectContaining({ fromSpeech: true, targetPid: 42 }),
      );
      expect(run.mock.calls[0]?.[1]?.scriptedInstantLines).toBeUndefined();
    },
  );
  it.each([
    "打开不要打开计算器",
    "打开计算器算了",
    "打开计算器取消",
    "打开计算器。不，别打开。",
    "Open Calculator, no, don't open it",
    "Open Calculator, never mind",
  ])("rejects a withdrawn launch before intent routing: %s", async (text) => {
    const { engine, sent } = instantEngine(
      '{"intent":"open_app","app":"Calculator"}',
    );
    const classify = vi.spyOn(engine.voiceRouter, "classify");
    const execute = vi.spyOn(engine, "runTurn").mockResolvedValue({
      ok: true,
      turnId: "ignored",
      records: [],
      parseErrors: [],
    });
    engine.server.emit("message", {
      type: "voice.speculative_pause",
      data: { seq: 1, pause_ms: 360, partial_text: text },
    });
    engine.server.emit("message", {
      type: "input.text",
      data: { text, source: "voice" },
    });
    await Promise.resolve();
    expect(classify).not.toHaveBeenCalled();
    expect(execute).not.toHaveBeenCalled();
    expect(sent).toHaveLength(0);
  });
  it.each(["same", "changed", "no-frame", "no-onset"])(
    "pins the local microphone target through recognition, condition=%s",
    async (condition) => {
      const engine = new SkydiveEngine({
        settings: { provider: "fake", mode: "drive", voiceMode: "local-live" },
        sttAdapter: {
          id: "microphone",
          async transcribe() {
            return { text: "打开计算器计算98*98", durationMs: 10 };
          },
        },
      });
      onTestFinished(() => engine.stop());
      const run = vi.spyOn(engine, "runTurn").mockResolvedValue({
        ok: true,
        turnId: "unit",
        records: [],
        parseErrors: [],
      });
      if (condition !== "no-frame") observe(engine, frame(1, 10, 40));
      engine.voice.handleAudioStart(24_000);
      if (condition !== "no-onset")
        engine.server.emit("message", {
          type: "voice.speech_onset",
          data: { seq: 3, monotonic_ms: 110 },
        });
      const pcm = new Uint8Array(new Int16Array(960).fill(11000).buffer);
      for (let i = 0; i < 15; i++) engine.voice.handleMicPcm16(pcm, i + 1);
      engine.server.emit("message", {
        type: "voice.speculative_pause",
        data: { seq: 4, onset_seq: 3, pause_ms: 360, monotonic_ms: 175 },
      });
      observe(engine, {
        ...frame(2, 12, 44),
        capture_pid: condition === "changed" ? 77 : 42,
      });
      await engine.voice.handleAudioEnd(true);
      if (condition !== "same") expect(run).not.toHaveBeenCalled();
      else
        expect(run).toHaveBeenCalledExactlyOnceWith(
          "打开计算器计算98*98",
          expect.objectContaining({
            fromSpeech: true,
            targetPid: 42,
            targetBundleId: "com.example.editor",
            submittedMonotonicMs: 175,
          }),
        );
    },
  );

  it("does not discard a follow-up even if a voice shortcut returns open_app", async () => {
    const text =
      "\u6253\u5f00\u6d4f\u89c8\u5668\u641c\u7d22\u5929\u6c14\u544a\u8bc9\u6211\u7ed3\u679c";
    const { engine, sent } = instantEngine(
      '{"intent":"open_app","app":"Safari"}',
    );
    const run = vi.spyOn(engine, "runTurn").mockResolvedValue({
      ok: true,
      turnId: "speech",
      records: [],
      parseErrors: [],
    });
    const finished = once(engine, "turnCompleted");
    engine.server.emit("message", {
      type: "input.text",
      data: { text, source: "voice" },
    });
    await finished;
    expect(run).toHaveBeenCalledExactlyOnceWith(
      text,
      expect.objectContaining({ fromSpeech: true }),
    );
    expect(run.mock.calls[0]?.[1]?.scriptedInstantLines).toBeUndefined();
    expect(sent).toHaveLength(0);
  });
  it.each([
    ["\u70b9\u51fb\u201cNext\u201d", true],
    ["\u5708\u51fa\u201cNext\u201d", false],
    ["Highlight Next", false],
  ] as const)(
    "does not prefetch or classify the local voice command %s",
    async (text, clicks) => {
      const { engine, sent, seen } = instantEngine(
        '{"intent":"press_key","key":"return"}',
      );
      const classify = vi.spyOn(engine.voiceRouter, "classify");
      observe(engine, frame(1, 10, 40), original);
      engine.server.emit("message", {
        type: "voice.speculative_pause",
        data: { seq: 1, pause_ms: 360, partial_text: text },
      });
      expect(sent).toHaveLength(0);
      const finished = once(engine, "turnCompleted");
      engine.server.emit("message", {
        type: "input.text",
        data: {
          text,
          source: "voice",
          target_pid: 42,
          submitted_monotonic_ms: 150,
        },
      });
      observe(engine, frame(2, 40, 60), buttons(2, ["Back", "Next"]));
      expect((await finished)[0]).toMatchObject({ ok: true });
      expect(classify).not.toHaveBeenCalled();
      expect(seen).toHaveLength(0);
      expect(sent).toHaveLength(clicks ? 1 : 0);
      if (clicks)
        expect(sent[0]).toMatchObject({
          frame_seq: 2,
          cmds: [{ line: "press #2", element: { table_id: "table-2" } }],
        });
    },
  );

  it("reports stale game input as terminal so the next draft can be sent", async () => {
    const engine = new SkydiveEngine({
      awaitCommandResults: true,
      settings: {
        mode: "drive",
        provider: "fake",
        instantCommandsEnabled: false,
      },
      modelAdapter: new FakeModelAdapter({
        scriptedLines: ["hold w", "wait 200", "release w"],
      }),
    });
    const client = new SkydiveControlClient({
      socketPath: await engine.start(),
      authToken: engine.authToken,
    });
    const labels: string[] = [];
    const sent: string[] = [];
    let seq = 1;
    client.on("message", (msg: HostToCompanionMessage) => {
      if (msg.type === "computer.label.updated" && msg.data.state === "error")
        labels.push(msg.data.label);
      if (msg.type !== "computer.commands") return;
      sent.push(...msg.data.cmds.map(({ verb }) => verb));
      client.sendJson("computer.command.results", {
        cmd_id: msg.data.cmd_id,
        ok: false,
        status: "skipped",
        code: "stale_context",
      });
      observe(engine, frame(++seq, 20, 40));
    });
    try {
      const ready = once(engine, "companionAuthenticated");
      await client.connect(true);
      await ready;
      observe(engine, frame(1, 20, 40));
      const result = await engine.runTurn(
        "继续玩一把宝可梦\n用 WASD 走位躲避怪兽攻击，多捡道具",
        {
          requiresVision: true,
          settleTimeoutMs: 20,
        },
      );
      expect(result).toMatchObject({ ok: false, errorCode: "stale_context" });
      expect(sent).toEqual(["hold", "hold"]);
      await vi.waitFor(() => expect(labels).toHaveLength(1));
      expect(labels[0]).toMatch(/screen|window|画面|窗口/i);
    } finally {
      await client.close();
      await engine.stop();
    }
  });

  it.each(["hi", " Hi! ", "hello", "你好！", "嗨", "89+89"])(
    "answers %s through the model without a screenshot or desktop input",
    async (text) => {
      const { engine, seen, sent } = instantEngine();
      const labels: string[] = [];
      const send = engine.server.sendJson;
      vi.mocked(send).mockImplementation((type, data) => {
        if (
          type === "computer.label.updated" &&
          "state" in data &&
          data.state === "done" &&
          "label" in data &&
          typeof data.label === "string"
        )
          labels.push(data.label);
        if (type === "computer.commands")
          sent.push(data as ComputerCommandsData);
        return true;
      });
      observe(engine, frame(1, 40, 60), original);
      const finished = once(engine, "turnCompleted");
      engine.server.emit("message", {
        type: "input.text",
        data: {
          text,
          mode: "drive",
          target_pid: 42,
          submitted_monotonic_ms: 150,
        },
      });
      observe(engine, frame(2, 40, 60), buttons(2, ["Next"]));
      await finished;
      expect(seen).toEqual([["guide", undefined, undefined]]);
      expect(labels).toEqual(["Done"]);
      expect(
        vi.mocked(send).mock.calls.filter(([type]) => type === "say"),
      ).toEqual([["say", { text: "remembered", speak: false }]]);
      expect(sent).toEqual([]);
    },
  );

  it("keeps a full explicit answer when the final line contains only a summary", async () => {
    const text =
      "第一段。" + "这是一句完整的回答。".repeat(30) + "末句标记 Q7M4。";
    const engine = new SkydiveEngine({
      settings: { mode: "drive", provider: "fake" },
      modelAdapter: new FakeModelAdapter({
        scriptedLines: ["answer " + JSON.stringify(text), 'done "Answered"'],
      }),
    });
    onTestFinished(() => engine.stop());
    observe(engine, frame(1, 10, 40));
    const labels: string[] = [];
    vi.spyOn(engine.server, "sendJson").mockImplementation((type, data) => {
      if (
        type === "computer.label.updated" &&
        "state" in data &&
        data.state === "done" &&
        "label" in data &&
        typeof data.label === "string"
      )
        labels.push(data.label);
      return true;
    });
    const result = await engine.runTurn(
      "请详细解释，最后一句加标记。不要操作。",
    );
    expect(result.ok).toBe(true);
    expect(labels).toEqual(["Done"]);
    const messages = vi.mocked(engine.server.sendJson).mock.calls;
    expect(messages.filter(([type]) => type === "ink.draw")).toEqual([
      ["ink.draw", expect.objectContaining({ shape: "answer", text })],
    ]);
    expect(
      messages.some(
        ([type, data]) =>
          type === "say" ||
          (type === "computer.label.updated" &&
            "label" in data &&
            data.label === text),
      ),
    ).toBe(false);
  });

  it.each([false, true])(
    "never replaces a delivered say with a summary (across steps = %s)",
    async (split) => {
      const full = "第一段。" + "完整回答。".repeat(55) + "末句 Z19。";
      let calls = 0;
      const engine = new SkydiveEngine({
        settings: {
          mode: "drive",
          provider: "fake",
          instantCommandsEnabled: false,
        },
        modelAdapter: new FakeModelAdapter({
          scriptedLines() {
            calls++;
            const say = "say " + JSON.stringify(full);
            const done = 'done "Short summary"';
            return split ? [calls === 1 ? say : done] : [say, done];
          },
        }),
      });
      onTestFinished(() => engine.stop());
      const send = vi.spyOn(engine.server, "sendJson").mockReturnValue(true);
      observe(engine, frame(1, 10, 40));
      const result = await engine.runTurn("What can you see?", {
        requiresVision: true,
        maxTurns: 2,
        settleTimeoutMs: 10,
      });
      expect(result.ok).toBe(true);
      expect(calls).toBe(split ? 2 : 1);
      expect(send.mock.calls.filter(([type]) => type === "say")).toEqual([
        ["say", { text: full, speak: false }],
      ]);
      expect(
        send.mock.calls.filter(
          ([type, data]) =>
            type === "computer.label.updated" &&
            "state" in data &&
            data.state === "done",
        ),
      ).toEqual([
        ["computer.label.updated", expect.objectContaining({ label: "Done" })],
      ]);
    },
  );

  it("keeps a greeting followed by a game instruction visual and silent", async () => {
    const engine = new SkydiveEngine({
      settings: { mode: "drive", provider: "fake" },
      awaitCommandResults: false,
      modelAdapter: new FakeModelAdapter({
        scriptedLines: (input) => {
          expect(input.mode).toBe("drive");
          expect(input.frameMeta?.seq).toBe(1);
          return ["press w", 'done "Checked the board"'];
        },
      }),
    });
    onTestFinished(() => engine.stop());
    const labels: string[] = [];
    vi.spyOn(engine.server, "sendJson").mockImplementation((type, data) => {
      if (
        type === "computer.label.updated" &&
        "state" in data &&
        data.state === "done" &&
        "label" in data &&
        typeof data.label === "string"
      )
        labels.push(data.label);
      return true;
    });
    observe(engine, frame(1, 10, 40));
    const result = await engine.runTurn("Hi，帮我玩宝可梦，按指南走位");
    expect(result.ok).toBe(true);
    expect(labels).toEqual(["Done"]);
    const sent = vi.mocked(engine.server.sendJson).mock.calls;
    expect(sent.filter(([type]) => type === "computer.commands")).toHaveLength(
      1,
    );
    expect(sent.filter(([type]) => type === "say")).toEqual([]);
  });

  it("binds the requested name and index to the same submitted control table", async () => {
    const { engine, sent, seen } = instantEngine();
    observe(engine, frame(1, 40, 60), original);
    const run = engine.runTurn("Click Next", submission);
    expect(sent).toHaveLength(0);
    observe(engine, frame(2, 40, 60), buttons(2, ["Back", "Next"]));
    expect(await run).toMatchObject({
      ok: true,
      telemetry: { instantFastPath: true },
    });
    expect(seen).toHaveLength(0);
    expect(sent).toMatchObject([
      {
        frame_seq: 2,
        cmds: [{ line: "press #2", element: { table_id: "table-2" } }],
      },
    ]);
  });

  const risky = buttons(2, ["Next"]);
  it.each([
    ["missing", undefined],
    ["duplicate", buttons(2, ["Next", "Next"])],
    ["gone", buttons(2, ["Back"])],
    [
      "dialog",
      {
        ...risky,
        elements: risky.elements.map((el) => ({ ...el, in_dialog: true })),
      },
    ],
  ] as const)(
    "rejects a %s button instead of replaying its index",
    async (_, table) => {
      const { engine, sent } = instantEngine();
      observe(engine, frame(1, 40, 60), original);
      const run = engine.runTurn("Click Next", submission);
      observe(engine, frame(2, 40, 60), table);
      expect(await run).toMatchObject({
        ok: false,
        errorCode: "instant_target_unavailable",
      });
      expect(sent).toHaveLength(0);
    },
  );

  it("reprojects recognized text and never clicks stale pixels", async () => {
    const { engine, sent } = instantEngine();
    function label(seq: number, x: number): MediaFrameMetaData {
      return {
        ...frame(seq, 10, 40),
        visual_labels: [
          {
            text: "Next",
            bounds: [x, 100, 100, 40],
            ax_actionable: true,
            ax_target: {
              pid: 42,
              role: "AXButton",
              name: "Next",
              bounds: [x, 100, 100, 40],
              actions: ["AXPress"],
              enabled: true,
              is_default: false,
              is_cancel: false,
              in_dialog: false,
              shortcut: "",
            },
          },
        ],
      };
    }
    observe(engine, label(1, 30));
    const moved = engine.runTurn("Click Next", { submittedMonotonicMs: 150 });
    observe(engine, label(2, 530));
    expect((await moved).ok).toBe(true);
    expect(sent).toMatchObject([
      { frame_seq: 2, cmds: [{ target: { x: 580, y: 120 } }] },
    ]);
    const gone = engine.runTurn("Click Next", { submittedMonotonicMs: 250 });
    observe(engine, frame(3, 10, 40));
    expect(await gone).toMatchObject({
      ok: false,
      errorCode: "instant_target_unavailable",
    });
    expect(sent).toHaveLength(1);
  });

  it("waits for post-submit pixels and sends nothing if none arrive", async () => {
    vi.useFakeTimers();
    try {
      const { engine, sent } = instantEngine();
      observe(engine, frame(1, 40, 60), original);
      const run = engine.runTurn("Click Next", submission);
      await vi.advanceTimersByTimeAsync(2050);
      expect(await run).toMatchObject({ ok: false });
      expect(sent).toHaveLength(0);
    } finally {
      vi.useRealTimers();
    }
  });

  it("keeps the submitted pixels for read and ink requests, but omits them for recall", async () => {
    const { engine, seen, sent } = instantEngine();
    observe(engine, frame(1, 10, 40), original);
    let seq = 1;
    for (const prompt of [
      "只告诉我屏幕上的入场码，不要操作。",
      "请圈出保存按钮不要点击",
      "Just highlight the Send button, do not click it.",
      "Read the code on the screen. Do not take any action.",
      "Read the badge, don't click the Register button.",
      "只告诉我屏幕上有哪些按钮。",
    ]) {
      const run = engine.runTurn(prompt, {
        targetPid: 42,
        submittedMonotonicMs: seq * 100 + 50,
      });
      ++seq;
      observe(engine, frame(seq, 10, 40), buttons(seq, ["Next"]));
      await run;
      expect(seen.at(-1), prompt).toEqual(["guide", seq, seq]);
    }
    await engine.runTurn(
      "上一条你读到的入场码是什么？只回答原来的入场码，不要操作。",
    );
    expect(seen.at(-1)).toEqual(["guide", undefined, undefined]);
    expect(sent).toHaveLength(0);
  });

  it.each([
    ["只告诉我屏幕上的数字，不要操作", '{"intent":"dictate","text":"a code"}'],
    [
      "Just highlight the Send button, do not click it.",
      '{"intent":"press_key","key":"return"}',
    ],
  ])("keeps speech out of input shortcuts for %s", async (text, route) => {
    const { engine, seen, sent } = instantEngine(route);
    observe(engine, frame(1, 10, 40));
    engine.voiceRouter.setDictationActive(true);
    const routed = once(engine, "voiceRouteDecision");
    const finished = once(engine, "turnCompleted");
    engine.server.emit("message", {
      type: "input.text",
      data: {
        text,
        source: "voice",
        target_pid: 42,
        submitted_monotonic_ms: 150,
      },
    });
    expect((await routed)[0]).toEqual({ intent: "look" });
    expect(engine.voiceRouter.isDictationActive).toBe(false);
    observe(engine, frame(2, 10, 40));
    await finished;
    expect(seen.at(-1)).toEqual(["guide", 2, 2]);
    expect(sent).toHaveLength(0);
    await engine.runTurn('type "Do not take any action"');
    expect(sent).toMatchObject([{ mode: "drive", cmds: [{ verb: "type" }] }]);
  });

  it("confines an annotation submitted from drive to ink for just that turn", async () => {
    const modes: string[] = [];
    const engine = new SkydiveEngine({
      settings: { mode: "drive", provider: "fake", coordinateSpace: "pixels" },
      modelAdapter: new FakeModelAdapter({
        scriptedLines(input) {
          modes.push(input.mode);
          return input.mode === "guide"
            ? ["circle 110 140 30", "click 110 140 left", "done"]
            : ["done"];
        },
      }),
    });
    const client = new SkydiveControlClient({
      socketPath: await engine.start(),
      authToken: engine.authToken,
    });
    const output: string[] = [];
    client.on("message", (msg) => {
      if (msg.type === "computer.commands") output.push(msg.type);
      if (msg.type === "ink.draw") output.push(msg.data.shape);
    });
    let seq = 0;
    async function submit(text: string) {
      const done = once(engine, "turnCompleted");
      client.sendJson("input.text", {
        mode: "drive",
        target_pid: 42,
        target_bundle_id: "com.example.editor",
        submitted_monotonic_ms: seq * 100 + 50,
        text,
      });
      client.sendJson("media.frame.meta", frame(++seq, 40, 60));
      client.sendBinary(
        BINARY_KIND_JPEG,
        Date.now() / 1000,
        seq,
        new Uint8Array([seq]),
      );
      expect((await done)[0]).toMatchObject({ ok: true });
      expect(engine.getStatus().mode).toBe("drive");
    }
    try {
      const ready = once(engine, "companionAuthenticated");
      await client.connect(true);
      await ready;
      client.sendJson("permissions.status", {
        screen_recording: "granted",
        accessibility: "granted",
        microphone: "denied",
        relaunch_required: false,
      });
      await submit("请在屏幕上圈出标题。不要点击。");
      await submit("请圈出一张照片。只圈照片，不点击。");
      await submit("请圈出正文中介绍身份和经历的核心段落，只做标注。");
      await submit("请圈出标题，然后点击标题");
      await submit("Please highlight the title without clicking");
      await submit("Circle the first entry and click the next");
      await submit("麻烦你帮个忙，只圈日期，不要点击");
      await submit("只圈标题，再点击下一条");
      await submit("Read the window and click Next");
      await submit("请在字段填入姓名，不要点击保存");
      expect(modes).toEqual([
        "guide",
        "guide",
        "guide",
        "drive",
        "guide",
        "drive",
        "guide",
        "drive",
        "drive",
        "drive",
      ]);
      expect(output).toEqual([
        "circle",
        "circle",
        "circle",
        "circle",
        "circle",
      ]);
    } finally {
      await client.close();
      await engine.stop();
    }
  });

  it("uses the submitted cursor, rejects an off-screen click and preserves keyboard shortcuts", async () => {
    const engine = new SkydiveEngine({
      awaitCommandResults: true,
      settings: { mode: "drive", provider: "fake", coordinateSpace: "pixels" },
    });
    const client = new SkydiveControlClient({
      socketPath: await engine.start(),
      authToken: engine.authToken,
    });
    const commands: ComputerCommandsData[] = [];
    client.on("message", (msg: HostToCompanionMessage) => {
      if (msg.type !== "computer.commands") return;
      commands.push(msg.data);
      client.sendJson("computer.command.results", {
        cmd_id: msg.data.cmd_id,
        ok: true,
      });
    });
    async function capture(meta: MediaFrameMetaData) {
      const received = once(engine, "frame");
      client.sendJson("media.frame.meta", meta);
      client.sendBinary(
        BINARY_KIND_JPEG,
        Date.now() / 1000,
        meta.seq,
        new Uint8Array([meta.seq]),
      );
      await received;
    }
    try {
      const ready = once(engine, "companionAuthenticated");
      await client.connect(true);
      await ready;
      expect((await engine.runTurn("press tab")).ok).toBe(true);
      expect(commands[0]?.cmds[0]?.line).toBe("press tab");

      await capture(frame(1, 20, 40));
      const click = engine.runTurn("click", {
        submittedMonotonicMs: 150,
        targetPid: 42,
      });
      await capture(frame(2, 640, 320));
      expect(await click).toMatchObject({
        ok: true,
        telemetry: { instantFastPath: true },
      });
      expect(commands[1]).toMatchObject({
        frame_seq: 2,
        input_capture_pid: 42,
        input_capture_monotonic_ms: 200,
        cmds: [{ line: "click 320 160 left", target: { x: 640, y: 320 } }],
      });

      const lost = engine.runTurn("double click", {
        submittedMonotonicMs: 250,
        targetPid: 42,
      });
      await capture(frame(3, 1600, 300));
      expect(await lost).toMatchObject({
        ok: false,
        errorCode: "instant_target_unavailable",
      });
      expect(commands).toHaveLength(2);
    } finally {
      await client.close();
      await engine.stop();
    }
  });

  it("rebinds a local click once after a native stale_context receipt", async () => {
    const engine = new SkydiveEngine({
      awaitCommandResults: true,
      settings: { mode: "drive", provider: "fake", coordinateSpace: "pixels" },
    });
    const client = new SkydiveControlClient({
      socketPath: await engine.start(),
      authToken: engine.authToken,
    });
    let commandCount = 0;
    client.on("message", (msg: HostToCompanionMessage) => {
      if (msg.type !== "computer.commands") return;
      commandCount += 1;
      if (commandCount === 1) {
        client.sendJson("computer.command.results", {
          cmd_id: msg.data.cmd_id,
          ok: false,
          status: "skipped",
          code: "stale_context",
          error: "stale_context",
        });
        setTimeout(() => {
          client.sendJson("media.frame.meta", frame(3, 700, 320));
          client.sendBinary(
            BINARY_KIND_JPEG,
            Date.now() / 1000,
            3,
            new Uint8Array([3]),
          );
        }, 25);
      } else {
        client.sendJson("computer.command.results", {
          cmd_id: msg.data.cmd_id,
          ok: true,
        });
      }
    });
    try {
      const ready = once(engine, "companionAuthenticated");
      await client.connect(true);
      await ready;
      const first = once(engine, "frame");
      client.sendJson("media.frame.meta", frame(1, 20, 40));
      client.sendBinary(
        BINARY_KIND_JPEG,
        Date.now() / 1000,
        1,
        new Uint8Array([1]),
      );
      await first;
      const run = engine.runTurn("click", {
        submittedMonotonicMs: 150,
        targetPid: 42,
      });
      const second = once(engine, "frame");
      client.sendJson("media.frame.meta", frame(2, 640, 320));
      client.sendBinary(
        BINARY_KIND_JPEG,
        Date.now() / 1000,
        2,
        new Uint8Array([2]),
      );
      await second;
      const result = await run;
      expect(result).toMatchObject({
        ok: true,
        telemetry: { instantFastPath: true },
      });
      expect(commandCount).toBe(2);
    } finally {
      await client.close();
      await engine.stop();
    }
  });

  it("takes page size and scroll position from the new frame and advances repeat distance once", () => {
    const matcher = new InstantCommandMatcher();
    const page = matcher.prepare("page down", "pixels");
    expect(page?.resolveInstantLines?.(frame(1, 80, 160))?.[0]).toBe(
      "scroll 40 80 0 340",
    );
    const absent = matcher.prepare("scroll up", "pixels");
    expect(absent?.resolveInstantLines?.(undefined)).toBeUndefined();
    const half = matcher.prepare("a little more", "norm1000");
    expect(half?.resolveInstantLines?.(frame(2, 400, 400))?.[0]).toBe(
      "scroll 250 500 0 170",
    );
    const repeated = matcher.prepare("again", "pixels");
    expect(repeated?.resolveInstantLines?.(frame(3, 900, 500))?.[0]).toBe(
      "scroll 450 250 0 170",
    );
  });

  it("keeps the last visible cursor pixel on the selected display", () => {
    const matcher = new InstantCommandMatcher();
    const click = matcher.prepare("right click", "pixels");
    expect(click?.resolveInstantLines?.(frame(1, 1599, 799))?.[0]).toBe(
      "click 799 399 right",
    );
  });
});

describe("Bilingual instant commands", () => {
  it.each([
    ["\u5411\u4e0b\u6eda\u52a8", "scroll down", "scroll 40 80 0 360"],
    ["\u5f80\u4e0a\u6eda", "scroll up", "scroll 40 80 0 -360"],
    ["\u4e0b\u4e00\u9875", "page down", "scroll 40 80 0 340"],
    ["\u4e0a\u4e00\u9875", "page up", "scroll 40 80 0 -340"],
    ["\u4e0b\u4e00\u9875", "next page", "scroll 40 80 0 340"],
    ["\u4e0a\u4e00\u9875", "previous page", "scroll 40 80 0 -340"],
    [
      "\u518d\u5f80\u4e0b\u4e00\u70b9",
      "scroll down a little",
      "scroll 40 80 0 240",
    ],
    [
      "\u8bf7\u5e2e\u6211\u5411\u4e0a\u6eda\u52a8\u4e00\u70b9\u3002",
      "scroll up a little",
      "scroll 40 80 0 -240",
    ],
    ["\u4e0b\u4e00\u4e2a\u6807\u7b7e\u9875", "next tab", "press ctrl+tab"],
    [
      "\u4e0a\u4e00\u4e2a\u6807\u7b7e\u9875",
      "previous tab",
      "press ctrl+shift+tab",
    ],
    ["\u653e\u5927", "zoom in", "press cmd+="],
    ["\u7f29\u5c0f", "zoom out", "press cmd+-"],
    ["\u6253\u5f00\u8ba1\u7b97\u5668", "open Calculator", 'open "Calculator"'],
    [
      "\u8bf7\u6253\u5f00\u201c\u6d3b\u52a8\u76d1\u89c6\u5668\u201d\u3002",
      "open Activity Monitor",
      'open "Activity Monitor"',
    ],
    ["\u6253\u5f00 Safari", "open Safari", 'open "Safari"'],
    [
      "\u6253\u5f00 Google Chrome",
      "open Google Chrome",
      'open "Google Chrome"',
    ],
    ["\u6253\u5f00\u8bbf\u8fbe", "open Finder", 'open "Finder"'],
    [
      "\u6253\u5f00\u6587\u672c\u7f16\u8f91",
      "open TextEdit",
      'open "TextEdit"',
    ],
  ])("reuses one instant action for %s and %s", (zh, en, expected) => {
    const matcher = new InstantCommandMatcher();
    const execute = (text: string) => {
      const plan = matcher.prepare(text, "pixels");
      return (
        plan?.scriptedInstantLines ??
        plan?.resolveInstantLines?.(frame(1, 80, 160))
      );
    };
    expect(execute(zh)).toEqual([expected, expect.stringMatching(/^done /)]);
    expect(execute(zh)).toEqual(execute(en));
  });

  it("rejects ambiguous app names, negations, extra actions and off-screen anchors", () => {
    const matcher = new InstantCommandMatcher();
    for (const input of [
      "\u6253\u5f00",
      "\u6253\u5f00\u8bbe\u7f6e",
      "\u6253\u5f00\u6587\u4ef6\u5939",
      "\u6253\u5f00\u6d4f\u89c8\u5668",
      "\u6253\u5f00\u4efb\u610f\u5e94\u7528",
      "\u6253\u5f00 Calculator or Notes",
      "\u6253\u5f00\u201c\u8ba1\u7b97\u5668\u201d\u7136\u540e\u653e\u5927",
      "\u6253\u5f00\u6700\u8fd1\u7684\u6587\u6863",
      "\u6253\u5f00 Not",
      "\u6253\u5f00\u5220\u9664",
      "\u6253\u5f00 123",
      "\u6253\u5f00 Search",
      "open Safari.app or Notes.app",
      "\u6253\u5f00 Safari.app or Notes.app",
      "\u6253\u5f00 https://example.invalid",
      "\u8bf7\u52ff\u5411\u4e0b\u6eda\u52a8",
      "\u4e0d\u8981\u653e\u5927",
      "\u5411\u4e0b\u6eda\u52a8\u518d\u4e0a\u4e00\u9875",
      "\u5411\u4e0b\u6eda\u52a8\uff1f",
      "\u653e\u5927\u6216\u7f29\u5c0f",
      "\u4e0a\u4e00\u9875\uff0c\u6253\u5f00\u8ba1\u7b97\u5668",
      "\u4e0a\u4e00\u4e2a\u6807\u7b7e\u9875\n\u653e\u5927",
      "\u6253\u5f00\u8ba1\u7b97\u5668\u4e24\u6b21",
      "open not",
      "open Delete",
      'open "Calculator',
      "Open Calculator then zoom in",
      "do not scroll down",
    ])
      expect(matcher.prepare(input, "pixels"), input).toBeUndefined();
    for (const input of [
      "\u518d\u5f80\u4e0b\u4e00\u70b9",
      "\u4e0b\u4e00\u9875",
    ]) {
      const plan = matcher.prepare(input, "pixels");
      expect(plan?.resolveInstantLines?.(undefined)).toBeUndefined();
      expect(plan?.resolveInstantLines?.(frame(1, -50, 30))).toBeUndefined();
    }
  });

  it.each([
    "\u6253\u5f00\u94a5\u5319\u4e32\u8bbf\u95ee",
    "\u6253\u5f00\u7cfb\u7edf\u8bbe\u7f6e",
    "\u6253\u5f00\u7cfb\u7edf\u504f\u597d\u8bbe\u7f6e",
    "\u6253\u5f00\u5bc6\u7801",
    "open Keychain Access",
  ])("blocks %s in the normal application safety gate", async (text) => {
    const { engine, sent, seen } = instantEngine();
    const result = await engine.runTurn(text, { requiresVision: false });
    expect(result.telemetry?.instantFastPath).toBe(true);
    expect(result.records[0]?.verdict).toMatchObject({
      outcome: "block",
      reason: "protected_app",
    });
    expect(seen).toHaveLength(0);
    expect(sent).toHaveLength(0);
  });

  it("uses the submitted frame for a Chinese click without model planning", async () => {
    const { engine, sent, seen } = instantEngine();
    observe(engine, frame(1, 40, 60), buttons(1, ["\u8be6\u60c5"]));
    const run = engine.runTurn(
      "\u70b9\u51fb\u201c\u8be6\u60c5\u201d",
      submission,
    );
    expect(sent).toHaveLength(0);
    observe(
      engine,
      frame(2, 40, 60),
      buttons(2, ["\u9996\u9875", "\u8be6\u60c5"]),
    );
    expect((await run).telemetry?.instantFastPath).toBe(true);
    expect(seen).toHaveLength(0);
    expect(sent).toMatchObject([
      {
        frame_seq: 2,
        cmds: [{ line: "press #2", element: { table_id: "table-2" } }],
      },
    ]);
  });

  it.each([
    ["\u5708\u51fa\u201c\u8be6\u60c5\u201d", "circle", [253, 198, 114, 42]],
    ["\u9ad8\u4eae\u201c\u8be6\u60c5\u201d", "highlight", [260, 200, 100, 38]],
    ["\u6307\u51fa\u201c\u8be6\u60c5\u201d", "label", [310, 219, 1, 1]],
  ] as const)(
    "renders %s in the guide channel with no model call or desktop input",
    async (text, shape, rect) => {
      const { engine, sent, seen } = instantEngine();
      observe(engine, frame(1, 40, 60), buttons(1, ["\u8be6\u60c5"]));
      const run = engine.runTurn(text, submission);
      observe(
        engine,
        frame(2, 40, 60),
        buttons(2, ["\u9996\u9875", "\u8be6\u60c5"]),
      );
      const result = await run;
      expect(result).toMatchObject({
        ok: true,
        telemetry: { instantFastPath: true },
      });
      expect(seen).toHaveLength(0);
      expect(sent).toHaveLength(0);
      const draws = vi
        .mocked(engine.server.sendJson)
        .mock.calls.filter(([type]) => type === "ink.draw");
      expect(draws).toHaveLength(1);
      expect(draws[0]?.[1]).toMatchObject({ shape, rect });
    },
  );
});
