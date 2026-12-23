import type {
  MultiDisplayComposition,
  ResolvedCoordinateSpace,
} from "../display/composition.js";
import type { ParsedCommand } from "../parser/line-parser.js";
import type {
  AxElementEntry,
  AxElementsData,
  VisualLabel,
} from "../protocol/types.js";
import { isPressTarget } from "../display/composition.js";
import {
  isControlActivation,
  normalizeShortcutCombo,
} from "../safety/safety-gate.js";

const submission =
  /\b(?:save|submit|send|publish|checkout|pay|purchase|place order)\b|\u4fdd\u5b58|\u63d0\u4ea4|\u53d1\u9001|\u53d1\u5e03|\u652f\u4ed8|\u4ed8\u6b3e|\u4e0b\u5355/iu;

export interface Activation {
  readonly app?: string;
  readonly pid?: number;
  readonly x: number;
  readonly y: number;
  readonly label?: string;
  readonly role?: string;
  readonly identifier?: string;
}

// A page, a wheel notch, an open-ended search or a multi-step request
// does not describe a single pixel displacement. Only accept whole clauses.
export function requestedPixelScroll(text: string) {
  if (text.length > 200) return;
  const line = text.trim().toLowerCase();
  const match =
    /^(?:please\s+)?(?:only\s+)?scroll\s+(?<direction>up|down|left|right)\s+(?:by\s+)?(?:exactly\s+)?(?<amount>[1-9]\d{0,3})\s*(?:px|pixels?)(?:\s+(?:only\s+)?(?:in|inside|within|on)\s+(?:the\s+)?(?:(?:left|right|main|active|current)\s+)?(?:scroll(?:able|ing)?\s+)?(?:area|region|list|window|panel|page|document|pane|sidebar))?[.!]?$/u.exec(
      line,
    ) ??
    /^(?:\u8bf7)?(?:\u53ea|\u4ec5)?(?:\u5728(?:\u5de6\u4fa7|\u53f3\u4fa7|\u5f53\u524d|\u4e3b)?(?:\u6eda\u52a8)?(?:\u533a\u57df|\u533a|\u7a97\u53e3|\u4fa7\u680f|\u7a97\u683c|\u9762\u677f|\u5217\u8868|\u9875\u9762|\u7f51\u9875|\u6587\u6863)(?:\u5185|\u91cc)?[,\uff0c]?\s*)?(?:\u5411|\u5f80)(?<direction>[\u4e0a\u4e0b\u5de6\u53f3])\u6eda\u52a8\s*(?<amount>[1-9]\d{0,3})\s*(?:\u50cf\u7d20|px)[.\u3002!\uff01]?$/u.exec(
      line,
    );
  if (!match?.groups) return;
  const { direction, amount } = match.groups;
  const distance = Number(amount);
  if (distance > 5000) return;
  const dx =
    direction === "left" || direction === "\u5de6"
      ? -distance
      : direction === "right" || direction === "\u53f3"
        ? distance
        : 0;
  const dy = dx
    ? 0
    : direction === "up" || direction === "\u4e0a"
      ? -distance
      : distance;
  return { dx, dy };
}

// Limit a stand-alone, explicitly single drag. Counts on other verbs
// (e.g. click once, then drag) do not specify the number of drops.
export function requestsSingleDrag(text: string): boolean {
  if (text.length > 200) return false;
  const phrase = text.replace(quotedTarget, "#");
  return (
    !/(?:\b(?:twice|each|times|repeat|click|type|press|scroll|until|again)\b|\u70b9\u51fb|\u6eda\u52a8|\u518d\u62d6|\u6bcf|\u91cd\u590d|\u7136\u540e(?!\u677e)|(?:\u4e24|\u591a|[2-9])\u6b21)/iu.test(
      phrase,
    ) &&
    phrase.match(/\bdrag\b|\u62d6/giu)?.length === 1 &&
    /(?:\bdrag\b[^\n.!?]*\bonce\b|\b(?:one|single) drag\b|\u62d6[^\u3002\n]*\u4e00\u6b21)/iu.test(
      phrase,
    )
  );
}

// A model may reissue a successful one-off click with a few pixels of
// grounding jitter. Only compare desktop points inside this turn. Distinct
// controls, a different app and normal repeated-click tasks remain available.
export function singleActivation(
  request: string,
  command: ParsedCommand,
  observation: { composition: MultiDisplayComposition; ax?: AxElementsData },
  space: ResolvedCoordinateSpace,
): Activation | undefined {
  if (!isControlActivation(command)) return;
  if (command.verb === "click" && command.args.at(-1) !== "left") return;
  const target = targetOf(command, observation, space, "control");
  if (
    activationRequest(request) === "single" ||
    submission.test(target?.label ?? request)
  )
    return target;
}

const textControl = /^AX(?:TextField|TextArea|SearchField|ComboBox)$/;
const quotedTarget = /["\u201c\u300c]([^"\u201d\u300d\n]+)["\u201d\u300d]/u;

// A click or quantity request can include observations about a moving
// control and a final count check. An unknown follow-up may need typing.
// Do not infer a click-only task from its first sentence in that case.
const buttonRequest =
  /^(?:(?:please|can you|could you)\s+)*(?:(?:just |only )?(?:click|tap|single[- ]click)\s+\S|(?:claim|collect)\s+(?:\d+|one|two|three|four|five|six|seven|eight|nine|ten)\b)|^(?:\u8bf7)?(?:\u5e2e\u6211)?(?:\u53ea)?(?:[\u70b9\u5355]\u51fb|(?:\u70b9|\u6309)\s*(?:\u4e00|1)(?:\u6b21|\u4e0b)|(?:\u9886\u53d6?|\u6536\u96c6|\u83b7\u53d6)\s*[\d\u4e00\u4e8c\u4e24\u4e09\u56db\u4e94\u516d\u4e03\u516b\u4e5d\u5341])/iu;
const observation =
  /^(?:please\s+)?(?:check|verify|confirm|count|report|wait|stop|each time|after each|the (?:button|target|control|counter) (?:will|can|may|moves?|changes?))\b|^(?:\u8bf7)?(?:\u6bcf\u6b21|\u786e\u8ba4|\u68c0\u67e5|\u6838\u5bf9|\u7b49\u5f85|\u505c\u6b62|\u6570\u4e00\u4e0b|\u544a\u8bc9\u6211|\u6309\u94ae\u4f1a|\u76ee\u6807\u4f1a)/iu;
const entryCue =
  /\b(?:fill|type|enter|paste|write|set|using|search|input|edit|insert|append|prepend|replace|rename|update|log in|sign in|navigate)\b|[\u586b\u5199\u641c]|\u8f93\u5165|\u7c98\u8d34|\u8bbe\u7f6e|\u8ffd\u52a0|\u63d2\u5165|\u66ff\u6362|\u7f16\u8f91|\u4fee\u6539|\u6539\u4e3a|\u6539\u6210|\u767b\u5f55|\u7f51\u5740/iu;
const clickOnce =
  /\b(?:once|one click|single[- ]click|one time)\b|\u5355\u51fb|(?:\u70b9\u51fb?|\u6309\u4e0b?)\s*(?:\u4e00|1)(?:\u6b21|\u4e0b)|\u70b9\u51fb.+(?<![\p{N}\u4e00\u4e8c\u4e24\u4e09\u56db\u4e94\u516d\u4e03\u516b\u4e5d\u5341\u767e\u5343\u4e07\u96f6])(?:\u4e00|1)(?:\u6b21|\u4e0b)$/iu;
const singleReminder =
  /^(?:(?:please )?(?:just |only )?(?:click |tap )?once|(?:\u8bf7)?(?:\u53ea|\u4ec5|\u5c31)?(?:\u70b9\u51fb?|\u6309\u4e0b?)?(?:\u4e00|1)(?:\u6b21|\u4e0b))$/iu;
const noRepeat =
  /^(?:(?:please )?(?:do not|don't) (?:repeat(?: it| the click)?|click again)|(?:\u8bf7)?(?:\u4e0d\u8981|\u522b)(?:\u91cd\u590d|\u518d\u6b21?)(?:\u70b9\u51fb?|\u64cd\u4f5c)?)$/iu;

/** An explicit single click applies to the whole turn, even after a reflow.
 * A quantity of items, on its own, does not prescribe a click count. */
export function activationRequest(
  request: string,
): "single" | "controls" | undefined {
  if (!request || request.length > 200) return;
  const task = request.trim().replace(quotedTarget, "#");
  if (
    entryCue.test(task) ||
    /\b(?:right|middle)[- ](?:mouse|button|click)\b|\u53f3[\u952e\u51fb]|\u4e2d\u952e/iu.test(
      task,
    )
  )
    return;
  const clauses = task
    .split(
      /[,;:.!?\n\uff0c\u3002\uff1b\uff1a\u3001\uff01\uff1f]|\b(?:and|then)\b|\u7136\u540e|\u63a5\u7740|\u5e76\u4e14|(?<![\u8981\u522b])\u518d|\u5e76/iu,
    )
    .map((part) => part.trim())
    .filter(Boolean);
  const [first, ...more] = clauses;
  if (
    !first ||
    !(
      buttonRequest.test(first) ||
      (singleReminder.test(first) && clickOnce.test(first))
    ) ||
    /\b(?:before|after|with)\b/iu.test(first)
  )
    return;
  // Navigating a single named link remains one click while the page loads.
  const link =
    /(?:\blink(?: in (?:this|the (?:same|current)) (?:window|tab))?|\u94fe\u63a5)$/iu.test(
      first,
    ) &&
    !/\b(?:twice|times|each|every|both)\b|\u4e24\u6b21|\u6bcf\u4e2a|\u5168\u90e8|\u548c|[2-9]\u6b21/iu.test(
      first,
    );
  let single = clickOnce.test(first) || link;
  let otherControls = false;
  for (const part of more) {
    if (singleReminder.test(part) || noRepeat.test(part)) single = true;
    else if (
      link &&
      /^(?:stay in (?:this|the (?:same|current)) (?:window|tab)|\u7559\u5728(?:\u5f53\u524d|\u540c\u4e00)(?:\u7a97\u53e3|\u6807\u7b7e\u9875))$/iu.test(
        part,
      )
    )
      continue;
    else if (buttonRequest.test(part)) otherControls = true;
    else if (!observation.test(part)) return;
  }
  return single && !otherControls ? "single" : "controls";
}

interface Observation {
  composition: MultiDisplayComposition;
  ax?: AxElementsData;
  visualLabels?: readonly VisualLabel[];
}

// Item quantities alone are not click counts. Bound only observed
// one-item controls, never synthesize a click or assume the new total.
export function collectionLimit(request: string) {
  const task = request.trim().replace(quotedTarget, "#").toLowerCase();
  const match =
    /^(?:(?:please|can you|could you)\s+)*(claim|collect)\s+(one|two|three|four|five|six|seven|eight|nine|ten|[1-9]|10)\b/u.exec(
      task,
    ) ??
    /^(?:\u8bf7)?(?:\u5e2e\u6211)?(\u9886\u53d6?|\u6536\u96c6|\u83b7\u53d6)\s*(10|[1-9\u4e00\u4e8c\u4e24\u4e09\u56db\u4e94\u516d\u4e03\u516b\u4e5d\u5341])(?![0-9\u5341])/u.exec(
      task,
    );
  if (
    !match ||
    /\b(?:or|then|another|each of|at least|and (?:collect|claim|tap|click))\b|\u6216|\u6bcf\u79cd|\u81f3\u5c11|\u518d(?:\u9886|\u70b9|\u6536|\u83b7)/u.test(
      task,
    )
  )
    return;
  const count = match[2]!;
  const limit =
    Number(count) ||
    "one two three four five six seven eight nine ten"
      .split(" ")
      .indexOf(count) + 1 ||
    "\u4e00\u4e8c\u4e09\u56db\u4e94\u516d\u4e03\u516b\u4e5d\u5341".indexOf(
      count.replace("\u4e24", "\u4e8c"),
    ) + 1;
  if (limit < 1) return;
  const verb = match[1]!.replace(/^\u9886$/u, "\u9886\u53d6");
  return {
    limit,
    matches(
      cmd: ParsedCommand,
      frame: Observation,
      space: ResolvedCoordinateSpace,
    ) {
      if (!isControlActivation(cmd)) return false;
      const target = targetOf(cmd, frame, space, "control");
      if (target?.role !== "AXButton" || !target.label?.startsWith(verb))
        return false;
      const quantity = target.label.slice(verb.length).trim();
      return /^(?:one\b|1(?![0-9])|\u4e00(?!\u5341))/u.test(quantity);
    },
  };
}

// Constrain an explicit single click only when the observation identifies
// one requested control. Never substitute its location for the model's.
export function singleClickIssue(
  request: string,
  cmd: ParsedCommand,
  frame: Observation,
  space: ResolvedCoordinateSpace,
) {
  if (
    (cmd.verb === "click" && cmd.args.at(-1) !== "left") ||
    ["drag", "menu", "select", "open", "focus"].includes(cmd.verb)
  )
    return "primary_click_required";
  if (!isControlActivation(cmd)) return;
  const quoted = quotedTarget.exec(request)?.[1];
  const phrase = fieldName(quoted ?? request);
  const matches = (text: string) => {
    const name = fieldName(text);
    if (!name) return false;
    if (quoted) return name === phrase;
    return /\p{Script=Han}/u.test(name)
      ? phrase.includes(name)
      : (" " + phrase + " ").includes(" " + name + " ");
  };
  const controls = frame.ax?.elements.filter(
    (e) =>
      (isPressTarget(e) || textControl.test(e.role)) &&
      e.enabled !== false &&
      matches(e.name),
  );
  if (controls && controls.length > 1) return;
  const control = controls?.[0];
  if (control && cmd.elementIndex !== undefined)
    return cmd.elementIndex === control.n
      ? undefined
      : "wrong_activation_target";
  const labels = !control
    ? frame.visualLabels?.filter((e) => matches(e.text))
    : undefined;
  const bounds =
    control?.bounds ?? (labels?.length === 1 ? labels[0]?.bounds : undefined);
  if (!bounds) return;
  const point = cmd.targetPoint
    ? frame.composition.toGlobalPoint(...cmd.targetPoint, space)
    : targetOf(cmd, frame, space, "control");
  const [x, y, w, h] = bounds;
  if (
    !point ||
    point.x < x ||
    point.x >= x + w ||
    point.y < y ||
    point.y >= y + h
  )
    return "wrong_activation_target";
}

function targetOf(
  command: ParsedCommand,
  observation: Observation,
  space: ResolvedCoordinateSpace,
  kind: "entry" | "control" = "entry",
): Activation | undefined {
  const { composition, ax } = observation;
  let element =
    command.elementIndex !== undefined
      ? ax?.elements.find((e) => e.n === command.elementIndex)
      : undefined;
  const pixel = command.targetPoint
    ? composition.toGlobalPoint(...command.targetPoint, space)
    : undefined;
  // During field entry a click anywhere in the same text control has the
  // same destination. Use the tightest matching editable rectangle. Never
  // depend on an AX index staying the same after a new capture.
  if (!element && pixel && command.elementIndex === undefined) {
    let area = Infinity;
    for (const candidate of ax?.elements ?? []) {
      if (!textControl.test(candidate.role) && !isPressTarget(candidate))
        continue;
      const [x, y, w, h] = candidate.bounds;
      if (
        w > 0 &&
        h > 0 &&
        w * h < area &&
        pixel.x >= x &&
        pixel.x < x + w &&
        pixel.y >= y &&
        pixel.y < y + h
      ) {
        area = w * h;
        element = candidate;
      }
    }
  }
  if (kind === "entry") {
    if (
      element?.enabled === false ||
      (element && !textControl.test(element.role)) ||
      (!element && ax?.elements.some((e) => textControl.test(e.role)))
    )
      return;
  }
  const label = element?.name.trim().toLowerCase() || undefined;
  const bounds = element?.bounds;
  const point = bounds
    ? { x: bounds[0] + bounds[2] / 2, y: bounds[1] + bounds[3] / 2 }
    : pixel;
  if (!point) return;
  return {
    x: point.x,
    y: point.y,
    app: ax?.target_bundle_id ?? composition.frontmostBundleId,
    pid: composition.capturePid ?? ax?.target_pid,
    label,
    role: element?.role,
    identifier: element?.ax_identifier,
  };
}

// A search box can accept the same words as an event or reminder title.
// A write receipt alone cannot establish that a new item was created.
export function itemEditorAction(
  cmd: ParsedCommand,
  frame: Observation,
  space: ResolvedCoordinateSpace,
  held: readonly string[],
) {
  if (held.length || (cmd.verb === "click" && cmd.args.at(-1) !== "left"))
    return;
  if (cmd.verb === "press" && cmd.keys?.length) {
    const combo = normalizeShortcutCombo(cmd.keys);
    if (combo === "cmd+n") return "new";
    if (/^(?:enter|return|cmd\+s)$/.test(combo)) return "commit";
  }
  const label =
    cmd.verb === "menu"
      ? cmd.text?.split(/[>/]/u).at(-1)?.trim()
      : isControlActivation(cmd)
        ? targetOf(cmd, frame, space, "control")?.label
        : undefined;
  if (!label) return;
  if (
    /^(?:(?:new|create|add) (?:event|reminder|note)|quick event|(?:\u65b0\u5efa|\u521b\u5efa|\u6dfb\u52a0)(?:\u65e5\u7a0b|\u4e8b\u4ef6|\u63d0\u9192\u4e8b\u9879|\u5907\u5fd8\u5f55))$/iu.test(
      label,
    )
  )
    return "new";
  if (
    /^(?:save|add|create|done|\u4fdd\u5b58|\u6dfb\u52a0|\u521b\u5efa|\u5b8c\u6210)$/iu.test(
      label,
    )
  )
    return "commit";
}

export function sameActivation(
  a: Activation | undefined,
  b: Activation,
): boolean {
  return (
    !!a &&
    a.app === b.app &&
    a.pid === b.pid &&
    (!a.role || !b.role || a.role === b.role) &&
    (!a.identifier || !b.identifier || a.identifier === b.identifier) &&
    (!a.label || !b.label || a.label === b.label) &&
    Math.abs(a.x - b.x) <= 10 &&
    Math.abs(a.y - b.y) <= 10
  );
}

// Only a standalone request to search the web ends at the results page.
// Compound instructions (open a result, scroll, etc.) need another action.
export function requestsWebSearchOnly(request: string): boolean {
  if (request.length > 160) return false;
  const phrase = request
    .trim()
    .replace(quotedTarget, "#")
    .replace(
      /(?:[,\uff0c\u3002]\s*)?(?:(?:and\s+)?wait for (?:the )?results(?: to (?:appear|load))?|\u7b49(?:\u5f85)?(?:\u641c\u7d22)?\u7ed3\u679c(?:\u51fa\u73b0|\u52a0\u8f7d(?:\u5b8c\u6210)?)?)[\u3002.\uff01!]?$/iu,
      "",
    )
    .replace(/[\u3002.\uff01!]$/u, "");
  if (
    /\b(?:and|then|after|click|open|visit|scroll|go to|select|follow|enter|find|read|summarize|tell me|report back)\b|\u544a\u8bc9\u6211|\u56de\u7b54|\u6c47\u62a5|\u8bfb\u51fa|[\uff0c,\u3002\uff1b;\n]|\u7136\u540e|\u518d|\u5e76|\u70b9\u51fb|\u6253\u5f00|\u8fdb\u5165|\u9009\u62e9|\u6eda\u52a8|\u7ffb\u9875|\u627e\u51fa|\u603b\u7ed3|\u9605\u8bfb/iu.test(
      phrase,
    )
  )
    return false;
  return (
    /^(?:(?:please|just)\s+)*search (?:on )?(?:google|bing|the web) for\s+\S.*$/iu.test(
      phrase,
    ) ||
    /^(?:\u8bf7)?(?:\u5e2e\u6211)?(?:\u5728|\u7528|\u4f7f\u7528)(?:\u5f53\u524d)?\s*(?:google|bing|\u8c37\u6b4c|\u5fc5\u5e94|\u767e\u5ea6)(?:\s*(?:\u7a97\u53e3|\u7f51\u9875|\u9875\u9762|\u6d4f\u89c8\u5668))?[\u91cc\u4e2d\u4e0a]?\s*(?:\u641c\u7d22|\u641c\u4e00\u4e0b|\u641c\u4e00\u641c)(?!\u7ed3\u679c|\u6846)\s*\S/iu.test(
      phrase,
    )
  );
}

/** A named destination overrides the implicit insertion point used for
 * dictation. A bare type command cannot establish that destination. */
export function requestsFieldEntry(request: string): boolean {
  return (
    /\b(?:replace|overwrite|change)\b.{0,80}\b(?:field|box|cell|input)\b|\b(?:field|box|cell|input)\b.{0,60}\b(?:replace|overwrite|change)\b/iu.test(
      request,
    ) ||
    /(?:\u6846|\u680f|\u5b57\u6bb5|\u5355\u5143\u683c).{0,30}(?:\u66ff\u6362|\u8986\u76d6|\u6539\u4e3a|\u6539\u6210|\u6362\u6210)|(?:\u66ff\u6362|\u8986\u76d6).{0,40}(?:\u6846|\u680f|\u5b57\u6bb5|\u5355\u5143\u683c)/u.test(
      request,
    ) ||
    /\b(?:fill(?: in| out)?|enter|type|paste|write|put|insert|append|prepend)\b.{0,100}\b(?:field|box|form|cell|input)\b/iu.test(
      request,
    ) ||
    /\b(?:field|box|form|cell|input)\b.{0,40}\b(?:fill|enter|type|paste|write|put|insert|append|prepend)\b/iu.test(
      request,
    ) ||
    /(?:\u6846|\u680f|\u5b57\u6bb5|\u8868\u5355|\u5355\u5143\u683c).{0,12}(?:\u586b|\u8f93\u5165|\u7c98\u8d34|\u5199\u5165|\u8ffd\u52a0|\u63d2\u5165)/u.test(
      request,
    ) ||
    /(?:\u586b\u5199|\u586b\u5165|\u8f93\u5165\u5230|\u7c98\u8d34\u5230).{0,40}(?:\u6846|\u680f|\u5b57\u6bb5|\u8868\u5355|\u5355\u5143\u683c)/u.test(
      request,
    )
  );
}

// Format a single, explicitly dictated digit sequence for the model. Keep
// the original transcription for history, safety decisions and the editor.
// Decline quoted text, ambiguous units and instructions about number style.
export function formatSpokenField(request: string): string {
  const marker = "\u6570\u5b57";
  const parts = request.split(marker);
  if (
    parts.length !== 2 ||
    /["'\u201c\u201d\u300c\u300d]|\u4e2d\u6587|\u6c49\u5b57|\u4e0d\u8981|\u522b\u7528|\u5927\u5199\u6570\u5b57/u.test(
      request,
    )
  )
    return request;
  const match =
    /^\s*([\u3007\u96f6\u4e00\u4e8c\u4e09\u56db\u4e94\u516d\u4e03\u516b\u4e5d\u5341]{1,16})(?=$|[,\u3002\uff0c\uff01\uff1b])/u.exec(
      parts[1] ?? "",
    );
  if (!match?.[1]) return request;
  const digits = "\u96f6\u4e00\u4e8c\u4e09\u56db\u4e94\u516d\u4e03\u516b\u4e5d";
  const code = [...match[1]]
    .map((c) =>
      c === "\u3007" ? "0" : c === "\u5341" ? "T" : digits.indexOf(c),
    )
    .join("");
  const tens = /^([1-9]?)T([1-9]?)$/.exec(code);
  const value = tens ? (tens[1] || "1") + (tens[2] || "0") : code;
  if (!/^\d+$/.test(value)) return request;
  return request.replace(marker + match[0], marker + value);
}

// Only whole-field requests change the semantics of an insertion. Replacing
// a word or suffix inside a field must not replace the rest of its value.
const replaceEnglishField =
  /\b(?:replace|overwrite) (?:the )?(?:(?:whole|entire|full) )?(?:(?:contents|value|text) of (?:the )?)?(?:(?!(?:in|inside|within|of|from) )[\w-]+ ){0,5}(?:field|box|cell|input) (?:with|by)\b/iu;
const replaceChineseField =
  /(?:\u6846|\u680f|\u5b57\u6bb5|\u5355\u5143\u683c)(?:\u4e2d|\u5185|\u91cc|\u7684|\u539f|\u6709|\u5185\u5bb9|\u503c|\u6587\u5b57|\s)*(?:\u5168\u90e8|\u6574\u4e2a|\u5168\u6587)?(?:\u66ff\u6362\u4e3a|\u8986\u76d6\u4e3a|\u6539\u4e3a|\u6539\u6210|\u6362\u6210)/iu;

function fieldName(text: string): string {
  return text
    .normalize("NFKC")
    .toLowerCase()
    .replace(/[^\p{L}\p{N}]+/gu, " ")
    .trim();
}

function editsField(combo: string) {
  return /(?:^|\+)(?:backspace|delete|forwarddelete|space)$|^(?:cmd|ctrl)\+(?:shift\+)?(?:a|v|x|z|k|u)$|^(?:shift\+)?[\p{L}\d]$/iu.test(
    combo,
  );
}

// A value containing "save" does not itself request a second action.
const saveAfterEntry =
  /(?:\b(?:and|then)\b|[.,;])\s*(?:(?:click|press|tap)\s+(?:the\s+)?)?["']?save\b|(?:\u5e76(?:\u4e14)?|\u7136\u540e|\u518d|\u63a5\u7740|[,\u3002\uff0c\uff1b])\s*\u518d?(?:\u70b9\u51fb?|\u6309\u4e0b?)?["\u201c\u300c]?\u4fdd\u5b58/iu;
const saveLabel = /^(?:save\b|\u4fdd\u5b58)/iu;

function submissionKind(
  cmd: ParsedCommand,
  frame: Observation,
  space: ResolvedCoordinateSpace,
  combo: string,
): "save" | "submit" | "unlabelled" | undefined {
  if (/^(?:cmd|ctrl)\+(?:shift\+)?s$/.test(combo)) return "save";
  if (/(?:^|\+)(?:return|enter)$/.test(combo)) {
    const button = frame.ax?.elements.find(
      (e) => e.is_default && e.enabled !== false,
    );
    return button && saveLabel.test(button.name) ? "save" : "submit";
  }
  let label: string | undefined;
  if (cmd.verb === "menu") {
    label = cmd.text?.split(/[>/]/u).at(-1)?.trim();
  } else {
    if (!isControlActivation(cmd)) return;
    if (cmd.verb === "click" && cmd.args.at(-1) !== "left") return;
    const target = targetOf(cmd, frame, space, "control");
    if (!target || textControl.test(target.role ?? "")) return;
    const point = cmd.targetPoint
      ? frame.composition.toGlobalPoint(...cmd.targetPoint, space)
      : target;
    label =
      target.label ??
      frame.visualLabels
        ?.find(
          ({ bounds: [x, y, w, h] }) =>
            point.x >= x && point.x < x + w && point.y >= y && point.y < y + h,
        )
        ?.text.trim();
    // A screenshot-only click may be the initial focus gesture. Without
    // a label, count it only after a write and still require verification.
    if (!label && cmd.targetPoint && !frame.ax?.elements.some(isPressTarget))
      return "unlabelled";
  }
  if (label && saveLabel.test(label)) return "save";
  if (label && submission.test(label)) return "submit";
}

// A page can label a text box like the browser's address bar. The companion
// must also prove native focus outside web content on this exact frame.
function isAddressBar(app: string, editor: AxElementEntry) {
  const name = editor.name.trim();
  if (app === "com.google.Chrome")
    return /^(?:address and search(?: bar)?|\u5730\u5740\u680f\u548c\u641c\u7d22\u680f)$/iu.test(
      name,
    );
  return (
    app === "com.apple.Safari" &&
    (editor.ax_identifier === "WEB_BROWSER_ADDRESS_AND_SEARCH_FIELD" ||
      /^(?:smart search field|\u667a\u80fd\u641c\u7d22(?:\u680f|\u5b57\u6bb5))$/iu.test(
        name,
      ))
  );
}

// Scope insertion receipts to one form request. A fresh turn, a different
// target, or a deliberate editing shortcut may legitimately enter the same text.
export class FieldEntry {
  #anchor?: Activation;
  #inserted?: { text: string; target: Activation };
  #readyToReplace = false;
  #requestedName?: string;
  readonly #request: string;
  readonly #replace: boolean;
  readonly #requiresSave: boolean;
  readonly #addressQuery?: string;
  #address?: {
    app: string;
    pid: number;
    gen: number;
    afterSeq: number;
    target?: Pick<
      AxElementEntry,
      "n" | "name" | "role" | "bounds" | "ax_identifier"
    > & {
      chain?: string;
    };
  };
  // Focus can be revoked without losing receipts for completed commands.
  #progress: "needs_entry" | "needs_save" | "needs_submit" | "complete" =
    "needs_entry";

  constructor(
    request: string,
    options?: { browserAddress?: boolean; query?: string },
  ) {
    if (options?.browserAddress)
      this.#addressQuery = options.query?.trim() ?? "";
    this.#request = " " + fieldName(request) + " ";
    this.#replace =
      replaceEnglishField.test(request) || replaceChineseField.test(request);
    this.#requiresSave = saveAfterEntry.test(request);
  }

  #rememberName(ax: AxElementsData | undefined) {
    if (this.#requestedName || !ax) return;
    const names = ax.elements
      .filter((e) => textControl.test(e.role))
      .map((e) => fieldName(e.name))
      .filter(
        (name) =>
          name &&
          ([" field ", " input ", " box ", " cell "].some((end) =>
            this.#request.includes(" " + name + end),
          ) ||
            ["\u6846", "\u680f", "\u5b57\u6bb5", "\u5355\u5143\u683c"].some(
              (end) =>
                this.#request.includes(name + end) ||
                this.#request.includes(name + " " + end),
            )),
      );
    if (names.length === 1) this.#requestedName = names[0];
  }

  get state() {
    if (this.#progress === "complete" && this.#requiresSave) return "save_sent";
    if (this.#progress !== "needs_entry") return "entered";
    return this.#anchor || this.#address ? "focused" : "needs_focus";
  }

  get pending() {
    return this.#progress !== "complete";
  }

  hasFocus({ composition, ax }: Observation) {
    if (this.#addressQuery !== undefined)
      return !!this.addressEditor({ composition, ax });
    return (
      !!this.#anchor &&
      this.#anchor.app ===
        (ax?.target_bundle_id ?? composition.frontmostBundleId) &&
      this.#anchor.pid === (composition.capturePid ?? ax?.target_pid)
    );
  }

  addressEditor({ composition, ax }: Observation) {
    const prior = this.#address;
    if (
      !prior ||
      !ax ||
      composition.secureInput ||
      composition.frontmostBundleId !== prior.app ||
      composition.capturePid !== prior.pid ||
      composition.frameGen !== prior.gen ||
      ax.target_bundle_id !== prior.app ||
      ax.target_pid !== prior.pid ||
      ax.frame_seq !== composition.frameSeq ||
      ax.frame_seq <= prior.afterSeq ||
      ax.elements.some((el) => el.in_dialog)
    )
      return;
    // This native proof is independent of truncation in the web content.
    const editors = ax.elements.filter((el) => el.is_focused_editable === true);
    const editor = editors[0];
    if (
      !editor ||
      editors.length !== 1 ||
      editor.enabled === false ||
      !/^AX(?:TextField|SearchField)$/.test(editor.role) ||
      !isAddressBar(prior.app, editor)
    )
      return;
    const [x, y, w, h] = editor.bounds;
    const [left, top, width, height] = composition.activeRect;
    if (
      w <= 0 ||
      h <= 0 ||
      x + w / 2 < left ||
      y + h / 2 < top ||
      x + w / 2 >= left + width ||
      y + h / 2 >= top + height
    )
      return;
    const target = prior.target;
    if (
      target &&
      (editor.value !== this.#addressQuery ||
        // An id change in one chain contradicts identity. An id match alone
        // cannot establish focus or authorize a keystroke.
        (target.chain &&
          target.chain === ax.chain_id &&
          target.n !== editor.n) ||
        target.name !== editor.name ||
        target.role !== editor.role ||
        target.ax_identifier !== editor.ax_identifier ||
        target.bounds.some((v, i) => v !== editor.bounds[i]))
    )
      return;
    return editor;
  }

  #addressIssue(
    cmd: ParsedCommand,
    frame: Observation,
    combo: string,
    held: readonly string[],
  ) {
    if (
      cmd.category !== "acting" ||
      ["wait", "inspect", "release", "confirm"].includes(cmd.verb)
    )
      return;
    if (this.#progress === "complete") return "save_complete";
    if (
      cmd.verb === "open" &&
      !this.#address &&
      this.#progress === "needs_entry"
    )
      return;
    if (held.length || cmd.elementIndex !== undefined || !this.#addressQuery)
      return "wrong_entry_field";
    if (cmd.verb === "press" && combo === "cmd+l") {
      const { composition, ax } = frame;
      if (this.#progress !== "needs_entry") return "text_already_entered";
      if (
        this.#address ||
        composition.secureInput ||
        (composition.capturePid ?? 0) <= 1 ||
        !["com.google.Chrome", "com.apple.Safari"].includes(
          composition.frontmostBundleId ?? "",
        ) ||
        (ax &&
          (ax.target_pid !== composition.capturePid ||
            ax.target_bundle_id !== composition.frontmostBundleId ||
            ax.frame_seq !== composition.frameSeq ||
            ax.elements.some((el) => el.in_dialog)))
      )
        return "field_not_focused";
      return;
    }
    if (cmd.verb === "type") {
      if (this.#progress !== "needs_entry") return "text_already_entered";
      if (cmd.text !== this.#addressQuery) return "wrong_entry_field";
    } else if (cmd.verb === "press" && /^(?:return|enter)$/.test(combo)) {
      if (this.#progress !== "needs_submit") return "replace_before_save";
    } else return "wrong_entry_field";
    return this.addressEditor(frame) ? undefined : "field_not_focused";
  }

  issue(
    cmd: ParsedCommand,
    frame: Observation,
    space: ResolvedCoordinateSpace,
    held: readonly string[],
  ) {
    const combo =
      cmd.keys && cmd.verb !== "release"
        ? normalizeShortcutCombo([...held, ...cmd.keys])
        : "";
    if (this.#addressQuery !== undefined)
      return this.#addressIssue(cmd, frame, combo, held);
    this.#rememberName(frame.ax);
    const writes = cmd.verb === "type" || cmd.verb === "set_value";
    const edits = editsField(combo);
    if (!writes && !edits) {
      if (this.#progress === "needs_entry") {
        const action = submissionKind(cmd, frame, space, combo);
        if (action === "save" || action === "submit")
          return "replace_before_save";
      } else if (
        this.#requiresSave &&
        this.#progress === "complete" &&
        submissionKind(cmd, frame, space, combo) === "save"
      ) {
        return "save_complete";
      }
      return;
    }
    const point =
      cmd.elementIndex === undefined
        ? this.#anchor
        : targetOf(cmd, frame, space);
    if (cmd.elementIndex === undefined && !this.hasFocus(frame))
      return "field_not_focused";
    if (
      this.#requestedName &&
      fieldName(point?.label ?? "") !== this.#requestedName
    )
      return "wrong_entry_field";
    if (
      writes &&
      point &&
      this.#inserted &&
      this.#inserted.text === cmd.text &&
      sameActivation(this.#inserted.target, point)
    )
      return "text_already_entered";
    if (
      this.#replace &&
      !this.#inserted &&
      cmd.verb !== "set_value" &&
      combo !== "cmd+a" &&
      (!this.#readyToReplace || !point || !sameActivation(this.#anchor, point))
    )
      return "replace_entire_field";
    return;
  }

  clearFocus() {
    this.#anchor = undefined;
    this.#address = undefined;
    this.#readyToReplace = false;
  }
  record(
    cmd: ParsedCommand,
    frame: Observation,
    space: ResolvedCoordinateSpace,
    held: readonly string[] = [],
  ) {
    if (this.#addressQuery !== undefined) {
      const combo = normalizeShortcutCombo(cmd.keys ?? []);
      if (this.#addressIssue(cmd, frame, combo, held)) return;
      const { composition } = frame;
      if (cmd.verb === "press" && combo === "cmd+l") {
        this.#address = {
          app: composition.frontmostBundleId!,
          pid: composition.capturePid!,
          gen: composition.frameGen,
          afterSeq: composition.frameSeq,
        };
      } else if (cmd.verb === "type" && this.#address) {
        const { n, name, role, bounds, ax_identifier } =
          this.addressEditor(frame)!;
        this.#address.afterSeq = composition.frameSeq;
        this.#address.target = {
          n,
          name,
          role,
          bounds,
          ax_identifier,
          chain: frame.ax?.chain_id,
        };
        this.#progress = "needs_submit";
      } else if (cmd.verb === "press" && /^(?:return|enter)$/.test(combo)) {
        this.#progress = "complete";
        this.clearFocus();
      }
      return;
    }
    if (
      (cmd.verb === "type" || cmd.verb === "set_value") &&
      cmd.text !== undefined
    ) {
      this.#progress = this.#requiresSave ? "needs_save" : "complete";
      this.#readyToReplace = false;
      const target =
        cmd.elementIndex === undefined
          ? this.#anchor
          : targetOf(cmd, frame, space);
      // A targeted write can succeed without transferring keyboard focus.
      // Never let the next unqualified insertion inherit a different field.
      if (!target || !sameActivation(this.#anchor, target))
        this.#anchor = undefined;
      if (target) this.#inserted = { target, text: cmd.text };
      return;
    }
    if (this.#progress === "needs_save") {
      const combo = cmd.keys
        ? normalizeShortcutCombo([...held, ...cmd.keys])
        : "";
      const action = submissionKind(cmd, frame, space, combo);
      if (action === "save" || action === "unlabelled") {
        this.#progress = "complete";
        this.clearFocus();
        return;
      }
    }
    if (
      cmd.verb === "focus" ||
      cmd.verb === "double" ||
      (cmd.verb === "click" && cmd.args.at(-1) === "left") ||
      (cmd.verb === "press" && cmd.elementIndex !== undefined)
    ) {
      this.#readyToReplace = false;
      this.#anchor = targetOf(cmd, frame, space);
    } else if (
      cmd.verb === "press" &&
      /^(?:(?:cmd|command|meta|super)\+a|delete|backspace|forwarddelete)$/i.test(
        cmd.keys?.join("+") ?? "",
      )
    ) {
      if (normalizeShortcutCombo(cmd.keys ?? []) === "cmd+a")
        this.#readyToReplace = !!this.#anchor;
      this.#inserted = undefined;
    } else if (
      cmd.verb === "press" &&
      /^(?:shift\+)?tab$/.test(normalizeShortcutCombo(cmd.keys ?? []))
    ) {
      this.clearFocus();
    } else if (
      cmd.verb === "open" ||
      cmd.verb === "press" ||
      cmd.verb === "click"
    ) {
      this.#readyToReplace = false;
      this.#inserted = this.#anchor = undefined;
    }
  }
}
