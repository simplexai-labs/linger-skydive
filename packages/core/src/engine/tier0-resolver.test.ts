import { describe, expect, it } from "vitest";
import type { AxElementEntry, VisualLabel } from "../protocol/types.js";
import {
  prepareTier0Command,
  resolveTier0Command,
  type Tier0ResolveInput,
} from "./tier0-resolver.js";

const button: AxElementEntry = {
  n: 4,
  name: "\u8be6\u60c5",
  role: "AXButton",
  bounds: [20, 30, 80, 40],
  actions: ["AXPress"],
};
const verified: VisualLabel = {
  text: button.name,
  bounds: button.bounds,
  ax_actionable: true,
};

function request(
  userText: string,
  elements: AxElementEntry[] = [button],
  labels: VisualLabel[] = [],
): Tier0ResolveInput {
  return {
    userText,
    mode: "drive",
    coordinateSpace: "pixels",
    frameMeta: {
      seq: 1,
      frame_gen: 1,
      display_id: 1,
      width: 600,
      height: 400,
      scale: 1,
      active_display_rect: [0, 0, 600, 400],
      displays: [],
      cursor: { x: 0, y: 0 },
      capture_pid: 12,
      frontmost_bundle_id: "example",
      visual_labels: labels,
    },
    axElements: {
      table_id: "fixture",
      frame_seq: 1,
      target_pid: 12,
      target_bundle_id: "example",
      truncated: false,
      elements,
    },
  };
}

describe("Chinese single-click resolution", () => {
  it.each([
    "\u8bf7\u5e2e\u6211\u70b9\u51fb\u4e00\u6b21\u201c\u8be6\u60c5\u201d\u6309\u94ae\u3002",
    "\u70b9\u51fb\u300c\u8be6\u60c5\u300d\u4e00\u6b21",
    "\u5355\u51fb\u300e\u8be6\u60c5\u300f",
    "\u70b9\u51fb\u2018\u8be6\u60c5\u2019\uff0c\u4ec5\u4e00\u6b21\u3002",
    "\u70b9\u51fb\u201c\u8be6\u60c5\u201d\u4ec5\u4e00\u6b21",
    "\u8bf7\u70b9\u51fb\u201c\u8be6\u60c5\u201d\u6309\u94ae\uff0c\u4e00\u6b21\u5373\u53ef\u3002",
    "\u4ec5\u70b9\u51fb\u4e00\u6b21\u201c\u8be6\u60c5\u201d",
    '\u53ea\u70b9\u4e00\u4e0b "\u8be6\u60c5"',
    "\u6309 1 \u6b21\u8be6\u60c5",
    "\u8bf7\u5355\u51fb\u8be6\u60c5",
    "\u70b9\u51fb\u4e00\u6b21\u300c\u8be6\u60c5\u300d\uff0c\u8bf7\u53ea\u70b9\u4e00\u6b21\u3002",
    "\u8bf7\u70b9\u51fb\u201c\u8be6\u60c5\u201d\uff0c\u4e0d\u8981\u91cd\u590d\u70b9\u51fb\u3002",
    "\u70b9\u51fb\u4e00\u6b21\u300c\u8be6\u60c5\u300d\uff0c\u4e0d\u8981\u518d\u6b21\u70b9\u51fb",
  ])("resolves one exact activation for %s", (text) => {
    expect(resolveTier0Command(request(text))).toMatchObject({
      source: "tier0_ax",
      singleAction: true,
      lines: ["press #4", expect.stringMatching(/^done /)],
    });
  });

  it("keeps quantities in the target and never treats item counts as commands", () => {
    const item = { ...button, name: "\u6dfb\u52a0\u4e00\u4efd" };
    const ask = (text: string) =>
      resolveTier0Command(
        request(text, [item, { ...button, name: "\u6dfb\u52a0", n: 5 }]),
      );
    expect(
      ask("\u70b9\u51fb\u4e00\u6b21\u6dfb\u52a0\u4e00\u4efd")?.lines[0],
    ).toBe("press #4");
    expect(
      ask(
        "\u8bf7\u70b9\u51fb\u300c\u6dfb\u52a0\u4e00\u4efd\u300d\uff0c\u4ec5\u4e00\u6b21",
      )?.lines[0],
    ).toBe("press #4");
    expect(ask("\u8bf7\u5e2e\u6211\u6dfb\u52a0\u4e00\u4efd")).toBeUndefined();
    expect(ask("\u8bf7\u5e2e\u6211\u6dfb\u52a0\u4e09\u4efd")).toBeUndefined();
    expect(ask("\u70b9\u51fb\u6dfb\u52a0\u4e09\u4efd")).toBeUndefined();
  });

  it.each([
    "\u8bf7\u52ff\u70b9\u51fb\u8be6\u60c5",
    "\u4e0d\u8981\u5355\u51fb\u8be6\u60c5",
    "\u70b9\u51fb\u201c\u8be6\u60c5\u201d\u4e24\u6b21",
    "\u70b9\u51fb\u5341\u4e00\u4e0b\u8be6\u60c5",
    "\u53cc\u51fb\u8be6\u60c5",
    "\u8bf7\u70b9\u51fb\u8be6\u60c5\uff0c\u91cd\u590d\u4e09\u6b21",
    "\u8bf7\u70b9\u51fb\u8be6\u60c5\uff0c\u7136\u540e\u70b9\u4e0b\u4e00\u9875",
    "\u70b9\u51fb\u8be6\u60c5\u5e76\u652f\u4ed8",
    "\u70b9\u51fb\u8be6\u60c5\uff0c\u786e\u8ba4\u7ed3\u679c",
    "\u70b9\u51fb\u201c\u8be6\u60c5\u201d\u6216\u201c\u5e2e\u52a9\u201d",
    "\u70b9\u51fb\u201c\u8be6\u60c5\u300d\u4e00\u6b21",
    "\u70b9\u51fb\u4e00\u6b21\u300c\u8be6\u60c5\u300d\uff1f",
    "\u53ea\u70b9\u4e00\u6b21",
    "\u70b9\u51fb\u4e00\u6b21\u8fd9\u4e2a\u6309\u94ae",
    "\u70b9\u51fb\u4e00\u6b21\u8be6\u60c5\u9875\u9762",
    "\u70b9\u4e00\u4e0b\u5b83",
    "\u70b9\u51fb\u4e00\u6b21\u201c\u8be6\u60c5\u201d\uff0c\u4e0d\u8981\u70b9",
  ])("escalates non-exact or compound request %s", (text) => {
    expect(resolveTier0Command(request(text))).toBeUndefined();
  });

  it("does not select inaccessible, ambiguous or risky targets", () => {
    const text = "\u8bf7\u70b9\u51fb\u4e00\u6b21\u201c\u8be6\u60c5\u201d";
    for (const state of [
      { enabled: false },
      { in_dialog: true },
      { is_default: true },
      { is_cancel: true },
      { shortcut: "cmd+return" },
      { role: "AXSecureTextField" },
      { bounds: [800, 30, 80, 40] as const },
      { bounds: [20, 30, 0, 0] as const },
    ])
      expect(
        resolveTier0Command(request(text, [{ ...button, ...state }])),
      ).toBeUndefined();
    expect(
      resolveTier0Command(request(text, [button, { ...button, n: 5 }])),
    ).toBeUndefined();
    expect(
      resolveTier0Command({ ...request(text), mode: "guide" }),
    ).toBeUndefined();
    expect(
      resolveTier0Command({
        ...request(text),
        isElementRiskyInMemory: () => true,
      }),
    ).toBeUndefined();
    for (const name of [
      "1",
      "\u5341",
      "\u8fd9\u4e2a\u6309\u94ae",
      "\u4efb\u610f\u6309\u94ae",
      "\u8be6\u60c5\u6216\u5e2e\u52a9",
      "\u8be6\u60c5\u5e76\u7ee7\u7eed",
    ]) {
      const action =
        name === "1" || name === "\u5341"
          ? "\u70b9\u51fb" + name + "1\u6b21"
          : "\u70b9\u51fb\u4e00\u6b21" + name;
      expect(
        resolveTier0Command(request(action, [{ ...button, name }])),
      ).toBeUndefined();
    }
    for (const name of [
      "\u5220\u9664",
      "\u786e\u8ba4\u652f\u4ed8",
      "\u4ed8\u6b3e",
      "Delete",
      "Pay",
    ]) {
      const action = "\u5355\u51fb\u300c" + name + "\u300d";
      expect(
        resolveTier0Command(request(action, [{ ...button, name }])),
      ).toBeUndefined();
      expect(
        resolveTier0Command(request(action, [], [{ ...verified, text: name }])),
      ).toBeUndefined();
    }
  });

  it("requires one verified visible OCR target and checks overlapping controls", () => {
    const text = "\u70b9\u51fb\u300c\u8be6\u60c5\u300d\uff0c\u4ec5\u4e00\u6b21";
    const ocr = (labels: VisualLabel[], elements: AxElementEntry[] = []) =>
      resolveTier0Command(request(text, elements, labels));
    expect(ocr([verified])?.lines[0]).toBe("click 60 50 left");
    expect(ocr([{ ...verified, ax_actionable: false }])).toBeUndefined();
    expect(ocr([verified, verified])).toBeUndefined();
    const other: VisualLabel = { ...verified, bounds: [220, 230, 80, 40] };
    expect(ocr([verified], [button])?.lines[0]).toBe("press #4");
    expect(ocr([other], [button])).toBeUndefined();
    expect(ocr([other], [{ ...button, enabled: false }])).toBeUndefined();
    expect(ocr([verified, { ...other, ax_actionable: false }])).toBeUndefined();
    expect(ocr([{ ...verified, bounds: [680, 0, 80, 40] }])).toBeUndefined();
    expect(ocr([verified], [{ ...button, enabled: false }])).toBeUndefined();
    expect(
      ocr([verified], [{ ...button, name: "\u5220\u9664" }]),
    ).toBeUndefined();
  });

  it("rechecks the final frame without reusing the original index", () => {
    const first = request("\u8bf7\u5355\u51fb\u300c\u8be6\u60c5\u300d");
    const resolve = prepareTier0Command(first);
    expect(resolve).toBeDefined();
    const frame = { ...first.frameMeta!, seq: 2 };
    const table = { ...first.axElements!, frame_seq: 2 };
    expect(
      resolve?.(frame, { ...table, elements: [{ ...button, n: 7 }] })?.[0],
    ).toBe("press #7");
    expect(
      resolve?.(frame, { ...table, elements: [{ ...button, enabled: false }] }),
    ).toBeUndefined();
    expect(resolve?.(frame, { ...table, elements: [] })).toBeUndefined();
    expect(resolve?.(frame, { ...table, target_pid: 13 })).toBeUndefined();
  });
});
