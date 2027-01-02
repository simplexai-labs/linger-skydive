import { describe, expect, it } from "vitest";
import { isExplicitRepeatRequest } from "./cycle.js";
import {
  createLiveGrammarParser,
  isLiveSpeculativeSafe,
  isProtectedInstantAppTarget,
  matchInstantLiveClear,
  matchInstantPartialPrep,
  matchStandaloneInstantCommand,
  movementPair,
  parseLiveCommand,
  parseLiveLine,
  parseLiveText,
  resolveLiveColorName,
  type LiveColorName,
} from "./grammar.js";
import {
  SLOW_TOOLS_DESCRIPTION,
  buildLiveSystemPrompt,
  fastContinuationTurn,
} from "./prompts.js";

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
      parseLiveCommand(
        "wait 2500# state: L2 demo playing, 3rd dot lit, waiting for 7th note",
      ),
    ).toMatchObject({
      verb: "wait",
      args: { ms: 2500 },
    });
    expect(
      parseLiveCommand("wait 2000# state: loading robot arm for L1"),
    ).toMatchObject({
      verb: "wait",
      args: { ms: 2000 },
    });
    expect(parseLiveCommand("wait 1.5s# waiting for transition")).toMatchObject({
      verb: "wait",
      args: { ms: 1500 },
    });
    expect(parseLiveCommand("wait 500 ms # spaced unit")).toMatchObject({
      verb: "wait",
      args: { ms: 500 },
    });
    const waitNoteWithAction = parseLiveText(
      "wait 2500# state: waiting | click 10 20\n",
    );
    expect(waitNoteWithAction.errors).toEqual([]);
    expect(waitNoteWithAction.commands).toMatchObject([
      { verb: "wait", args: { ms: 2500 } },
    ]);
    const waitStreamParser = createLiveGrammarParser();
    const waitStreamOut = [
      ...waitStreamParser.feed("wait 250"),
      ...waitStreamParser.feed("0# state: "),
      ...waitStreamParser.feed("waiting\n"),
      ...waitStreamParser.flush(),
    ];
    expect(waitStreamParser.drainErrors()).toEqual([]);
    expect(waitStreamOut).toMatchObject([{ verb: "wait", args: { ms: 2500 } }]);
    for (const invalidWait of [
      "wait 2500#state",
      "wait 2500 click 10 20",
      "wait 2500 500",
      "wait 2500 foo",
      "wait 2500 ms=100",
    ]) {
      expect(parseLiveLine(invalidWait), invalidWait).toMatchObject({
        type: "error",
        error: { reason: "invalid_ms" },
      });
    }
    expect(parseLiveCommand('say "2500# state: literal"')).toMatchObject({
      verb: "say",
      args: { text: "2500# state: literal" },
    });
    expect(parseLiveCommand('type "2500# state: literal"')).toMatchObject({
      verb: "type",
      args: { text: "2500# state: literal" },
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
        'finish "all done"',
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

  it("routes circle/ellipse with width= or ttl= to overlay (A-06), supports key=value coords, directional scroll, single quotes, and 71742ef target-aware instant prep", () => {
    // A-06: circle/ellipse with width=5px or ttl=1200ms (even without color=) routes to overlay, never OS drag.
    const widthCircle = parseLiveCommand("circle 400 420 60 width=5px");
    expect(widthCircle).toMatchObject({
      verb: "circle",
      kind: "overlay",
      args: { cx: 400, cy: 420, r: 60, width: 5, color: "coral" },
    });
    const ttlEllipse = parseLiveCommand("ellipse 400 420 80 50 ttl=1200ms");
    expect(ttlEllipse).toMatchObject({
      verb: "ellipse",
      kind: "overlay",
      args: { cx: 400, cy: 420, rx: 80, ry: 50, ttlMs: 1200, color: "coral" },
    });

    // Named key=value coordinate fallback & semicolon/fullwidth-comma separators
    expect(parseLiveCommand("click x=510 y=320 button=right")).toMatchObject({
      verb: "click",
      args: { x: 510, y: 320, button: "right" },
    });
    expect(parseLiveCommand("drag x1=10 y1=20 x2=300 y2=400")).toMatchObject({
      verb: "drag",
      args: { x1: 10, y1: 20, x2: 300, y2: 400 },
    });
    expect(parseLiveCommand("wait ms=450")).toMatchObject({
      verb: "wait",
      args: { ms: 450 },
    });
    expect(parseLiveCommand('label 100，200 "Target"')).toMatchObject({
      verb: "label",
      args: { x: 100, y: 200, text: "Target" },
    });
    expect(parseLiveCommand("scroll 500 400 down 320")).toMatchObject({
      verb: "scroll",
      args: { x: 500, y: 400, dx: 0, dy: 320 },
    });
    expect(parseLiveCommand("open_app 'Safari'")).toMatchObject({
      verb: "open_app",
      args: { app: "Safari" },
    });
    expect(parseLiveCommand("say It's ready now")).toMatchObject({
      verb: "say",
      args: { text: "It's ready now" },
    });

    // 71742ef natural-language clear + target-aware instant partial prep
    expect(matchInstantLiveClear("请帮我清除屏幕上的画")?.verb).toBe("clear");
    expect(matchInstantLiveClear("clear the overlay!")?.verb).toBe("clear");
    expect(matchInstantLiveClear("delete all files")).toBeUndefined();

    expect(matchInstantPartialPrep("打开画板")?.args.app).toBe("Freeform");
    expect(matchInstantPartialPrep("打开画板", "windows")?.args.app).toBe(
      "Paint",
    );
    expect(matchInstantPartialPrep("打开记事本", "windows")?.args.app).toBe(
      "Notepad",
    );
    expect(matchInstantPartialPrep("打开访达", "windows")?.args.app).toBe(
      "Explorer",
    );
    expect(matchInstantPartialPrep("打开访达", "linux")?.args.app).toBe(
      "Files",
    );
    expect(
      matchInstantPartialPrep("打开 Safari 再打开微信", "windows")?.args.app,
    ).toBe("WeChat");
    expect(matchInstantPartialPrep("打开QQ", "android")?.args.app).toBe("QQ");
    expect(matchInstantPartialPrep("打开QQ音乐", "android")).toBeUndefined();
    expect(
      matchInstantPartialPrep("帮我关闭浏览器并删除邮件", "macos"),
    ).toBeUndefined();
  });

  it("recognizes orthogonal and directional+space movement pairs and rejects placeholder hold_key tokens", () => {
    expect(movementPair("D+w")).toEqual(["d", "w"]);
    expect(movementPair("up+left")).toEqual(["up", "left"]);
    expect(movementPair("ArrowRight+ArrowUp")).toEqual(["right", "up"]);
    expect(movementPair("ArrowLeft+ArrowDown")).toEqual(["left", "down"]);
    expect(movementPair("right+space")).toEqual(["right", "space"]);
    expect(movementPair("d+space")).toEqual(["d", "space"]);
    expect(movementPair("space+left")).toEqual(["space", "left"]);
    expect(parseLiveCommand("hold_key ArrowRight+ArrowUp 300")?.args).toMatchObject({
      key: "right+up",
      ms: 300,
    });
    expect(parseLiveCommand("hold_key ArrowRight+Space 260")?.args).toMatchObject({
      key: "right+space",
      ms: 260,
    });
    for (const key of [
      "d+d",
      "a+d",
      "up+down",
      "space+space",
      "cmd+w",
      "cmd+space",
      "w+left",
      "a+shift+w",
      "d+w+",
    ]) {
      expect(movementPair(key)).toBeUndefined();
    }
    for (const bad of [
      "hold_key KEY 300",
      "hold_key KEY+KEY 500",
      "hold_key K1+K2 300",
      "press KEY 300",
      "press K1+K2 300",
      "key_down KEY 300",
      "key_down NAME",
    ]) {
      const parser = createLiveGrammarParser();
      expect(parser.feed(`${bad}\n`)).toEqual([]);
      expect(parser.drainErrors?.()).toMatchObject([
        { reason: "placeholder_key" },
      ]);
    }
  });

  it("normalizes quoted whitespace and Chinese key aliases to space/enter across press, hotkey, hold_key, key_down, key_up, JSON, and DSML (B2/C1/E1)", () => {
    expect(parseLiveCommand('press " "')).toMatchObject({
      verb: "press",
      args: { key: "space" },
    });
    expect(parseLiveCommand("press ' '")).toMatchObject({
      verb: "press",
      args: { key: "space" },
    });
    expect(parseLiveCommand('press key=" "')).toMatchObject({
      verb: "press",
      args: { key: "space" },
    });
    expect(parseLiveCommand("press 空格")).toMatchObject({
      verb: "press",
      args: { key: "space" },
    });
    expect(parseLiveCommand("press spacebar")).toMatchObject({
      verb: "press",
      args: { key: "space" },
    });
    expect(parseLiveCommand("press 回车")).toMatchObject({
      verb: "press",
      args: { key: "enter" },
    });
    expect(parseLiveCommand('press " " 250')).toMatchObject({
      verb: "hold_key",
      args: { key: "space", ms: 250 },
    });
    expect(parseLiveCommand('hold_key " " 300')).toMatchObject({
      verb: "hold_key",
      args: { key: "space", ms: 300 },
    });
    expect(parseLiveCommand('key_down " "')).toMatchObject({
      verb: "key_down",
      args: { key: "space" },
    });
    expect(parseLiveCommand('key_up " "')).toMatchObject({
      verb: "key_up",
      args: { key: "space" },
    });
    expect(parseLiveCommand('hotkey cmd+" "')).toMatchObject({
      verb: "hotkey",
      args: { keys: "cmd+space" },
    });
    expect(parseLiveCommand('{"verb": "press", "key": " "}')).toMatchObject({
      verb: "press",
      args: { key: "space" },
    });
    const dsmlSpace = parseLiveText(
      '<｜DSML｜invoke name="press">\n<｜DSML｜parameter name="key"> </｜DSML｜parameter>\n</｜DSML｜invoke>\n',
    );
    expect(dsmlSpace.errors).toHaveLength(0);
    expect(dsmlSpace.commands[0]).toMatchObject({
      verb: "press",
      args: { key: "space" },
    });
  });

  it("matches standalone single-intent open/clear utterances while rejecting compound multi-step instructions", () => {
    expect(matchStandaloneInstantCommand("打开计算器", "macos")).toMatchObject({
      verb: "open_app",
      args: { app: "Calculator" },
    });
    expect(
      matchStandaloneInstantCommand("嗯，帮我把计算器打开吧！", "macos"),
    ).toMatchObject({
      verb: "open_app",
      args: { app: "Calculator" },
    });
    expect(
      matchStandaloneInstantCommand("Please open Safari.", "macos"),
    ).toMatchObject({
      verb: "open_app",
      args: { app: "Safari" },
    });
    expect(matchStandaloneInstantCommand("打开 B站", "macos")).toMatchObject({
      verb: "open_url",
      args: { url: "https://www.bilibili.com" },
    });
    expect(
      matchStandaloneInstantCommand("open https://linear.app", "windows"),
    ).toMatchObject({
      verb: "open_url",
      args: { url: "https://linear.app" },
    });

    // Compound multi-step utterances MUST never match as standalone instant commands.
    expect(
      matchStandaloneInstantCommand("打开计算器算 55+55", "macos"),
    ).toBeUndefined();
    expect(
      matchStandaloneInstantCommand("打开计算器帮我算一下 12+34", "macos"),
    ).toBeUndefined();
    expect(
      matchStandaloneInstantCommand("打开浏览器搜索今天的天气", "macos"),
    ).toBeUndefined();
    expect(
      matchStandaloneInstantCommand(
        "Open Calculator and compute 55+55",
        "macos",
      ),
    ).toBeUndefined();
    expect(
      matchStandaloneInstantCommand("打开系统设置", "macos"),
    ).toBeUndefined();
  });

  it("parses ttl>=100 as milliseconds, preserves # in unquoted string verbs and 2-apostrophe contractions, and supports box/arrow overlays, stepLine burst, roi_zoom, and repeat tightening", () => {
    // 1. parseTtlMs: bare <100 -> seconds, >=100 -> ms
    expect(parseLiveCommand("pen 10 20 30 40 ttl=3")?.args.ttlMs).toBe(3000);
    expect(parseLiveCommand("pen 10 20 30 40 ttl=3000")?.args.ttlMs).toBe(3000);
    expect(parseLiveCommand("pen 10 20 30 40 ttl=4500")?.args.ttlMs).toBe(4500);
    expect(parseLiveCommand("pen 10 20 30 40 ttl=120s")?.args.ttlMs).toBe(
      120_000,
    );

    // 2. stripInlineComment & 2-apostrophe contractions
    expect(parseLiveCommand("type C# item #2")).toMatchObject({
      verb: "type",
      args: { text: "C# item #2" },
    });
    expect(parseLiveCommand("say Step #1 done")).toMatchObject({
      verb: "say",
      args: { text: "Step #1 done" },
    });
    expect(parseLiveCommand("type 'hello # world' # comment")).toMatchObject({
      verb: "type",
      args: { text: "hello # world" },
    });
    expect(parseLiveCommand("say Don't say can't")).toMatchObject({
      verb: "say",
      args: { text: "Don't say can't" },
    });
    expect(parseLiveCommand("say 'Don't worry'")).toMatchObject({
      verb: "say",
      args: { text: "Don't worry" },
    });

    // 3. box (X Y W H) and arrow (X1 Y1 X2 Y2) overlay commands
    const boxCmd = parseLiveCommand(
      "box 120 200 300 140 color=sky width=4 ttl=3000",
    );
    expect(boxCmd).toMatchObject({
      verb: "box",
      kind: "overlay",
      args: { x: 120, y: 200, w: 300, h: 140, color: "sky", width: 4, ttlMs: 3000 },
    });
    expect(isLiveSpeculativeSafe(boxCmd!)).toBe(true);
    expect(parseLiveCommand("rect 0.1 0.2 0.3 0.4 red")).toMatchObject({
      verb: "box",
      kind: "overlay",
      args: { x: 100, y: 200, w: 300, h: 400, color: "coral" },
    });

    const arrowCmd = parseLiveCommand(
      "arrow 100 150 420 380 color=amber width=3 ttl=4",
    );
    expect(arrowCmd).toMatchObject({
      verb: "arrow",
      kind: "overlay",
      args: {
        x1: 100,
        y1: 150,
        x2: 420,
        y2: 380,
        color: "amber",
        width: 3,
        ttlMs: 4000,
      },
    });
    expect(isLiveSpeculativeSafe(arrowCmd!)).toBe(true);

    // 4. stepLine burst rendering & SLOW_TOOLS_DESCRIPTION roi_zoom
    const contText = fastContinuationTurn({
      ts: 1_700_000_000_000,
      goal: "Click Save",
      frame: { seq: 5, width: 1280, height: 720 },
      step: 3,
      maxSteps: 36,
      burst: 2,
      maxBurst: 12,
      previous: [],
    });
    expect(contText).toContain("Step: 3/36 (fast 2/12)");
    expect(SLOW_TOOLS_DESCRIPTION).toContain("roi_zoom X Y W H");

    // 5. Tightened isExplicitRepeatRequest
    expect(isExplicitRepeatRequest("点一下")).toBe(false);
    expect(isExplicitRepeatRequest("看一下")).toBe(false);
    expect(isExplicitRepeatRequest("往下一格")).toBe(false);
    expect(isExplicitRepeatRequest("最近3次构建")).toBe(false);
    expect(isExplicitRepeatRequest("前两次提交")).toBe(false);
    expect(isExplicitRepeatRequest("第3次构建")).toBe(false);

    expect(isExplicitRepeatRequest("再点一次")).toBe(true);
    expect(isExplicitRepeatRequest("重复")).toBe(true);
    expect(isExplicitRepeatRequest("连续点击")).toBe(true);
    expect(isExplicitRepeatRequest("一直点")).toBe(true);
    expect(isExplicitRepeatRequest("点两下")).toBe(true);
    expect(isExplicitRepeatRequest("点3次")).toBe(true);
    expect(isExplicitRepeatRequest("click twice")).toBe(true);
    expect(isExplicitRepeatRequest("tap 4 times")).toBe(true);
  });

  it("strips # inline comments on open_url (preserving #anchor), open_app, and caption, preserves leading decade apostrophes, maps label= on box/arrow, and enforces unified protected-app blocklist", () => {
    expect(
      parseLiveCommand("open_url https://example.com/page#anchor # open docs"),
    ).toMatchObject({
      verb: "open_url",
      kind: "gui",
      args: { url: "https://example.com/page#anchor" },
    });
    expect(parseLiveCommand("open_app Calculator # launch")).toMatchObject({
      verb: "open_app",
      kind: "gui",
      args: { app: "Calculator" },
    });
    expect(
      parseLiveCommand("caption Step 1 ttl=3000 # note"),
    ).toMatchObject({
      verb: "caption",
      kind: "overlay",
      args: { text: "Step 1", ttlMs: 3000 },
    });

    expect(
      parseLiveCommand("say '90s music and '80s hits"),
    ).toMatchObject({
      verb: "say",
      args: { text: "'90s music and '80s hits" },
    });
    expect(parseLiveCommand("say 'Don't say can't'")).toMatchObject({
      verb: "say",
      args: { text: "Don't say can't" },
    });

    expect(
      parseLiveCommand('box 100 150 240 80 label="Save" color=mint'),
    ).toMatchObject({
      verb: "box",
      kind: "overlay",
      args: { x: 100, y: 150, w: 240, h: 80, text: "Save", color: "mint" },
    });
    expect(
      parseLiveCommand('arrow 100 150 320 260 label="Here" color=sky'),
    ).toMatchObject({
      verb: "arrow",
      kind: "overlay",
      args: { x1: 100, y1: 150, x2: 320, y2: 260, text: "Here", color: "sky" },
    });

    // Unified protected-app blocklist across INSTANT_APPS_BY_TARGET & matchStandaloneInstantCommand
    for (const targetOs of ["macos", "windows", "linux", "android"] as const) {
      expect(matchInstantPartialPrep("打开系统设置", targetOs)).toBeUndefined();
      expect(matchInstantPartialPrep("open settings", targetOs)).toBeUndefined();
    }
    for (const protectedApp of [
      "settings",
      "Windows Settings",
      "System Settings.app",
      "System Preferences",
      "设置",
      "系统设置",
      "系统偏好设置",
      "Control Panel",
      "控制面板",
      "Keychain Access.app",
      "钥匙串访问",
      "Passwords",
      "密码",
      "1Password.exe",
      "1Password 7",
      "Bitwarden.exe",
      "KeePass",
      "KeePassXC.app",
      "LastPass",
      "Dashlane",
      "WindowsSecurity",
      "SecHealthUI.exe",
      "regedit.exe",
      "Registry Editor",
      "注册表编辑器",
      "powershell.exe",
      "pwsh.exe",
      "cmd.exe",
      "taskmgr.exe",
      "Task Manager",
      "任务管理器",
      "Activity Monitor.app",
      "活动监视器",
      "com.apple.keychainaccess",
    ]) {
      expect(isProtectedInstantAppTarget(protectedApp)).toBe(true);
      expect(
        matchStandaloneInstantCommand(`open_app "${protectedApp}"`, "windows"),
      ).toBeUndefined();
    }
    expect(isProtectedInstantAppTarget("Calculator")).toBe(false);
  });

  it("splits inline quoted say/done forms without corrupting quoted literals or prose", () => {
    const prompt = buildLiveSystemPrompt({ os: "macos" });
    const footer = fastContinuationTurn({
      ts: 0,
      frame: undefined,
      step: 2,
      maxSteps: 3,
      goal: "Describe the button",
      burst: 1,
      maxBurst: 2,
      previous: [],
    });
    expect(prompt).toContain('answer "…"');
    expect(prompt).toContain('ask "…"');
    expect(prompt).toContain('refuse "brief factual reason"');
    expect(footer).toContain('close in ONE line without done via answer "…"');
    expect(footer).not.toContain('say "…" followed by done');

    for (const [line, expectedText, expectedSummary] of [
      [
        'say "Which specific page would you like?" followed by done "asked for clarification"',
        "Which specific page would you like?",
        "asked for clarification",
      ],
      [
        'say "The video is only 3:55 long." followed by done "exceeds duration"',
        "The video is only 3:55 long.",
        "exceeds duration",
      ],
      [
        'say "Command + Option + C." done "answered"',
        "Command + Option + C.",
        "answered",
      ],
      [
        'say "I\'m done looking." done "Located section"',
        "I'm done looking.",
        "Located section",
      ],
      [
        'say "Done." followed by done "answered" # note',
        "Done.",
        "answered",
      ],
      ['say "Answered." followed by done', "Answered.", undefined],
      ['say "Answered." done', "Answered.", undefined],
    ] as const) {
      const parsed = parseLiveText(`${line}\n`);
      expect(parsed.errors, line).toEqual([]);
      expect(parsed.commands, line).toHaveLength(2);
      expect(parsed.commands[0], line).toMatchObject({
        verb: "say",
        kind: "reply",
        args: { text: expectedText },
      });
      expect(parsed.commands[1], line).toMatchObject({
        verb: "done",
        kind: "control",
        args:
          expectedSummary === undefined ? {} : { summary: expectedSummary },
      });
    }

    expect(
      parseLiveCommand('say "The label says followed by done"'),
    ).toMatchObject({
      verb: "say",
      args: { text: "The label says followed by done" },
    });
    expect(
      parseLiveText('say "Wait here" followed by done later\n').commands,
    ).toHaveLength(1);
    expect(
      parseLiveText('say "Wait here" done later\n').commands,
    ).toHaveLength(1);
    expect(
      parseLiveText('say "Wait here" followed by click 10 20\n').commands,
    ).toHaveLength(1);
    expect(
      parseLiveText('say "Wait here" done "ok" extra\n').commands,
    ).toHaveLength(1);
  });
});
