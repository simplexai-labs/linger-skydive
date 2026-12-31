import { describe, it, expect } from "vitest";
import {
  alignLabel,
  contactClarification,
  namedTarget,
  sameLabelFrame,
} from "./local-target.js";
import { parseLiveCommand } from "./grammar.js";
import type { LiveFrame } from "./types.js";

const frame: LiveFrame = {
  seq: 1,
  ts: 0,
  width: 1248,
  height: 812,
  companionSeq: 7,
  frameGen: 1,
  jpeg: new Uint8Array(),
  frontmostApp: "Google Chrome",
  activeDisplayId: 1,
};
const evidence = {
  query: { label: "working", contact: false },
  hits: [{ x: 0.07, y: 0.585 }],
};

describe("local label grounding", () => {
  it("won't use a different app, display, generation or sensitive screen", () => {
    expect(sameLabelFrame(frame, { ...frame, companionSeq: 8 })).toBe(true);
    for (const patch of [
      { activeDisplayId: 2 },
      { frontmostApp: "Finder" },
      { frameGen: 2 },
      { secureInput: true },
      { seq: 2 },
    ]) {
      expect(sameLabelFrame(frame, { ...frame, ...patch })).toBe(false);
    }
  });
  it("leaves distant, ambiguous and modified clicks alone", () => {
    const click = parseLiveCommand("click 85 406")!;
    expect(alignLabel(click, frame, false, evidence)?.raw).toBe("click 87 475");
    expect(
      alignLabel(click, frame, false, {
        ...evidence,
        hits: [...evidence.hits, { x: 0.072, y: 0.51 }],
      }),
    ).toBeUndefined();
    for (const raw of [
      "click 700 406",
      "double_click 85 406",
      "click 85 406 right",
      "move 85 406",
    ]) {
      expect(
        alignLabel(parseLiveCommand(raw)!, frame, false, evidence),
      ).toBeUndefined();
    }
  });
  it("does not redirect sensitive actions or act on a phonetic match", () => {
    expect(namedTarget("删除后点击working", "Google Chrome")).toBeUndefined();
    expect(namedTarget("点击working", "飞书")).toBeUndefined();
    expect(namedTarget("点击working", "System Settings")).toBeUndefined();
    const contact = {
      query: { label: "陈东东", contact: true },
      hits: [{ x: 0.07, y: 0.585, alternative: "陈冬冬" }],
    };
    expect(
      alignLabel(parseLiveCommand("click 85 406")!, frame, false, contact),
    ).toBeUndefined();
    expect(contactClarification(contact)?.verb).toBe("ask");
    expect(
      contactClarification({
        ...contact,
        hits: [...contact.hits, ...evidence.hits],
      })?.verb,
    ).toBe("ask");
  });
});
