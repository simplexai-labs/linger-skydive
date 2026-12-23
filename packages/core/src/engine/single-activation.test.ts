import { describe, expect, it } from "vitest";
import { MultiDisplayComposition } from "../display/composition.js";
import { LineParser } from "../parser/line-parser.js";
import type {
  AxElementEntry,
  AxElementsData,
  MediaFrameMetaData,
} from "../protocol/types.js";
import { FieldEntry } from "./single-activation.js";

const chrome = "com.google.Chrome";
const safari = "com.apple.Safari";
const query = "Ada Lovelace";
const address: AxElementEntry = {
  n: 7,
  role: "AXTextField",
  name: "Address and search bar",
  is_focused_editable: true,
  enabled: true,
  actions: [],
  bounds: [80, 54, 800, 32],
};

function frame(
  seq: number,
  editor: Partial<AxElementEntry> = {},
  meta: Partial<MediaFrameMetaData> = {},
  table: Partial<AxElementsData> = {},
) {
  const composition = new MultiDisplayComposition();
  composition.updateFromMeta({
    seq,
    frame_gen: 3,
    display_id: 1,
    width: 1200,
    height: 800,
    scale: 1,
    displays: [],
    active_display_rect: [0, 0, 1200, 800],
    capture_pid: 170,
    frontmost_bundle_id: chrome,
    cursor: { x: 20, y: 30 },
    ...meta,
  });
  const ax: AxElementsData = {
    table_id: "address-" + seq,
    frame_seq: seq,
    target_pid: 170,
    target_bundle_id: meta.frontmost_bundle_id ?? chrome,
    truncated: false,
    elements: [{ ...address, ...editor }],
    ...table,
  };
  return { composition, ax };
}

function command(line: string) {
  const result = new LineParser().push(line + "\n")[0];
  if (!result?.ok) throw new Error("Test command did not parse");
  return result.command;
}

const focus = command("press cmd+l");
const type = command('type "Ada Lovelace"');
const submit = command("press return");
function search() {
  return new FieldEntry("Open browser and search for Ada Lovelace", {
    browserAddress: true,
    query,
  });
}

describe("browser address focus after a confirmed launch", () => {
  it.each([
    [chrome, address],
    [safari, { ...address, name: "Smart Search Field", role: "AXSearchField" }],
    [
      safari,
      {
        ...address,
        name: "",
        ax_identifier: "WEB_BROWSER_ADDRESS_AND_SEARCH_FIELD",
      },
    ],
  ] as const)(
    "requires a fresh focused address and exact readback in %s",
    (app, editor) => {
      const entry = search();
      const meta = { frontmost_bundle_id: app };
      const before = frame(1, editor, meta);
      const focused = frame(2, editor, meta, { truncated: true });
      const updated = frame(3, { ...editor, n: 9, value: query }, meta);
      expect(entry.issue(type, before, "pixels", [])).toBe("field_not_focused");
      expect(entry.issue(focus, before, "pixels", [])).toBeUndefined();
      entry.record(focus, before, "pixels");
      expect(entry.hasFocus(before)).toBe(false);
      expect(entry.hasFocus(focused)).toBe(true);
      expect(entry.issue(type, before, "pixels", [])).toBe("field_not_focused");
      expect(entry.issue(submit, focused, "pixels", [])).toBe(
        "replace_before_save",
      );
      expect(entry.issue(type, focused, "pixels", [])).toBeUndefined();
      entry.record(type, focused, "pixels");
      expect(entry.pending).toBe(true);
      expect(entry.issue(type, updated, "pixels", [])).toBe(
        "text_already_entered",
      );
      expect(entry.issue(submit, focused, "pixels", [])).toBe(
        "field_not_focused",
      );
      expect(entry.addressEditor(updated)?.n).toBe(9);
      expect(entry.issue(submit, updated, "pixels", [])).toBeUndefined();
      entry.record(submit, updated, "pixels");
      expect(entry.pending).toBe(false);
      expect(entry.issue(submit, updated, "pixels", [])).toBe("save_complete");
    },
  );

  it("blocks an unproven or changed editor but permits a later fresh observation", () => {
    const entry = search();
    entry.record(focus, frame(1), "pixels");
    for (const observation of [
      frame(2, { is_focused_editable: false }),
      frame(2, { enabled: false }),
      frame(2, { name: "Search" }),
      frame(2, { role: "AXSecureTextField" }),
      frame(2, { bounds: [80, 54, 0, 32] }),
      frame(2, { in_dialog: true }),
      frame(2, {}, { capture_pid: 999 }, { target_pid: 999 }),
      frame(2, {}, { secure_input: true }),
      frame(2, {}, { frontmost_bundle_id: safari }),
      frame(2, {}, { frame_gen: 4 }),
      frame(2, {}, {}, { frame_seq: 1 }),
      frame(2, {}, {}, { target_pid: 999 }),
      frame(2, {}, {}, { target_bundle_id: safari }),
      frame(2, {}, {}, { elements: [address, { ...address, n: 9 }] }),
    ]) {
      expect(entry.addressEditor(observation)).toBeUndefined();
      expect(entry.issue(type, observation, "pixels", [])).toBe(
        "field_not_focused",
      );
    }
    expect(entry.issue(type, frame(3), "pixels", [])).toBeUndefined();
  });

  it("does not inherit focus from clicks, arbitrary keys or targeted writes", () => {
    const entry = search();
    const click = command("click #7");
    expect(entry.issue(click, frame(1), "pixels", [])).toBe(
      "wrong_entry_field",
    );
    entry.record(click, frame(1), "pixels");
    expect(entry.hasFocus(frame(2))).toBe(false);
    entry.record(focus, frame(2), "pixels");
    for (const line of [
      'type #7 "Ada Lovelace"',
      'set_value #7 "Ada Lovelace"',
      'type "a different query"',
      "press cmd+v",
      "press cmd+return",
      "press a",
    ]) {
      expect(entry.issue(command(line), frame(3), "pixels", [])).toBe(
        "wrong_entry_field",
      );
    }
    expect(entry.issue(type, frame(3), "pixels", ["cmd"])).toBe(
      "wrong_entry_field",
    );
    entry.clearFocus();
    expect(entry.issue(type, frame(3), "pixels", [])).toBe("field_not_focused");
  });

  it("never replays the query after focus loss or submits a changed value", () => {
    const entry = search();
    entry.record(focus, frame(1), "pixels");
    entry.record(type, frame(2), "pixels");
    for (const observation of [
      frame(3),
      frame(3, { value: query + " extension" }),
      frame(3, { value: query, ax_identifier: "other" }),
      frame(3, { value: query, bounds: [100, 250, 800, 32] }),
      frame(3, { value: query, is_focused_editable: false }),
    ])
      expect(entry.issue(submit, observation, "pixels", [])).toBe(
        "field_not_focused",
      );
    entry.clearFocus();
    expect(entry.issue(submit, frame(4, { value: query }), "pixels", [])).toBe(
      "field_not_focused",
    );
    expect(entry.issue(type, frame(4), "pixels", [])).toBe(
      "text_already_entered",
    );
    expect(entry.pending).toBe(true);
  });

  it("rejects a replacement with the same label, position and query", () => {
    const entry = search();
    const chain = { chain_id: "chain-a" };
    entry.record(focus, frame(1), "pixels");
    entry.record(type, frame(2, {}, {}, chain), "pixels");
    const changed = { n: 99, value: query };
    expect(entry.addressEditor(frame(3, changed, {}, chain))).toBeUndefined();
    expect(
      entry.addressEditor(frame(4, changed, {}, { chain_id: "chain-b" }))?.n,
    ).toBe(99);
  });

  it("leaves normal page search fields on the existing path", () => {
    const entry = new FieldEntry("Search the web for Ada Lovelace");
    const page = frame(1, { name: "Search", is_focused_editable: false });
    entry.record(command("click #7"), page, "pixels");
    expect(entry.addressEditor(page)).toBeUndefined();
    expect(entry.issue(type, page, "pixels", [])).toBeUndefined();
    entry.record(type, page, "pixels");
    expect(entry.pending).toBe(false);
  });
});
