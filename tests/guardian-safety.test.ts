import { describe, expect, it, vi } from "vitest";
import {
  FakeModelAdapter,
  GuardianClassifier,
  LineParser,
  MultiDisplayComposition,
  SkydiveControlClient,
  SkydiveEngine,
  getStrippedSecureIndices,
  isSensitiveOperation,
  isBenignNavigationOrTimingFastPath,
  sanitizeAxElements,
  validateCompanionMessage,
  type AxElementEntry,
  type HostToCompanionMessage,
} from "../packages/core/src/index.js";
import {
  FieldEntry,
  formatSpokenField,
  requestsFieldEntry,
} from "../packages/core/src/engine/single-activation.js";

function command(line: string) {
  const [parsed] = new LineParser().push(line + "\n");
  if (!parsed?.ok) throw new Error("Invalid fixture " + line);
  return parsed.command;
}

function element(name: string, role = "AXButton"): AxElementEntry {
  return {
    n: 1,
    role,
    name,
    bounds: [10, 10, 100, 24],
    actions: role === "AXButton" ? ["AXPress"] : [],
  };
}

const snapshot = {
  table_id: "table",
  frame_seq: 1,
  target_bundle_id: "com.example.Fixture",
  target_pid: 42,
  truncated: false,
};

describe("Editing a populated field", () => {
  it("preserves literal, compound and ambiguous speech while formatting explicit digits", () => {
    for (const [phrase, expected] of [
      ["数字零〇三九", "数字0039"],
      ["数字十二", "数字12"],
      ["数字五十", "数字50"],
      ["数字八十一", "数字81"],
      ["数字六百零二", ""],
      ["数字一点五", ""],
      ["数字二十，数字三十", ""],
      ["中文数字十九", ""],
      ["“数字七十”", ""],
    ]) {
      const phraseRequest = "请填入标题框，" + phrase + "。";
      expect(formatSpokenField(phraseRequest)).toBe(
        "请填入标题框，" + (expected || phrase) + "。",
      );
    }
  });
  const frame = {
    composition: new MultiDisplayComposition(),
    ax: {
      ...snapshot,
      elements: [
        { ...element("Title", "AXTextField"), value: "Plan" },
        { ...element("Owner", "AXTextField"), n: 2, value: "April" },
        { ...element("Save"), n: 3 },
      ],
    },
  };

  it("binds additions to the named field and never assumes a targeted write gave keyboard focus", () => {
    for (const request of [
      "Append 7 to the Title field",
      "在 Title 框后追加数字 7",
    ]) {
      expect(requestsFieldEntry(request)).toBe(true);
      const turn = new FieldEntry(request);
      const check = (line: string) =>
        turn.issue(command(line), frame, "pixels", []);
      expect(check('type #2 "7"')).toBe("wrong_entry_field");
      expect(check('type #1 "7"')).toBeUndefined();
      turn.record(command('type #1 "7"'), frame, "pixels");
      expect(check('type #1 "7"')).toBe("text_already_entered");
      expect(check("press cmd+a")).toBe("field_not_focused");
      expect(check("click #3")).toBeUndefined();
    }
  });

  it("keeps a replacement unsaved until written and drops previous select-all after Tab", () => {
    const turn = new FieldEntry("Replace the Title field with Draft and save");
    const check = (line: string) =>
      turn.issue(command(line), frame, "pixels", []);
    const apply = (line: string) => turn.record(command(line), frame, "pixels");
    apply("click #1");
    expect(check('type "Draft"')).toBe("replace_entire_field");
    expect(check("click #3")).toBe("replace_before_save");
    expect(check("press cmd+s")).toBe("replace_before_save");
    apply("press cmd+a");
    expect(check('type "Draft"')).toBeUndefined();
    apply("press tab");
    expect(check('type "Draft"')).toBe("field_not_focused");
    expect(check('set_value #1 "Draft"')).toBeUndefined();
    apply('set_value #1 "Draft"');
    expect(check("click #3")).toBeUndefined();
  });
});

describe("Local Guardian", () => {
  it("requires review on an unlabelled canvas without inheriting approval from the request", async () => {
    const gate = new GuardianClassifier();
    const userRequest = "请点击模拟支付按钮";
    for (const line of ["click 230 420", "press return"]) {
      const verdict = await gate.assess(command(line), {
        mode: "drive",
        userRequest,
      });
      expect(verdict.reason).toBe("unlabelled_sensitive_action");
      expect(verdict.outcome).toBe("confirm");
    }
    const safe = await gate.assess(command("click 230 420"), {
      mode: "drive",
      userRequest,
      targetElement: element("Next"),
    });
    expect(safe.outcome).toBe("allow");
  });

  it("recognizes destructive shortcuts, Finder, nested labels and payment actions locally", async () => {
    const gate = new GuardianClassifier();
    for (const label of [
      "Pay now",
      "Place order",
      "Checkout",
      "Ｐａｙ",
      "删除",
      "立即付款",
      "结账",
      "购买",
      "de\u200blete",
    ]) {
      expect(isSensitiveOperation(label)).toBe(true);
      const verdict = await gate.assess(command("click 30 22"), {
        mode: "drive",
        targetElement: element(label, "AXStaticText"),
      });
      expect(verdict.outcome, label).toBe("confirm");
    }
    for (const [line, bundle, held] of [
      ["press cmd+del", "com.example.Fixture", []],
      ["press delete", "com.apple.finder", []],
      ["hold backspace", "com.example.Fixture", ["cmd"]],
      ['type "buy now"', "com.example.Fixture", []],
    ] as const) {
      const verdict = await gate.assess(command(line), {
        mode: "drive",
        targetBundleId: bundle,
        heldModifiers: held,
      });
      expect(verdict.outcome, line).toBe("confirm");
    }
    expect(
      (
        await gate.assess(command("press delete"), {
          mode: "drive",
          targetBundleId: "com.apple.TextEdit",
        })
      ).outcome,
    ).toBe("allow");
    expect(
      (
        await gate.assess(command("click 30 22"), {
          mode: "drive",
          targetElement: element("Save changes"),
        })
      ).outcome,
    ).toBe("allow");
  });

  it("checks press and hold aliases against the focused control without blocking scrolling or shortcuts", async () => {
    const gate = new GuardianClassifier();
    for (const line of [
      "press space",
      "press spacebar",
      "hold space",
      "hold SPACEBAR",
    ]) {
      const parsed = command(line);
      const focused = {
        mode: "drive" as const,
        targetElement: element("Pay now"),
      };
      expect((await gate.assess(parsed, focused)).outcome, line).toBe(
        "confirm",
      );
      expect(
        isBenignNavigationOrTimingFastPath({ command: parsed, ...focused }),
      ).toBe(false);
      expect(
        isBenignNavigationOrTimingFastPath({ command: parsed, mode: "drive" }),
      ).toBe(true);
      expect(
        (
          await gate.assess(parsed, {
            mode: "drive",
            targetElement: element("Checkout", "AXWebArea"),
          })
        ).outcome,
      ).toBe("allow");
    }
    for (const line of [
      "press cmd+space",
      "press ctrl+spacebar",
      "press pagedown",
      "release space",
    ]) {
      expect(
        (
          await gate.assess(command(line), {
            mode: "drive",
            targetElement: element("Pay"),
          })
        ).outcome,
        line,
      ).toBe("allow");
    }
  });

  it("strips both secure text roles before planning and blocks any residual target", async () => {
    const gate = new GuardianClassifier();
    for (const role of ["AXSecureTextField", "NSSecureTextField"]) {
      const target = element("Password", role);
      const safe = sanitizeAxElements({ ...snapshot, elements: [target] });
      expect(safe.elements).toHaveLength(0);
      expect(getStrippedSecureIndices(safe).has(1)).toBe(true);
      const verdict = await gate.assess(command('type #1 "test"'), {
        mode: "drive",
        observedTargetElement: target,
      });
      expect(verdict).toMatchObject({
        outcome: "block",
        reason: "secure_input",
      });
    }
  });

  it("rejects legacy and non-Tab approval envelopes but still accepts a refusal", () => {
    const envelope = (data: Record<string, unknown>) =>
      validateCompanionMessage({
        type: "confirm.response",
        id: "test",
        seq: 1,
        ts: 1,
        data: { confirm_id: "id", approved: true, ...data },
      });
    expect(() => envelope({})).toThrow();
    expect(() =>
      envelope({ cmd_id: "c", check_id: "x", source: "voice" }),
    ).toThrow();
    expect(() => envelope({ approved: false })).not.toThrow();
  });
});

type Reply = "old" | "wrong-check" | "wrong-cmd" | "tab" | "cancel";
async function runWithCompanion(
  reply: Reply,
  line: string,
  target?: AxElementEntry,
  visualLabel?: string,
) {
  const decide = vi.fn(async () => {
    throw new Error("External decider must never run");
  });
  const engine = new SkydiveEngine({
    settings: { mode: "drive", provider: "fake" },
    modelAdapter: new FakeModelAdapter({ scriptedLines: [line] }),
    fastDecider: { decide },
    awaitCommandResults: true,
  });
  const socketPath = await engine.start();
  const client = new SkydiveControlClient({
    socketPath,
    authToken: engine.authToken,
    capabilities:
      reply === "old"
        ? ["confirm"]
        : ["safety_guardian_v1", "guardian_patch_v1"],
  });
  const messages: HostToCompanionMessage[] = [];
  client.on("message", (msg: HostToCompanionMessage) => {
    messages.push(msg);
    if (msg.type === "confirm.request") {
      const answer = {
        confirm_id: msg.data.confirm_id,
        session_id: msg.data.session_id,
        turn_id: msg.data.turn_id,
        action_id: msg.data.action_id,
        cmd_id: reply === "wrong-cmd" ? "different" : msg.data.cmd_id,
        check_id: reply === "wrong-check" ? "different" : msg.data.check_id,
        approved: reply !== "cancel",
        source: reply === "cancel" ? ("cancel" as const) : ("tab" as const),
      };
      client.sendJson("confirm.response", answer);
      // A stale repeat must neither release another check nor dispatch twice.
      client.sendJson("confirm.response", answer);
    }
    if (msg.type === "computer.commands") {
      client.sendJson("computer.command.results", {
        cmd_id: msg.data.cmd_id,
        ok: true,
      });
    }
  });
  try {
    await client.connect(true);
    await vi.waitFor(() =>
      expect(messages.some((m) => m.type === "session.created")).toBe(true),
    );
    if (visualLabel) {
      client.sendJson("media.frame.meta", {
        seq: 1,
        frame_gen: 1,
        display_id: 1,
        scale: 1,
        width: 1000,
        height: 1000,
        displays: [],
        active_display_rect: [0, 0, 1000, 1000],
        frontmost_bundle_id: snapshot.target_bundle_id,
        cursor: { x: 30, y: 22 },
        visual_labels: [{ text: visualLabel, bounds: [10, 10, 100, 24] }],
      });
      await vi.waitFor(() =>
        expect(engine.frameRing.latestFrame?.meta?.seq).toBe(1),
      );
    }
    if (target) {
      client.sendJson("ax.elements", { ...snapshot, elements: [target] });
      await vi.waitFor(() =>
        expect(engine.frameRing.latestAx?.table_id).toBe(snapshot.table_id),
      );
    }
    const result = await engine.runTurn("fixture", { requiresVision: false });
    await vi.waitFor(() =>
      expect(messages.some((m) => m.type === "computer.safety.finished")).toBe(
        true,
      ),
    );
    expect(decide).not.toHaveBeenCalled();
    return {
      result,
      request: messages.find((m) => m.type === "confirm.request")?.data,
      commands: messages
        .filter((m) => m.type === "computer.commands")
        .map((m) => m.data),
      started: messages.find((m) => m.type === "computer.safety.started")?.data,
      finished: messages.find((m) => m.type === "computer.safety.finished")
        ?.data,
    };
  } finally {
    await client.close();
    await engine.stop("shutdown");
  }
}

describe("Guardian companion protocol", () => {
  it.each(["old", "wrong-check", "wrong-cmd", "cancel"] as const)(
    "never dispatches on %s",
    async (reply) => {
      const { result, commands, request, finished } = await runWithCompanion(
        reply,
        "press cmd+delete",
      );
      expect(result.records.some((r) => r.executed)).toBe(false);
      expect(commands).toHaveLength(0);
      expect(finished?.outcome).toBe(
        reply === "old" ? "unavailable" : "cancelled",
      );
      if (reply === "old") expect(request).toBeUndefined();
    },
  );

  it("dispatches the approved command and check ID once, even on duplicate approval", async () => {
    const { started, request, commands, finished } = await runWithCompanion(
      "tab",
      "press cmd+delete",
    );
    expect(request?.check_id).toBeTruthy();
    expect(request?.check_id).toBe(started?.check_id);
    expect(finished).toMatchObject({
      check_id: request?.check_id,
      outcome: "allowed",
    });
    expect(commands).toHaveLength(1);
    expect(commands[0]).toMatchObject({
      cmds: [request?.command],
      cmd_id: request?.cmd_id,
      check_id: request?.check_id,
      frame_gen: request?.frame_gen,
      mode: request?.mode,
    });
  });

  it("treats Return on a payment dialog as activation of the default button", async () => {
    const { request, commands } = await runWithCompanion(
      "cancel",
      "press return",
      {
        ...element("Pay now"),
        is_default: true,
        in_dialog: true,
      },
    );
    expect(request?.summary).toMatch(/pay/i);
    expect(commands).toHaveLength(0);
  });

  it("requires approval on an OCR-only payment button without an accessibility name", async () => {
    const { request, commands } = await runWithCompanion(
      "cancel",
      "click 30 22",
      element(""),
      "Pay now",
    );
    expect(request?.summary).toMatch(/pay/i);
    expect(commands).toHaveLength(0);
    const unrelated = await runWithCompanion(
      "old",
      "click 500 500",
      undefined,
      "Pay now",
    );
    expect(unrelated.request).toBeUndefined();
    expect(unrelated.commands).toHaveLength(1);
  });

  it("does not echo sensitive typed content in the confirmation summary", async () => {
    const { request, commands } = await runWithCompanion(
      "cancel",
      'type "buy now for fixture user"',
    );
    expect(request?.summary).toBe("Enter sensitive text");
    expect(commands).toHaveLength(0);
  });

  it("runs ordinary actions locally without a remote authorization call", async () => {
    const { commands, request, finished } = await runWithCompanion(
      "old",
      "click 30 22",
    );
    expect(request).toBeUndefined();
    expect(finished?.outcome).toBe("allowed");
    expect(commands).toHaveLength(1);
    expect(commands[0]?.check_id).toBeUndefined();
  });
});
