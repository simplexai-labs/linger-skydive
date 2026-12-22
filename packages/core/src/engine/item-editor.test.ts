import { describe, expect, it } from "vitest";
import { MultiDisplayComposition } from "../display/composition.js";
import { LineParser } from "../parser/line-parser.js";
import type {
  AxElementEntry,
  AxElementsData,
  MediaFrameMetaData,
} from "../protocol/types.js";
import { ItemEditor } from "./item-editor.js";

const notes = "com.apple.Notes";
const calendar = "com.apple.iCal";
const reminders = "com.apple.reminders";
const title: AxElementEntry = {
  n: 8,
  role: "AXTextField",
  name: "Title",
  ax_identifier: "title",
  value: "",
  enabled: true,
  is_focused_editable: true,
  bounds: [60, 110, 480, 32],
  actions: [],
};
const window: AxElementEntry = {
  n: 1,
  role: "AXWindow",
  name: "Items",
  ax_identifier: "main",
  bounds: [10, 20, 900, 700],
  actions: [],
};
const row = (name: string, value?: string): AxElementEntry => ({
  n: 10,
  role: "AXRow",
  name,
  value,
  bounds: [60, 180, 480, 32],
  actions: [],
});
function frame(
  app: string,
  seq: number,
  elements: AxElementEntry[] = [],
  table: Partial<AxElementsData> = {},
  meta: Partial<MediaFrameMetaData> = {},
) {
  const composition = new MultiDisplayComposition();
  composition.updateFromMeta({
    seq,
    frame_gen: 1,
    display_id: 1,
    width: 1200,
    height: 800,
    scale: 1,
    active_display_rect: [0, 0, 1200, 800],
    displays: [],
    cursor: { x: 20, y: 60 },
    capture_pid: 42,
    frontmost_bundle_id: app,
    ...meta,
  });
  const ax: AxElementsData = {
    table_id: "table-" + seq,
    chain_id: "a",
    frame_seq: seq,
    target_bundle_id: app,
    target_pid: 42,
    truncated: false,
    elements: [window, ...elements],
    ...table,
  };
  return { composition, ax };
}
function command(line: string) {
  const parsed = new LineParser().push(line + "\n")[0];
  if (!parsed?.ok) throw new Error("Unexpected test command");
  return parsed.command;
}
const create = command("press cmd+n");
const write = (text: string) => command("type " + JSON.stringify(text));
const enter = command("press return");
const now = new Date(2026, 11, 22, 16, 30);
const request = "add a reminder to call Pat";

describe("new item proof", () => {
  it.each([
    [reminders, request, "Call Pat", "Call Pat", undefined],
    [
      calendar,
      "create a meeting on December 23",
      "Meeting Dec 23",
      "Meeting",
      "December 23",
    ],
    [
      calendar,
      "create a meeting on December 23 at 2 pm",
      "Meeting December 23 14:00",
      "Meeting Dec 23 2 pm",
      undefined,
    ],
    [
      calendar,
      "\u5e2e\u6211\u5728 12 \u6708 23 \u65e5\u8bbe\u7f6e\u4e00\u4e2a event \u63d0\u9192\u6211\u5f00\u4f1a",
      "\u5f00\u4f1a 12\u670823\u65e5",
      "\u5f00\u4f1a 12\u670823\u65e5",
      undefined,
    ],
    [
      reminders,
      "\u63d0\u9192\u6211\u660e\u5929\u5f00\u4f1a",
      "\u660e\u5929\u5f00\u4f1a",
      "\u5f00\u4f1a 2026-12-23",
      undefined,
    ],
  ] as const)(
    "requires readback and a new result for %s, %s",
    (app, request, text, name, value) => {
      const item = new ItemEditor(app, request, now);
      const before = frame(app, 1);
      const next = frame(app, 2, [title]);
      const filled = frame(app, 3, [{ ...title, value: text }]);
      expect(item.issue(create, before, "pixels")).toBeUndefined();
      item.record(create, before, "pixels");
      expect(item.issue(create, next, "pixels")).toBeDefined();
      expect(item.issue(enter, next, "pixels")).toBe("replace_before_save");
      expect(item.issue(write(text), next, "pixels")).toBeUndefined();
      item.record(write(text), next, "pixels");
      expect(item.observe(filled)).toBe(false);
      expect(item.issue(enter, next, "pixels")).toBe("field_not_focused");
      expect(item.issue(enter, filled, "pixels")).toBeUndefined();
      expect(item.issue(write(text), filled, "pixels")).toBe(
        "text_already_entered",
      );
      item.record(enter, filled, "pixels");
      expect(item.issue(enter, filled, "pixels")).toBe("save_complete");
      expect(item.observe(filled)).toBe(false);
      expect(item.pending).toBe(true);
      expect(item.observe(frame(app, 4, [row(name, value)]))).toBe(true);
      expect(item.pending).toBe(false);
    },
  );

  it("rejects the old editor, a search field and stale or ambiguous focus", () => {
    const item = new ItemEditor(reminders, request);
    const before = frame(reminders, 1, [title]);
    const editor = {
      ...title,
      n: 9,
      ax_identifier: "new-title",
      bounds: [60, 170, 480, 32] as const,
    };
    expect(item.issue(write("Call Pat"), before, "pixels")).toBe(
      "field_not_focused",
    );
    item.record(create, before, "pixels");
    for (const observed of [
      before,
      frame(reminders, 2, [title]),
      frame(reminders, 2, [{ ...editor, name: "Search" }]),
      frame(reminders, 2, [{ ...editor, role: "AXSearchField" }]),
      frame(reminders, 2, [{ ...editor, value: undefined }]),
      frame(reminders, 2, [{ ...editor, value: "Old text" }]),
      frame(reminders, 2, [{ ...editor, is_focused_editable: false }]),
      frame(reminders, 2, [{ ...editor, in_dialog: true }]),
      frame(reminders, 2, [editor, title]),
      frame(reminders, 2, [editor], { frame_seq: 1 }),
      frame(reminders, 2, [editor], { truncated: true }),
      frame(reminders, 2, [editor], { target_pid: 51 }, { capture_pid: 51 }),
      frame(reminders, 2, [editor], {}, { secure_input: true }),
      frame(reminders, 2, [editor], {}, { frame_gen: 2 }),
      frame(reminders, 2, [editor], {
        elements: [{ ...window, n: 4 }, editor],
      }),
      frame(calendar, 2, [editor]),
    ])
      expect(item.focusedEditor(observed)).toBeUndefined();
    expect(item.focusedEditor(frame(reminders, 3, [editor]))).toEqual(editor);
  });
  it("requires the exact focused title before the only permitted submit key", () => {
    const item = new ItemEditor(reminders, request);
    item.record(create, frame(reminders, 1), "pixels");
    const editor = frame(reminders, 2, [title]);
    for (const line of [
      'type "Meeting"',
      'type #8 "Call Pat"',
      'set_value #8 "Call Pat"',
      "press cmd+s",
      "click #8",
      "press a",
    ]) {
      expect(item.issue(command(line), editor, "pixels")).toBeDefined();
    }
    item.record(write("Call Pat"), editor, "pixels");
    const full = { ...title, value: "Call Pat" };
    for (const observed of [
      frame(reminders, 3, [{ ...full, n: 9 }]),
      frame(reminders, 3, [{ ...full, value: "Call Pat and Sam" }]),
      frame(reminders, 3, [{ ...full, is_focused_editable: false }]),
      frame(reminders, 3, [{ ...full, ax_identifier: "other" }], {
        chain_id: "b",
      }),
    ])
      expect(item.issue(enter, observed, "pixels")).toBe("field_not_focused");
    expect(
      item.issue(enter, frame(reminders, 4, [full]), "pixels", ["cmd"]),
    ).toBeDefined();
  });
  it("refuses the wrong title, day or time before any calendar write", () => {
    const item = new ItemEditor(
      calendar,
      "create a meeting on December 23 at 2 pm",
    );
    item.record(create, frame(calendar, 1), "pixels");
    for (const text of [
      "Meeting",
      "Meeting December 24 14:00",
      "Call Pat December 23 14:00",
      "Meeting December 23 1998 14:00",
      "Meeting December 23 2 am",
      "Meeting December 23 14:00 December 24",
    ]) {
      expect(
        item.issue(write(text), frame(calendar, 2, [title]), "pixels"),
      ).toBe("wrong_entry_field");
    }
  });
  it("does not combine an unrelated calendar header with a matching title", () => {
    const item = new ItemEditor(
      calendar,
      "create a meeting on December 23",
      now,
    );
    const text = "Meeting December 23";
    item.record(create, frame(calendar, 1), "pixels");
    item.record(write(text), frame(calendar, 2, [title]), "pixels");
    item.record(
      enter,
      frame(calendar, 3, [{ ...title, value: text }]),
      "pixels",
    );
    expect(
      item.observe(
        frame(calendar, 4, [
          row("Meeting"),
          { ...row("December 23"), n: 11, role: "AXStaticText" },
        ]),
      ),
    ).toBe(false);
    expect(item.observe(frame(calendar, 5, [row("Meeting December 24")]))).toBe(
      false,
    );
    expect(
      item.observe(frame(calendar, 6, [row("Meeting December 23 2025")])),
    ).toBe(false);
    expect(
      item.observe(frame(calendar, 7, [row(text), { ...title, value: text }])),
    ).toBe(false);
    expect(
      item.observe(frame(calendar, 8, [row("Meeting, December 23 2026")])),
    ).toBe(true);
  });
  it.each([1, 3])(
    "does not count a matching item already present on frame %s",
    (seq) => {
      const item = new ItemEditor(reminders, request);
      const prior = row("Call Pat");
      item.record(
        create,
        frame(reminders, 1, seq === 1 ? [prior] : []),
        "pixels",
      );
      item.record(write("Call Pat"), frame(reminders, 2, [title]), "pixels");
      item.record(
        enter,
        frame(reminders, 3, [
          { ...title, value: "Call Pat" },
          ...(seq === 3 ? [prior] : []),
        ]),
        "pixels",
      );
      expect(item.observe(frame(reminders, 4, [prior]))).toBe(false);
    },
  );
  it("checks a new note's visible body without pressing Return", () => {
    const item = new ItemEditor(notes, "write a short poem");
    const text = "A silver moon\nA quiet shore";
    const body = { ...title, role: "AXTextArea", name: "Body" };
    item.record(create, frame(notes, 1), "pixels");
    const next = frame(notes, 2, [body]);
    expect(item.issue(write("Meeting"), next, "pixels")).toBe(
      "wrong_entry_field",
    );
    expect(item.issue(write(text), next, "pixels")).toBeUndefined();
    item.record(write(text), next, "pixels");
    expect(item.issue(enter, next, "pixels")).toBeDefined();
    expect(
      item.observe(frame(notes, 3, [{ ...body, value: "A silver moon" }])),
    ).toBe(false);
    expect(item.observe(frame(notes, 4, [{ ...body, value: text }]))).toBe(
      true,
    );
  });
});
