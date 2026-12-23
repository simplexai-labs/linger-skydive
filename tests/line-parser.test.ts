import { describe, expect, it } from "vitest";
import { LineParser } from "../packages/core/src/index.js";

describe("LineParser streaming DSL", () => {
  it("parses confirm with its own timeout and an absolute display anchor", () => {
    const parser = new LineParser({ coordinateSpace: "pixels" });
    expect(parser.push("confirm 1250.5 17")).toEqual([]);
    expect(parser.push("0,90 : Go ahead\nconfirm cancel\n")).toEqual([
      {
        ok: true,
        command: {
          line: "confirm 1250.5 170,90 : Go ahead",
          category: "acting",
          verb: "confirm",
          args: [1250.5, 170, 90, "Go ahead"],
          targetPoint: [170, 90],
          waitMs: 1250.5,
        },
      },
      {
        ok: true,
        command: {
          line: "confirm cancel",
          category: "acting",
          verb: "confirm",
          args: ["cancel"],
        },
      },
    ]);
    expect(parser.parseLine("confirm 10000 0.25,0.75")).toMatchObject({
      ok: true,
      command: {
        args: [10000, 0.25, 0.75, "continue"],
        targetPoint: [0.25, 0.75],
        waitMs: 10000,
      },
    });
    expect(parser.parseLine("confirm 25 0,30:继续")).toMatchObject({
      ok: true,
      command: { args: [25, 0, 30, "继续"] },
    });
    for (const label of ["", "click 1,2", "A".repeat(33), 'press "Return"']) {
      expect(parser.parseLine("confirm 100 1,2 : " + label)).toMatchObject({
        ok: true,
        command: { verb: "confirm", args: [100, 1, 2, "continue"] },
      });
    }
  });

  it("rejects invalid confirm durations, relative offsets and extra commands", () => {
    const parser = new LineParser();
    for (const line of [
      "confirm 0 1,2",
      "confirm -1 1,2",
      "confirm 10000.1 1,2",
      "confirm Infinity 1,2",
      "confirm 100 +1,2",
      "confirm 100 1,-0",
      "confirm 100 1001,1",
      "confirm 100 1,2,3",
      "confirm 100 #1",
      "confirm 100 1,2 : go\nclick 1,2",
      "confirm cancel 1,2",
      "confirm.cancel",
    ]) {
      expect(parser.parseLine(line).ok, line).toBe(false);
    }
  });

  it("retains quoted UI text inside summaries and literal input", () => {
    const parser = new LineParser({ coordinateSpace: "pixels" });
    for (const verb of ["done", "type"]) {
      expect(parser.parseLine(verb + ' "Read “two” here"')).toMatchObject({
        ok: true,
        command: { text: "Read “two” here" },
      });
    }
    expect(parser.parseLine('type "bad"trailing').ok).toBe(false);
  });
  it("keeps optional move speed in points per second when converting coordinates", () => {
    const parser = new LineParser({ coordinateSpace: "norm1000" });
    for (const speed of [1, 99.5, 5200, 5200.25]) {
      expect(parser.parseLine("move 0.25 0.7 " + speed)).toMatchObject({
        ok: true,
        command: {
          verb: "move",
          targetPoint: [250, 700],
          args: [250, 700, speed],
        },
      });
    }
    expect(parser.parseLine("move 0 0")).toMatchObject({
      ok: true,
      command: { args: [0, 0] },
    });
    for (const speed of ["0", "-1", "0.99", "NaN", "1e400", '"5"', "5 6"]) {
      expect(parser.parseLine("move 1 2 " + speed).ok).toBe(false);
    }
  });

  it.each([
    "12 64 11 65",
    "50 50 100 50",
    "80 80 1001 90",
    "80 80 88 height",
    "12 12 32 32 click",
  ])("rejects malformed circle corners %s", (coords) => {
    const parser = new LineParser({ coordinateSpace: "norm1000" });
    expect(parser.push("circle " + coords + "\n")[0]?.ok).toBe(false);
  });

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

describe("Raster guide tools", () => {
  it("keeps selection and background gestures in the guide category", () => {
    const parser = new LineParser({ coordinateSpace: "norm1000" });
    for (const [line, tool, gesture] of [
      ["ink bg on #122433", "bg", "on"],
      ["ink bg off", "bg", "off"],
      ["ink pen2 down 10 20", "pen2", "down"],
      ["ink pen2 move 30 40", "pen2", "move"],
      ["ink pen2 lift 60 70", "pen2", "lift"],
      ["ink selection stroke 10 20 20 40 30 10", "selection", "stroke"],
      ["ink selection move 10 20 30 40", "selection", "move"],
      ["ink selection copy", "selection", "copy"],
      ["ink selection cut", "selection", "cut"],
      ["ink selection paste 20 40", "selection", "paste"],
      ["ink selection off", "selection", "off"],
    ] as const) {
      expect(parser.parseLine(line)).toMatchObject({
        ok: true,
        command: { category: "guide", verb: "ink", tool, inkGesture: gesture },
      });
    }
    expect(parser.parseLine("clearAnnotations")).toMatchObject({
      ok: true,
      command: { category: "guide", verb: "clear" },
    });
  });
  it("rejects malformed lasso and clipboard operations", () => {
    const parser = new LineParser();
    for (const line of [
      "ink bg on #invalid",
      "ink bg off #123456",
      "ink selection 12 30 40 70",
      "ink selection copy 20 20",
      "ink selection cut 20 20",
      "ink selection move 20",
      "ink selection paste 12 20 34 50",
    ])
      expect(parser.parseLine(line).ok).toBe(false);
  });
});

it("keeps color suffixes separate from quoted labels, AX identifiers and system input", () => {
  const parser = new LineParser();
  expect(parser.parseLine('arrow 100 120 300 400 "Tip" #287AFF')).toMatchObject(
    {
      ok: true,
      command: { inkColor: "#287AFF", text: "Tip", endPoint: [300, 400] },
    },
  );
  expect(parser.parseLine("ink pen 100 120 300 400 #FF2211")).toMatchObject({
    ok: true,
    command: {
      inkColor: "#FF2211",
      points: [
        [100, 120],
        [300, 400],
      ],
    },
  });
  expect(parser.parseLine('label 100 120 "#123456"')).toMatchObject({
    ok: true,
    command: { text: "#123456" },
  });
  expect(parser.parseLine("step 1 #123456")).toMatchObject({
    ok: true,
    command: { elementIndex: 123456 },
  });
  expect(parser.parseLine("click 10 20 #123456").ok).toBe(false);
});
