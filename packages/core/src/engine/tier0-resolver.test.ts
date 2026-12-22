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
  ax_target: {
    pid: 12,
    role: button.role,
    name: button.name,
    bounds: button.bounds,
    actions: ["AXPress"],
    enabled: true,
    is_default: false,
    is_cancel: false,
    in_dialog: false,
    shortcut: "",
    ax_identifier: "details",
  },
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

describe("AppKit static text", () => {
  const text = {
    ...button,
    role: "AXStaticText",
    name: "",
    value: button.name,
    actions: [],
  };
  const circle = 'Circle "' + button.name + '"';
  it("marks a unique unnamed, value-only caption without activating it", () => {
    expect(resolveTier0Command(request(circle, [text]))?.lines[0]).toBe(
      'circle #4 "' + button.name + '"',
    );
    expect(
      resolveTier0Command(request('Click "' + button.name + '"', [text])),
    ).toBeUndefined();
    for (const patch of [
      { in_dialog: true },
      { is_default: true },
      { enabled: false },
      { name: "Pay now" },
      { role: "AXTextField" },
    ])
      expect(
        resolveTier0Command(request(circle, [{ ...text, ...patch }])),
      ).toBeUndefined();
  });
  it("counts value-only duplicates and rejects sensitive captions over a button", () => {
    for (const value of [button.name, "Pay now"])
      expect(
        resolveTier0Command(
          request('Click "' + button.name + '"', [
            button,
            { ...text, n: 5, value },
          ]),
        ),
      ).toBeUndefined();
  });
});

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

describe("Bilingual Tier 0 labels", () => {
  it.each(["\u70b9\u51fb\u201c\u7ee7\u7eed\u201d", 'circle "\u7ee7\u7eed"'])(
    "rejects a non-default dialog button and an unverified hit even with an AX index for %s",
    (text) => {
      const next = {
        ...button,
        name: "\u7ee7\u7eed",
        is_default: false,
        is_cancel: false,
      };
      const label = {
        ...verified,
        text: next.name,
        ax_target: { ...verified.ax_target!, name: next.name },
      };
      const initial = request(text, [next], [label]);
      expect(resolveTier0Command(initial)?.source).toBe("tier0_ax");
      const tableOnly = request(text, [next]);
      expect(resolveTier0Command(tableOnly)?.source).toBe("tier0_ax");
      const resolve = prepareTier0Command(initial);
      expect(resolve).toBeDefined();
      for (const rejected of [
        request(text, [{ ...next, in_dialog: true }]),
        request(text, [{ ...next, in_dialog: true }], [label]),
        request(
          text,
          [next],
          [{ ...label, ax_target: { ...label.ax_target, in_dialog: true } }],
        ),
        request(text, [next], [{ ...label, ax_target: undefined }]),
      ]) {
        expect(resolveTier0Command(rejected)).toBeUndefined();
        expect(
          resolve?.(
            { ...rejected.frameMeta!, seq: 2 },
            { ...rejected.axElements!, frame_seq: 2 },
          ),
        ).toBeUndefined();
      }
    },
  );
  it.each(['click "\u8be6\u60c5"', 'circle "\u8be6\u60c5"'])(
    "requires a fresh structured hit for an actionable OCR-only %s",
    (text) => {
      const noTable = (label: VisualLabel) => ({
        ...request(text, [], [label]),
        axElements: undefined,
      });
      const initial = noTable(verified);
      expect(resolveTier0Command(initial)?.source).toBe("tier0_ocr");
      expect(
        resolveTier0Command(noTable({ ...verified, ax_target: undefined })),
      ).toBeUndefined();
      expect(
        resolveTier0Command({
          ...initial,
          isElementRiskyInMemory: (el) => el.ax_identifier === "details",
        }),
      ).toBeUndefined();
      const unnamed = noTable({
        ...verified,
        ax_target: { ...verified.ax_target!, name: "" },
      });
      expect(resolveTier0Command(unnamed)?.source).toBe("tier0_ocr");
      expect(
        resolveTier0Command({
          ...unnamed,
          isElementRiskyInMemory: (el) => el.name === button.name,
        }),
      ).toBeUndefined();
      const splitLabel = request(
        text,
        [],
        [
          { ...verified, bounds: [20, 30, 25, 30] },
          { text: "Pay", bounds: [63, 30, 30, 30] },
        ],
      );
      expect(
        resolveTier0Command({ ...splitLabel, axElements: undefined }),
      ).toBeUndefined();
      for (const state of [
        { enabled: false },
        { is_default: true },
        { is_cancel: true },
        { in_dialog: true },
        { shortcut: "Cmd+Return" },
        { shortcut: "Cmd+Shift+D" },
        { name: "Pay" },
        { name: "Other" },
        { role: "AXSecureTextField" },
        { role: "AXTextField" },
        { pid: 14 },
        { actions: [] },
        { bounds: [80, 25, 70, 40] as const },
      ]) {
        const altered = noTable({
          ...verified,
          ax_target: { ...verified.ax_target!, ...state },
        });
        expect(
          resolveTier0Command(altered),
          JSON.stringify(state),
        ).toBeUndefined();
        const final = prepareTier0Command(initial);
        expect(final?.({ ...altered.frameMeta!, seq: 2 })).toBeUndefined();
      }
    },
  );
  it.each([
    [
      "\u70b9\u51fb\u201c\u8be6\u60c5\u201d",
      'click "\u8be6\u60c5"',
      "press #4",
      "click 60 50 left",
    ],
    [
      "\u8bf7\u5e2e\u6211\u5708\u51fa\u300c\u8be6\u60c5\u300d\u6309\u94ae\u3002",
      'circle "\u8be6\u60c5"',
      'circle #4 "\u8be6\u60c5"',
      'circle 20 30 100 70 "\u8be6\u60c5"',
    ],
    [
      "\u53ea\u9ad8\u4eae\u201c\u8be6\u60c5\u201d",
      'highlight "\u8be6\u60c5"',
      'box #4 "\u8be6\u60c5"',
      'box 20 30 80 40 "\u8be6\u60c5"',
    ],
    [
      "\u6307\u51fa\u8be6\u60c5",
      'point out "\u8be6\u60c5"',
      'point #4 "\u8be6\u60c5"',
      'point 60 50 "\u8be6\u60c5"',
    ],
  ])("resolves %s and %s using identical geometry", (zh, en, ax, ocr) => {
    for (const text of [zh, en]) {
      const mode = ax.startsWith("press") ? "drive" : "guide";
      const resolve = (elements: AxElementEntry[], labels: VisualLabel[]) =>
        resolveTier0Command({ ...request(text, elements, labels), mode });
      expect(resolve([button], [verified])?.lines[0]).toBe(ax);
      expect(resolve([], [verified])?.lines[0]).toBe(ocr);
      if (mode === "guide") {
        expect(
          resolve(
            [],
            [{ ...verified, ax_actionable: false, ax_target: undefined }],
          )?.lines[0],
        ).toBe(ocr);
      }
    }
  });

  it.each([
    "\u70b9\u51fb\u201c\u8be6\u60c5\u201d",
    'click "\u8be6\u60c5"',
    "\u5708\u51fa\u201c\u8be6\u60c5\u201d",
    'circle "\u8be6\u60c5"',
  ])("rejects risky, ambiguous or untrusted evidence for %s", (text) => {
    const ask = (elements: AxElementEntry[], labels: VisualLabel[] = []) =>
      resolveTier0Command(request(text, elements, labels));
    const elsewhere = [240, 90, 60, 20] as const;
    for (const state of [
      { enabled: false },
      { is_default: true },
      { is_cancel: true },
      { in_dialog: true },
      { shortcut: "cmd+return" },
      { role: "AXSecureTextField" },
    ]) {
      expect(ask([{ ...button, ...state }])).toBeUndefined();
      expect(
        ask([{ ...button, ...state, name: "Other" }], [verified]),
      ).toBeUndefined();
      expect(
        ask([button, { ...button, n: 6, ...state, name: "Other" }]),
      ).toBeUndefined();
    }
    expect(
      ask(
        [button, { ...button, n: 5, enabled: false, bounds: elsewhere }],
        [verified],
      ),
    ).toBeUndefined();
    expect(
      ask([{ ...button, name: "Other", bounds: elsewhere }, button]),
    ).toBeUndefined();
    expect(ask([button], [{ ...verified, bounds: elsewhere }])).toBeUndefined();
    expect(
      ask(
        [],
        [verified, { ...verified, ax_actionable: false, bounds: elsewhere }],
      ),
    ).toBeUndefined();
    const uncertain = { ...verified, confidence: 0.45 };
    expect(ask([], [uncertain])).toBeUndefined();
    const missingConfidence = request(text, [], [verified]);
    expect(
      resolveTier0Command({
        ...missingConfidence,
        frameMeta: { ...missingConfidence.frameMeta!, can_read_labels: false },
      }),
    ).toBeUndefined();
    for (const name of [
      "\u786e\u8ba4\u53d1\u9001",
      "Pay",
      "\u6ce8\u9500\u8d26\u53f7",
      "s\u200bend",
    ]) {
      expect(ask([button], [{ ...verified, text: name }])).toBeUndefined();
      expect(ask([], [verified, { ...verified, text: name }])).toBeUndefined();
      expect(ask([button, { ...button, n: 6, name }])).toBeUndefined();
      expect(
        ask([button, { ...button, n: 6, name, role: "AXImage", actions: [] }]),
      ).toBeUndefined();
      expect(
        ask([button], [{ ...verified, text: name, bounds: elsewhere }]),
      ).toBeDefined();
      const dangerous = text.replace("\u8be6\u60c5", name);
      expect(
        resolveTier0Command(request(dangerous, [{ ...button, name }])),
      ).toBeUndefined();
      expect(
        resolveTier0Command(
          request(dangerous, [], [{ ...verified, text: name }]),
        ),
      ).toBeUndefined();
    }
    expect(
      resolveTier0Command({
        ...request(text),
        isElementRiskyInMemory: () => true,
      }),
    ).toBeUndefined();
  });

  it("rejects stale tables, changed processes, private targets and reversed frame order", () => {
    for (const text of [
      'click "\u8be6\u60c5"',
      "\u9ad8\u4eae\u201c\u8be6\u60c5\u201d",
    ]) {
      const initial = request(text);
      const meta = { ...initial.frameMeta!, seq: 4, capture_monotonic_ms: 400 };
      const ax = { ...initial.axElements!, frame_seq: 4 };
      const current = { ...initial, frameMeta: meta, axElements: ax };
      const next = prepareTier0Command(current);
      expect(next).toBeDefined();
      for (const state of [
        { frame_seq: 3 },
        { frame_seq: 5 },
        { target_pid: 23 },
        { target_bundle_id: "other" },
        { truncated: true },
      ]) {
        expect(
          resolveTier0Command({ ...current, axElements: { ...ax, ...state } }),
        ).toBeUndefined();
      }
      for (const state of [
        { secure_input: true },
        { frontmost_bundle_id: "com.apple.systempreferences" },
        { capture_bundle_id: "other" },
      ]) {
        expect(
          resolveTier0Command({ ...current, frameMeta: { ...meta, ...state } }),
        ).toBeUndefined();
      }
      expect(
        next?.({ ...meta, seq: 3 }, { ...ax, frame_seq: 3 }),
      ).toBeUndefined();
      expect(
        next?.(
          { ...meta, seq: 5, capture_monotonic_ms: 300 },
          { ...ax, frame_seq: 5 },
        ),
      ).toBeUndefined();
      expect(
        next?.(
          { ...meta, seq: 5 },
          { ...ax, frame_seq: 5, elements: [{ ...button, n: 7 }] },
        )?.[0],
      ).toContain("#7");
    }
  });

  it("does not interpret negation, a question or a second step as a visible name", () => {
    for (const [text, name] of [
      ["\u4e0d\u8981\u9ad8\u4eae\u8be6\u60c5", "\u8be6\u60c5"],
      ["\u8bf7\u52ff\u70b9\u51fb\u8be6\u60c5", "\u8be6\u60c5"],
      [
        "\u9ad8\u4eae\u8be6\u60c5\u5e76\u4fdd\u5b58",
        "\u8be6\u60c5\u5e76\u4fdd\u5b58",
      ],
      [
        "\u6307\u51fa\u8be6\u60c5\u7136\u540e\u6eda\u52a8",
        "\u8be6\u60c5\u7136\u540e\u6eda\u52a8",
      ],
      [
        "\u5708\u51fa\u8be6\u60c5\u6216\u5e2e\u52a9",
        "\u8be6\u60c5\u6216\u5e2e\u52a9",
      ],
      ["\u9ad8\u4eae\u8be6\u60c5\uff1f", "\u8be6\u60c5\uff1f"],
      ["Click not Next", "not Next"],
      ["highlight Next or Back", "Next or Back"],
      ["click Next, scroll down", "Next, scroll down"],
      ["click Next twice", "Next twice"],
      ["point out Next?", "Next?"],
      ['circle "\u8be6\u60c5\u201d', '"\u8be6\u60c5\u201d'],
    ] as const) {
      expect(
        resolveTier0Command(request(text, [{ ...button, name }])),
        text,
      ).toBeUndefined();
    }
  });
});
