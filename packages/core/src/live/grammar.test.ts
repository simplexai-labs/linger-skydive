import { describe, expect, it } from "vitest";
import {
  isLiveSpeculativeSafe,
  parseLiveCommand,
  parseLiveLine,
  parseLiveText,
  resolveLiveColorName,
  type LiveColorName,
} from "./grammar.js";

describe("live grammar CSS color aliases and bare trailing colors", () => {
  const aliasExpectations: ReadonlyArray<readonly [string, LiveColorName]> = [
    ["red", "coral"],
    ["pink", "rose"],
    ["orange", "amber"],
    ["yellow", "gold"],
    ["blue", "sky"],
    ["cyan", "sky"],
    ["green", "mint"],
    ["purple", "violet"],
    ["black", "ink"],
    ["gray", "ink"],
    ["grey", "ink"],
    ["white", "white"],
  ];

  it.each(aliasExpectations)(
    "maps color=%s to canonical palette color %s across pen, marker, circle, ellipse, and label",
    (alias, canonical) => {
      expect(resolveLiveColorName(alias)).toBe(canonical);
      expect(resolveLiveColorName(alias.toUpperCase())).toBe(canonical);

      const pen = parseLiveCommand(`pen 10 20 110 120 color=${alias}`);
      expect(pen).toMatchObject({
        verb: "pen",
        kind: "overlay",
        args: { points: [10, 20, 110, 120], color: canonical },
      });

      const marker = parseLiveCommand(`marker 30 40 130 140 color=${alias}`);
      expect(marker).toMatchObject({
        verb: "marker",
        kind: "overlay",
        args: { points: [30, 40, 130, 140], color: canonical },
      });

      const circle = parseLiveCommand(`circle 400 420 60 color=${alias}`);
      expect(circle).toMatchObject({
        verb: "circle",
        kind: "overlay",
        args: { cx: 400, cy: 420, r: 60, color: canonical },
      });
      expect(isLiveSpeculativeSafe(circle!)).toBe(true);

      const ellipse = parseLiveCommand(`ellipse 400 420 80 50 color=${alias}`);
      expect(ellipse).toMatchObject({
        verb: "ellipse",
        kind: "overlay",
        args: { cx: 400, cy: 420, rx: 80, ry: 50, color: canonical },
      });
      expect(isLiveSpeculativeSafe(ellipse!)).toBe(true);

      const label = parseLiveCommand(`label 180 240 "Target" color=${alias}`);
      expect(label).toMatchObject({
        verb: "label",
        kind: "overlay",
        args: { x: 180, y: 240, text: "Target", color: canonical },
      });
    },
  );

  it("treats trailing bare color token on circle CX CY R [SEGMENTS] [COLOR] as overlay color", () => {
    const bareRed = parseLiveCommand("circle 400 420 60 red");
    expect(bareRed).toMatchObject({
      verb: "circle",
      kind: "overlay",
      args: { cx: 400, cy: 420, r: 60, color: "coral" },
    });
    expect(bareRed?.args.segments).toBeUndefined();
    expect(isLiveSpeculativeSafe(bareRed!)).toBe(true);

    const withSegmentsAndBlue = parseLiveCommand("circle 400 420 60 32 blue");
    expect(withSegmentsAndBlue).toMatchObject({
      verb: "circle",
      kind: "overlay",
      args: { cx: 400, cy: 420, r: 60, segments: 32, color: "sky" },
    });

    const canonicalMint = parseLiveCommand("circle 320 240 45 mint");
    expect(canonicalMint).toMatchObject({
      verb: "circle",
      kind: "overlay",
      args: { cx: 320, cy: 240, r: 45, color: "mint" },
    });

    const guiCircle = parseLiveCommand("circle 400 420 60");
    expect(guiCircle).toMatchObject({
      verb: "circle",
      kind: "gui",
      args: { cx: 400, cy: 420, r: 60 },
    });
    expect(isLiveSpeculativeSafe(guiCircle!)).toBe(false);

    const invalidTrailing = parseLiveLine("circle 400 420 60 bogus_token");
    expect(invalidTrailing).toMatchObject({
      type: "error",
      error: { reason: "invalid_segments" },
    });
  });

  it("treats trailing bare color token on ellipse CX CY RX RY [ANGLE] [COLOR] as overlay color", () => {
    const bareGreen = parseLiveCommand("ellipse 400 420 80 50 green");
    expect(bareGreen).toMatchObject({
      verb: "ellipse",
      kind: "overlay",
      args: { cx: 400, cy: 420, rx: 80, ry: 50, color: "mint" },
    });
    expect(bareGreen?.args.angle).toBeUndefined();
    expect(isLiveSpeculativeSafe(bareGreen!)).toBe(true);

    const withAngleAndPurple = parseLiveCommand(
      "ellipse 400 420 80 50 30 purple",
    );
    expect(withAngleAndPurple).toMatchObject({
      verb: "ellipse",
      kind: "overlay",
      args: { cx: 400, cy: 420, rx: 80, ry: 50, angle: 30, color: "violet" },
    });

    const guiEllipse = parseLiveCommand("ellipse 400 420 80 50");
    expect(guiEllipse).toMatchObject({
      verb: "ellipse",
      kind: "gui",
      args: { cx: 400, cy: 420, rx: 80, ry: 50 },
    });
    expect(isLiveSpeculativeSafe(guiEllipse!)).toBe(false);

    const invalidTrailing = parseLiveLine("ellipse 400 420 80 50 bogus_token");
    expect(invalidTrailing).toMatchObject({
      type: "error",
      error: { reason: "invalid_angle" },
    });
  });
});

describe("live grammar normalization (inline comments, DSML, prose noise, fractional coords, aliases)", () => {
  it("strips inline # comments outside quotes while preserving #RRGGBB hex colors", () => {
    expect(parseLiveCommand("click 500 300 # click red button")).toMatchObject({
      verb: "click",
      args: { x: 500, y: 300, button: "left" },
    });
    expect(parseLiveCommand("wait 400 # pause for animation")).toMatchObject({
      verb: "wait",
      args: { ms: 400 },
    });
    expect(
      parseLiveCommand('say "Channel #1 ready" # trailing note'),
    ).toMatchObject({
      verb: "say",
      args: { text: "Channel #1 ready" },
    });
    expect(
      parseLiveCommand("pen 10 20 110 120 color=#ff00aa # arrow"),
    ).toMatchObject({
      verb: "pen",
      kind: "overlay",
      args: { points: [10, 20, 110, 120], color: "#ff00aa" },
    });
  });

  it("parses inline and multi-line DSML invoke blocks cleanly without parse errors", () => {
    const inline = parseLiveText(
      '<｜DSML｜invoke name="click"> 420 260</｜DSML｜invoke>\n',
    );
    expect(inline.errors).toHaveLength(0);
    expect(inline.commands).toHaveLength(1);
    expect(inline.commands[0]).toMatchObject({
      verb: "click",
      args: { x: 420, y: 260 },
    });

    const multiline = parseLiveText(
      [
        "<｜DSML｜function_calls>",
        '<｜DSML｜invoke name="drag">',
        '<｜DSML｜parameter name="x1">100</｜DSML｜parameter>',
        '<｜DSML｜parameter name="y1">200</｜DSML｜parameter>',
        '<｜DSML｜parameter name="x2">400</｜DSML｜parameter>',
        '<｜DSML｜parameter name="y2">500</｜DSML｜parameter>',
        "</｜DSML｜invoke>",
        "</｜DSML｜function_calls>",
      ].join("\n"),
    );
    expect(multiline.errors).toHaveLength(0);
    expect(multiline.commands).toHaveLength(1);
    expect(multiline.commands[0]).toMatchObject({
      verb: "drag",
      args: { x1: 100, y1: 200, x2: 400, y2: 500 },
    });
  });

  it("normalizes fractional 0..1 coordinates onto the 0..1000 grid", () => {
    expect(parseLiveCommand("click 0.52 0.38")).toMatchObject({
      verb: "click",
      args: { x: 520, y: 380, button: "left" },
    });
    expect(parseLiveCommand("drag 0.1 0.2 0.85 0.9")).toMatchObject({
      verb: "drag",
      args: { x1: 100, y1: 200, x2: 850, y2: 900 },
    });
    expect(parseLiveCommand('label 0.5 0.25 "Here"')).toMatchObject({
      verb: "label",
      args: { x: 500, y: 250, text: "Here" },
    });
  });

  it("handles prose noise, function-call style, JSON action objects, and verb aliases with zero errors", () => {
    const parsed = parseLiveText(
      [
        "Thought: let me click the target",
        "观察到红色按钮，准备点击。",
        "---",
        "> Action: tap(510, 320)",
        "**hover 600 400**",
        'reply "On it"',
        '{"verb": "click", "x": 120, "y": 340}',
        "draw M 10 20 -> L 110 120 color=blue",
        "clear_ink",
        "finish \"all done\"",
      ].join("\n"),
    );
    expect(parsed.errors).toHaveLength(0);
    expect(parsed.commands.map((c) => c.verb)).toEqual([
      "click",
      "move",
      "say",
      "click",
      "pen",
      "clear",
      "done",
    ]);
    expect(parsed.commands[0]?.args).toMatchObject({ x: 510, y: 320 });
    expect(parsed.commands[3]?.args).toMatchObject({ x: 120, y: 340 });
    expect(parsed.commands[4]?.args).toMatchObject({
      points: [10, 20, 110, 120],
      color: "sky",
    });
  });
});
