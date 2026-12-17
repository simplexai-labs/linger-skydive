import { describe, expect, it } from "vitest";
import { LineParser } from "../packages/core/src/index.js";

describe("LineParser streaming DSL", () => {
  it("parses incremental newline chunks across all acting and meta/guide verbs", () => {
    const parser = new LineParser({ coordinateSpace: "norm1000" });
    const script = [
      "move 100 200",
      "click 150 250 right",
      "double 300 400",
      "drag 10 20 300 400",
      "scroll 500 500 0 -120",
      'type "hello\\nworld"',
      "press cmd+shift+k",
      "hold shift",
      "release shift",
      "wait 500",
      'open "Safari"',
      "press #3",
      'type #4 "query"',
      "focus #2",
      "inspect 100 100 200 150",
      'say "Speaking"',
      'note "Working"',
      'point 250 350 "Here"',
      'point #5 "Button"',
      "circle 400 400 50",
      "arrow 10 10 200 200",
      "highlight 50 50 300 120",
      "clear",
      'done "Finished"',
    ].join("\n");

    const outcomes = [
      ...parser.push(script.slice(0, 37)),
      ...parser.push(script.slice(37, 111)),
      ...parser.push(script.slice(111)),
      ...parser.flush(),
    ];

    expect(outcomes).toHaveLength(24);
    expect(outcomes.every((o) => o.ok)).toBe(true);
    const verbs = outcomes.map((o) => (o.ok ? o.command.verb : ""));
    expect(verbs).toContain("double");
    expect(verbs).toContain("highlight");
    expect(verbs).toContain("done");

    const typeMultiline = outcomes.find(
      (o) =>
        o.ok &&
        o.command.verb === "type" &&
        o.command.elementIndex === undefined,
    );
    expect(typeMultiline?.ok && typeMultiline.command.text).toBe(
      "hello\nworld",
    );
  });

  it("fails closed on unknown verbs, out-of-range coords, wait > 10000, and malformed quotes", () => {
    const parser = new LineParser({ coordinateSpace: "norm1000" });

    const cases: Array<[string, string]> = [
      ["bogus 10 20", "UNKNOWN_VERB"],
      ["click -1 50", "COORDINATE_OUT_OF_RANGE"],
      ["move 1001 50", "COORDINATE_OUT_OF_RANGE"],
      ["wait 10001", "WAIT_OUT_OF_RANGE"],
      ['type "unterminated', "MALFORMED_QUOTES"],
      ['type "abc"def', "MALFORMED_QUOTES"],
      ["press #0", "INVALID_ARGUMENTS"],
      ["click 10 20 side", "INVALID_ARGUMENTS"],
    ];

    for (const [line, expectedCode] of cases) {
      const [res] = parser.push(`${line}\n`);
      expect(res?.ok).toBe(false);
      if (res && !res.ok) {
        expect(res.code).toBe(expectedCode);
      }
    }
  });

  it("enforces pixel bounds when configured for pixels coordinate space", () => {
    const parser = new LineParser({
      coordinateSpace: "pixels",
      maxWidth: 1920,
      maxHeight: 1080,
    });
    const [okRes] = parser.push("click 1920 1080\n");
    expect(okRes?.ok).toBe(true);

    const [badRes] = parser.push("click 1921 500\n");
    expect(badRes?.ok).toBe(false);
  });

  it("handles markdown fences, <think> reasoning blocks, bullets, commas, smart quotes, aliases, and extended guide verbs", () => {
    const parser = new LineParser({ coordinateSpace: "norm1000" });
    const noisyOutput = [
      "<think>",
      "I should click the search field first.",
      "</think>",
      "```dsl",
      "- click(120, 240)",
      "1. `double_click 300, 400`",
      "2) right_click #3",
      "write #4 \u201Chello world\u201D",
      "hotkey cmd+shift+g",
      "hold mouse left",
      "release mouse",
      "release all",
      'box #2 "Search Box"',
      'step 1 #2 "Type query"',
      'label 400 500 "Hint"',
      'answer "Step 1: type in Search"',
      "sleep 250",
      'finish "All done"',
      "```",
    ].join("\n");

    const outcomes = [...parser.push(noisyOutput), ...parser.flush()];
    expect(outcomes.every((o) => o.ok)).toBe(true);
    const verbs = outcomes.map((o) => (o.ok ? o.command.verb : ""));
    expect(verbs).toEqual([
      "click",
      "double",
      "click",
      "type",
      "press",
      "hold",
      "release",
      "release",
      "highlight",
      "step",
      "label",
      "answer",
      "wait",
      "done",
    ]);
    const typeCmd = outcomes[3];
    expect(typeCmd?.ok && typeCmd.command.elementIndex).toBe(4);
    expect(typeCmd?.ok && typeCmd.command.text).toBe("hello world");
  });
});
