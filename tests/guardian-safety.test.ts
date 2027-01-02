import { describe, expect, it } from "vitest";
import {
  GuardianClassifier,
  LineParser,
  getStrippedSecureIndices,
  isBenignNavigationOrTimingFastPath,
  isSensitiveOperation,
  sanitizeAxElements,
  validateCompanionMessage,
  type AxElementEntry,
} from "../packages/core/src/index.js";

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
    for (const pair of [
      ["right", "space"],
      ["d", "space"],
      ["space", "left"],
    ] as const) {
      const combo = pair.join("+");
      const parsed = {
        line: `hold_key ${combo} 300`,
        verb: "hold" as const,
        category: "acting" as const,
        args: [combo],
        keys: [...pair],
      };
      const focused = {
        mode: "drive" as const,
        targetElement: element("Pay now"),
      };
      expect((await gate.assess(parsed, focused)).outcome, combo).toBe(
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
