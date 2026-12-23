import { describe, expect, it } from "vitest";
import {
  isLiveSpeculativeSafe,
  parseLiveCommand,
  parseLiveLine,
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
