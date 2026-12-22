import type { ParsedCommand } from "../parser/line-parser.js";

export interface KeyHold {
  readonly key: string;
  readonly ms: number;
}

// Only a final, explicit hold with a known duration can be timed locally.
// Never infer a key, a duration, modifiers or movement from the screenshot.
export function requestedKeyHold(request: string): KeyHold | undefined {
  if (
    request.length > 320 ||
    /(?:\u4e0d\u8981|\u4e0d\u5fc5|\u522b|\u65e0\u9700|\u4e0d\u5f97|\bnot\b|n't\b|never|until|\u76f4\u5230|\u91cd\u590d|twice|repeat|[+])/iu.test(
      request,
    )
  )
    return;
  const task = request
    .trim()
    .toLowerCase()
    .replace(
      /(\u6309\u4f4f|\u957f\u6309)\s*\u5411(?=[\u5de6\u53f3\u4e0a\u4e0b])/u,
      "$1",
    )
    .replace(
      /[，,。]\s*\u53ea(?:\u79fb\u52a8|\u6309)(?:\u8fd9)?\u4e00\u6b21[。.!！]?$/u,
      "",
    );
  if (task.match(/\u6309\u4f4f|\u957f\u6309|\bhold\b/gu)?.length !== 1) return;
  const match =
    /(?:^|[，,。;；]\s*|\u7136\u540e|\u63a5\u7740)(?:\u8bf7)?(?:\u6309\u4f4f|\u957f\u6309)\s*(\u7a7a\u683c|\u4e0a|\u4e0b|\u5de6|\u53f3|space|[a-z0-9])\s*(?:\u65b9\u5411)?\u952e?\s*([\u534a\u4e00\u4e8c\u4e24\u4e09\u56db\u4e94\u516d\u4e03\u516b\u4e5d\u5341]|\d{1,5}(?:\.\d{1,3})?)\s*(\u6beb\u79d2|\u79d2)(?:\u949f)?(?:[，, ]*(?:\u518d|\u540e|\u7136\u540e)?(?:\u677e\u5f00|\u91ca\u653e))?[。.!！]?$/u.exec(
      task,
    ) ??
    /(?:^|[,;]\s*|\b(?:and|then)\s+)(?:please )?hold (?:down )?(?:the )?(space(?: ?bar)?|up|down|left|right|[a-z0-9])(?: key)? (?:for )?(half(?: a)?|one|two|\d{1,5}(?:\.\d{1,3})?)\s*(milliseconds?|ms|seconds?|s)(?:,? (?:then |and )?release(?: it)?)?[.!]?$/u.exec(
      task,
    );
  if (!match) return;
  const names: Record<string, string> = {
    "\u7a7a\u683c": "space",
    "\u4e0a": "up",
    "\u4e0b": "down",
    "\u5de6": "left",
    "\u53f3": "right",
    spacebar: "space",
    "space bar": "space",
  };
  const raw = match[1]!;
  const n = match[2]!;
  const unit = match[3]!;
  const words: Record<string, number> = {
    "\u534a": 0.5,
    half: 0.5,
    "half a": 0.5,
    one: 1,
    two: 2,
    "\u4e24": 2,
  };
  const number =
    "\u96f6\u4e00\u4e8c\u4e09\u56db\u4e94\u516d\u4e03\u516b\u4e5d\u5341".indexOf(
      n,
    );
  const value = words[n] ?? (number > 0 ? number : Number(n));
  const ms = Math.round(value * (/^m|\u6beb/u.test(unit) ? 1 : 1000));
  if (!Number.isFinite(ms) || ms < 1 || ms > 10_000) return;
  return { key: names[raw] ?? raw, ms };
}

export function timeKeyCommand(
  cmd: ParsedCommand,
  hold: KeyHold,
): ParsedCommand | undefined {
  if (
    (cmd.verb !== "hold" && cmd.verb !== "press") ||
    cmd.elementIndex !== undefined ||
    cmd.keys?.length !== 1 ||
    cmd.keys[0] !== hold.key ||
    cmd.args.length !== 1
  )
    return;
  // Reclassify a proposed tap before the normal safety check. The wait
  // extends the receipt deadline but never extends the turn deadline.
  return {
    ...cmd,
    line: "hold " + hold.key,
    verb: "hold",
    args: [hold.key, hold.ms],
    waitMs: hold.ms,
  };
}
