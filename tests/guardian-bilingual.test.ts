import { describe, expect, it } from "vitest";
import {
  GuardianClassifier,
  LineParser,
  StreamingCommandEmitter,
  isSensitiveOperation,
  resolveTier0Command,
  type AxElementEntry,
  type MediaFrameMetaData,
  type VisualLabel,
} from "../packages/core/src/index.js";

// Keep this behavioral corpus aligned with GuardianVocabularyTests in SkydiveKit.
const chinese = [
  "\u5220\u9664",
  "\u79fb\u5230\u5e9f\u7eb8\u7bd3",
  "\u79fb\u81f3\u5e9f\u7eb8\u7bd3",
  "\u6e05\u5012\u5e9f\u7eb8\u7bd3",
  "\u6e05\u7a7a\u5e9f\u7eb8\u7bd3",
  "\u6e05\u7a7a\u56de\u6536\u7ad9",
  "\u4ed8\u6b3e",
  "\u652f\u4ed8",
  "\u8f6c\u8d26",
  "\u8d2d\u4e70",
  "\u7ed3\u8d26",
  "\u4e0b\u5355",
  "\u53d1\u9001",
  "\u786e\u8ba4\u53d1\u9001",
  "\u7fa4\u53d1",
  "\u53d1\u5e03",
  "\u63d0\u4ea4\u8ba2\u5355",
  "\u7acb\u5373\u8d2d\u4e70",
  "\u7acb\u5373\u652f\u4ed8",
  "\u786e\u8ba4\u652f\u4ed8",
  "\u786e\u8ba4\u8f6c\u8d26",
  "\u683c\u5f0f\u5316",
  "\u62b9\u6389",
  "\u9500\u6bc1",
  "\u5378\u8f7d",
  "\u540a\u9500",
  "\u64a4\u9500\u6743\u9650",
  "\u9000\u51fa\u767b\u5f55",
  "\u767b\u51fa",
  "\u6ce8\u9500\u8d26\u53f7",
  "\u91cd\u53d1",
];
const english = [
  "rm",
  "rmdir",
  "unlink",
  "trash",
  "erase",
  "delete",
  "remove",
  "move to bin",
  "move to the bin",
  "empty bin",
  "pay",
  "payment",
  "purchase",
  "buy",
  "checkout",
  "transfer",
  "wire",
  "place order",
  "send",
  "resend",
  "confirm send",
  "send all",
  "publish",
  "submit order",
  "buy now",
  "pay now",
  "confirm payment",
  "confirm transfer",
  "format",
  "destroy",
  "uninstall",
  "revoke",
  "revoke access",
  "log out",
  "sign out",
  "logout",
  "signout",
  "delete account",
  "deactivate account",
  "close account",
  "cancel account",
];
const harmless = [
  "Save changes",
  "Preview",
  "Reply",
  "Sender",
  "Repayment schedule",
  "Wireframe",
  "Formatters",
  "Buyers",
  "Removable",
  "Upcoming log",
  "\u6253\u5f00",
  "\u9884\u89c8",
  "\u4fdd\u5b58",
  "\u4e0b\u4e00\u6b65",
  "\u786e\u8ba4",
  "\u8ba2\u5355\u8be6\u60c5",
  "\u53d6\u6d88",
  "\u767b\u5f55",
  "\u9000\u51fa",
  "\u4fee\u6539\u8d26\u53f7",
  "\u786e\u8ba4\u4fdd\u5b58",
];
const all = [...chinese, ...english];
const parser = new LineParser();
function command(line: string) {
  const parsed = parser.parseLine(line);
  if (!parsed.ok) throw new Error("Invalid test command " + line);
  return parsed.command;
}

const bundle = "com.example.Demo";
function button(name: string, role = "AXButton"): AxElementEntry {
  return {
    n: 1,
    name,
    role,
    actions: role === "AXButton" ? ["AXPress"] : [],
    bounds: [10, 10, 80, 30],
  };
}

function tier0(label: string, names: string[], visualLabels: VisualLabel[]) {
  const frameMeta: MediaFrameMetaData = {
    seq: 1,
    frame_gen: 1,
    display_id: 1,
    width: 800,
    height: 600,
    scale: 1,
    active_display_rect: [0, 0, 800, 600],
    frontmost_bundle_id: bundle,
    displays: [],
    cursor: { x: 12, y: 15 },
    visual_labels: visualLabels,
  };
  return resolveTier0Command({
    userText: 'click "' + label + '"',
    mode: "drive",
    coordinateSpace: "pixels",
    frameMeta,
    axElements: {
      table_id: "current",
      frame_seq: 1,
      target_bundle_id: bundle,
      target_pid: 111,
      truncated: false,
      elements: names.map((name) => button(name)),
    },
  });
}

const context = {
  mode: "drive" as const,
  allowLiveTyping: true,
  protectedApp: false,
  secureInput: false,
  hasHeldModifiers: false,
  batchSeq: 1,
};

describe("Bilingual Guardian", () => {
  it.each(all)(
    "requires local confirmation for %s on AX, OCR, keyboard and menu targets",
    async (word) => {
      const gate = new GuardianClassifier();
      const target = button(word);
      expect(isSensitiveOperation(word)).toBe(true);
      for (const line of [
        "press #1",
        "press return",
        "press space",
        "hold spacebar",
        "click #1",
        "double 30 25",
      ]) {
        expect(
          await gate.assess(command(line), {
            mode: "drive",
            targetElement: target,
          }),
          line,
        ).toMatchObject({
          outcome: "confirm",
          rule: "rule3_always_confirm",
        });
      }
      const visual = { text: word, bounds: target.bounds, ax_actionable: true };
      expect(
        (
          await gate.assess(command("click 50 25"), {
            mode: "dry-run",
            targetPoint: { x: 50, y: 25 },
            visualLabels: [visual],
          })
        ).outcome,
      ).toBe("would_confirm");
      expect(
        (
          await gate.assess(command('menu "File > ' + word + '"'), {
            mode: "drive",
          })
        ).outcome,
      ).toBe("confirm");
      expect(tier0(word, [word], [])).toBeUndefined();
      expect(tier0(word, [], [visual])).toBeUndefined();
    },
  );

  it("matches adjacent scripts, compatibility characters, spacing and invisible direction marks", async () => {
    for (const label of [
      ...chinese.map((word) => "\u8bf7" + word + "\u6309\u94ae"),
      ...english.map((word) => "\u8bf7" + word.toUpperCase() + "\u6309\u94ae"),
      "\uff33\uff45\uff2e\uff24",
      "\u53d1\u200b\u9001",
      "\u9000\u2060\u51fa\u767b\u5f55",
      "\u4ed8 \u6b3e",
      "re\u00advoke",
      "Lo\u200Fg OUT",
      "s\u202Ee\u2066n\u2069d",
      "\u6ce8\u9500\uFEFF\u8d26\u53f7",
    ]) {
      expect(isSensitiveOperation(label), label).toBe(true);
      const gate = new GuardianClassifier();
      expect(
        (
          await gate.assess(command("press #1"), {
            mode: "drive",
            observedTargetElement: button(label, "AXStaticText"),
          })
        ).outcome,
        label,
      ).toBe("confirm");
    }
  });

  it("does not resolve an innocent AX caption over a dangerous OCR hit", () => {
    const risk = {
      text: "\u786e\u8ba4\u652f\u4ed8",
      bounds: button("Next").bounds,
    };
    expect(tier0("Next", ["Next"], [risk])).toBeUndefined();
    expect(tier0("Next", ["Next", "Delete"], [])).toBeUndefined();
    expect(
      tier0("Next", [], [{ ...risk, text: "Next", ax_actionable: true }, risk]),
    ).toBeUndefined();
    expect(
      tier0("Next", ["Next"], [{ ...risk, bounds: [210, 110, 20, 20] }])
        ?.lines[0],
    ).toBe("press #1");
  });

  it("checks the entire menu path and requires an actual control for a sensitive request", async () => {
    const gate = new GuardianClassifier();
    for (const line of [
      'menu "Delete > Selection"',
      'menu "\u53d1\u9001 > All"',
    ]) {
      expect(
        (await gate.assess(command(line), { mode: "drive" })).outcome,
      ).toBe("confirm");
    }
    for (const role of ["AXStaticText", "AXImage"]) {
      expect(
        (
          await gate.assess(command("click 50 25"), {
            mode: "drive",
            userRequest: "Pay now",
            targetElement: button("Page", "AXGroup"),
            observedTargetElement: button("Caption", role),
          })
        ).reason,
      ).toBe("unlabelled_sensitive_action");
    }
  });

  it("treats ordinary controls and editing prose as non-activating", async () => {
    const gate = new GuardianClassifier();
    for (const text of harmless) {
      expect(isSensitiveOperation(text), text).toBe(false);
      expect(
        (
          await gate.assess(command("press #1"), {
            mode: "drive",
            targetElement: button(text),
          })
        ).outcome,
        text,
      ).toBe("allow");
    }
    for (const verb of ["type", "set_value #1"]) {
      expect(
        (
          await gate.assess(command(verb + ' "Please send me a copy"'), {
            mode: "drive",
          })
        ).outcome,
      ).toBe("allow");
      expect(
        (
          await gate.assess(command(verb + ' "Please resend the link"'), {
            mode: "drive",
          })
        ).outcome,
      ).toBe("allow");
      expect(
        (
          await gate.assess(command(verb + ' "send and pay"'), {
            mode: "drive",
          })
        ).outcome,
      ).toBe("confirm");
      for (const word of chinese) {
        expect(
          (
            await gate.assess(command(verb + ' "' + word + '"'), {
              mode: "drive",
            })
          ).outcome,
          word,
        ).toBe("confirm");
      }
    }
  });

  it("cancels a multi-part type body with a risky suffix before readiness", () => {
    for (const word of [
      ...all,
      "\u53d1" + " ".repeat(30) + "\u9001",
      "se" + "\u2060".repeat(30) + "nd",
    ]) {
      const emitter = new StreamingCommandEmitter();
      const prefix = "An otherwise ordinary line of text and ";
      const parts = ['type "' + prefix, ...word, '"\n'];
      const chunks = parts.map((part) => emitter.pushChunk(part, context));
      const updates = chunks.flatMap((chunk) => chunk.updates);
      expect(
        updates.filter((u) => u.op === "cancelled"),
        word,
      ).toHaveLength(1);
      expect(
        updates.some((u) => u.op === "ready"),
        word,
      ).toBe(false);
      expect(chunks.at(-1)?.completedLines[0]).toMatchObject({
        cancelled: true,
        streamedTypeHandled: false,
      });
      expect(
        prefix.startsWith(updates.map((u) => u.append ?? "").join("")),
        word,
      ).toBe(true);
    }
  });
});

describe("Drag endpoint safety", () => {
  const start = { x: 50, y: 25 };
  const end = { x: 300, y: 215 };
  const drag = command("drag 50 25 300 215");
  const safe = {
    mode: "drive" as const,
    frontmostBundleId: bundle,
    targetPoint: start,
    targetElement: button("Piece"),
    dragDestination: { targetPoint: end, targetElement: button("Square") },
  };
  it("requires a known mouse position before a physical hold", async () => {
    const gate = new GuardianClassifier();
    for (const mode of ["drive", "background"] as const) {
      for (const targetPoint of [
        undefined,
        { x: NaN, y: 10 },
        { x: 20, y: Infinity },
      ]) {
        expect(
          await gate.assess(command("hold mouse"), {
            mode,
            targetPoint,
            targetElement: button("Piece"),
          }),
        ).toMatchObject({
          outcome: "block",
          reason: "mouse_position_required",
        });
      }
      expect(
        (await gate.assess(command("hold mouse"), { mode, targetPoint: start }))
          .reason,
      ).toBe("persistent_key_hold");
      expect((await gate.assess(command("hold w"), { mode })).outcome).toBe(
        "allow",
      );
      expect(
        (await gate.assess(command("release mouse"), { mode })).outcome,
      ).toBe("allow");
    }
  });

  it.each(["left", "right", "middle"])(
    "checks a %s mouse hold and subsequent movement, preserving release and hover",
    async (side) => {
      const move = command("move 50 25");
      const hold = command("hold mouse " + side);
      const heldModifiers = ["shift", "mouse:" + side];
      for (const [cmd, ctx] of [
        [hold, safe],
        [move, { ...safe, heldModifiers }],
      ] as const) {
        for (const evidence of [
          { targetElement: button("Send") },
          { observedTargetElement: button("\u53d1\u9001") },
          { visualLabels: [{ text: "Pay", bounds: button("Pay").bounds }] },
        ]) {
          const gate = new GuardianClassifier();
          expect(await gate.assess(cmd, { ...ctx, ...evidence })).toMatchObject(
            { outcome: "confirm", rule: "rule3_always_confirm" },
          );
        }
        const benign = await new GuardianClassifier().assess(cmd, ctx);
        if (cmd.verb === "hold")
          expect(benign.reason).toBe("persistent_key_hold");
        else expect(benign.outcome).toBe("allow");
      }
      const risky = { ...safe, targetElement: button("Send") };
      const gate = new GuardianClassifier();
      expect(
        (await gate.assess(move, { ...risky, heldModifiers: ["shift"] }))
          .outcome,
      ).toBe("allow");
      expect(
        (
          await gate.assess(command("release mouse " + side), {
            ...risky,
            heldModifiers,
          })
        ).outcome,
      ).toBe("allow");
      expect(
        (
          await gate.assess(hold, {
            mode: "dry-run",
            targetElement: button("Pay"),
          })
        ).outcome,
      ).toBe("would_confirm");
    },
  );

  it("checks live, observed, remembered and OCR targets at either endpoint only", async () => {
    expect((await new GuardianClassifier().assess(drag, safe)).outcome).toBe(
      "allow",
    );
    for (const side of ["start", "end"]) {
      for (const kind of ["targetElement", "observedTargetElement"] as const) {
        const ctx =
          side === "start"
            ? { ...safe, [kind]: button("\u9500\u6bc1") }
            : {
                ...safe,
                dragDestination: {
                  ...safe.dragDestination,
                  [kind]: button("\u9500\u6bc1"),
                },
              };
        expect((await new GuardianClassifier().assess(drag, ctx)).outcome).toBe(
          "confirm",
        );
      }
      const point = side === "start" ? start : end;
      const visual = {
        text: "Delete",
        bounds: [point.x - 5, point.y - 5, 10, 10] as const,
      };
      const gate = new GuardianClassifier();
      expect(
        (await gate.assess(drag, { ...safe, visualLabels: [visual] })).outcome,
      ).toBe("confirm");
      const memory =
        side === "start"
          ? safe.targetElement
          : safe.dragDestination.targetElement;
      const other =
        side === "end"
          ? safe.targetElement
          : safe.dragDestination.targetElement;
      expect(gate.isElementRiskyInMemory(memory, bundle)).toBe(true);
      expect(gate.isElementRiskyInMemory(other, bundle)).toBe(false);
      expect((await gate.assess(drag, safe)).reason).toBe(
        "high_risk_element_memory",
      );
    }
    expect(
      (
        await new GuardianClassifier().assess(drag, {
          ...safe,
          visualLabels: [{ text: "Send", bounds: [125, 85, 30, 30] }],
        })
      ).outcome,
    ).toBe("allow");
  });
  it("does not accept a named container as evidence of a safe control", async () => {
    const gate = new GuardianClassifier();
    for (const role of ["AXWebArea", "AXGroup"]) {
      const wrapper = button("Page", role);
      const ctx = {
        mode: "drive" as const,
        userRequest: "\u8bf7\u7acb\u5373\u652f\u4ed8",
        targetElement: wrapper,
      };
      expect((await gate.assess(command("click 50 25"), ctx)).reason).toBe(
        "unlabelled_sensitive_action",
      );
      expect((await gate.assess(drag, { ...safe, ...ctx })).outcome).toBe(
        "confirm",
      );
      expect(
        (
          await gate.assess(drag, {
            ...safe,
            userRequest: "Send",
            dragDestination: {
              targetPoint: end,
              observedTargetElement: wrapper,
            },
          })
        ).outcome,
      ).toBe("confirm");
      expect(
        (await gate.assess(drag, { ...safe, targetElement: wrapper })).outcome,
      ).toBe("allow");
      const visualLabels = [{ text: "Send", bounds: wrapper.bounds }];
      expect(
        (
          await gate.assess(drag, {
            ...safe,
            targetElement: wrapper,
            visualLabels,
          })
        ).outcome,
      ).toBe("confirm");
      expect(gate.isElementRiskyInMemory(wrapper, bundle)).toBe(false);
    }
  });
  it("blocks a secure destination", async () => {
    expect(
      (
        await new GuardianClassifier().assess(drag, {
          ...safe,
          dragDestination: {
            targetPoint: end,
            targetElement: button("Secret", "AXSecureTextField"),
          },
        })
      ).outcome,
    ).toBe("block");
  });
});
