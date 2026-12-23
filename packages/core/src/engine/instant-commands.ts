import {
  activeImageHeight,
  projectActivePoint,
} from "../display/composition.js";
import type { AxElementsData, MediaFrameMetaData } from "../protocol/types.js";
import { isSensitiveOperation } from "../safety/safety-gate.js";

import { calculationRequest } from "./calculation.js";

const NOTCH_PX = 120;
const PAGE_FRACTION = 0.85;
const REPEAT_SCROLL_WINDOW_MS = 15_000;
const MAX_INSTANT_CHARS = 200;

/** Only a self-contained greeting or arithmetic expression needs no desktop.
 * Quoted text, mixed instructions and screen questions stay on the normal path. */
export function isStandaloneConversation(text: string): boolean {
  const query = text.trim();
  if (!query || query.length > MAX_INSTANT_CHARS) return false;
  const spokenExpression =
    /^(.+?)(?:\u7b49\u4e8e|\u662f)(?:\u591a\u5c11|\u51e0)\s*[?\uff1f\u3002]?$/u.exec(
      query,
    )?.[1];
  if (spokenExpression && calculationRequest("\u8ba1\u7b97" + spokenExpression))
    return true;
  return (
    /^(?:hi|hello|hey|\u4f60\u597d|\u60a8\u597d|\u55e8|\u54c8\u55bd|\u54c8\u7f57)[\s.!,?\u3002\uff01\uff1f\uff0c]*$/iu.test(
      query,
    ) ||
    /^\d+(?:\.\d+)?(?:\s*[+\-*/\u00d7\u00f7\uff0b]\s*\d+(?:\.\d+)?)+\s*(?:(?:\u7b49\u4e8e|\u662f)(?:\u591a\u5c11|\u51e0))?\s*[=?\uff1f]*$/u.test(
      query,
    )
  );
}

/** Binds a user-authored continuation to the immediately preceding task.
 * It never starts a command or restores an approval. */
export function continuesPreviousTask(text: string): boolean {
  const query = text.trim().replace(/[.!?\u3002\uff01\uff1f]+$/u, "");
  if (!query || query.length > MAX_INSTANT_CHARS) return false;
  return (
    /^(?:please\s+)?(?:continue|resume|carry on|keep going|go on|next step)(?:\s+(?:(?:the |our )?(?:previous |last )?(?:task|step|request)|where (?:you|we) (?:stopped|left off)|from (?:there|here)))?(?:[,.:]\s*.+)?$/iu.test(
      query,
    ) ||
    /^(?:\u8bf7|\u5e2e\u6211)?(?:\u7ee7\u7eed|\u63a5\u7740|\u6062\u590d(?:\u4e0a\u6b21|\u4e4b\u524d|\u521a\u624d)\u7684\u4efb\u52a1|\u4e0b\u4e00\u6b65)(?:(?:\u4e0a\u6b21|\u521a\u624d|\u4e4b\u524d|\u4e0a\u4e00\u6b65)\u7684?(?:\u4efb\u52a1|\u64cd\u4f5c|\u6b65\u9aa4)?|\u505a|\u6267\u884c|\u5427|\u4e0b\u53bb|\u64cd\u4f5c)?(?:[,\uff0c:\uff1a]\s*.+)?$/u.test(
      query,
    )
  );
}

/** A direct question about a previous answer has no new visual target.
 * Mixed requests (copy it, compare it to the screen, etc.) stay visual. */
export function asksAboutPreviousReply(text: string): boolean {
  const query = text.trim().toLowerCase();
  if (
    query.length > MAX_INSTANT_CHARS ||
    /(?:\b(?:then|compare|now|paste|enter|click|current|type)\b|\u73b0\u5728|\u5f53\u524d|\u586b\u5165|\u8f93\u5165|\u7c98\u8d34|\u70b9\u51fb|\u6bd4\u8f83|\u5bf9\u6bd4)/u.test(
      query,
    )
  )
    return false;
  return (
    /^(?:what (?:did you (?:just )?(?:say|read|tell me|answer)|was (?:your |the )?(?:last|previous|earlier)\b)|(?:please )?repeat (?:your |the )?(?:last|previous) (?:reply|answer)\b)/u.test(
      query,
    ) ||
    /(?:\u4f60(?:\u8bfb\u5230|\u8bf4\u8fc7|\u544a\u8bc9\u6211)\u7684).{0,32}\u53ea(?:\u56de\u7b54|\u91cd\u590d)(?:\u539f\u6765|\u4e4b\u524d|\u4e0a\u6b21)\u7684/u.test(
      query,
    ) ||
    /(?:\u4e0a\u4e00(?:\u6761|\u6b21|\u8f6e|\u53e5)|\u521a\u624d|\u4e4b\u524d).{0,15}(?:\u8bf4|\u8bfb|\u56de\u7b54|\u544a\u8bc9|\u63d0\u5230).{0,30}(?:\u4ec0\u4e48|\u54ea|\u591a\u5c11|\u51e0|\uff1f|\?)/u.test(
      query,
    )
  );
}

const CONJUNCTION_OR_PUNCT_RE =
  /\b(?:and|or|not|without|never|then|in|into|on|onto|to|with|for|from|at|about|after|before|until|so|that|which|if)\b|[,;:!?]/i;

const POLITE_PREFIX_RE =
  /^(?:(?:hey\s+skydive|skydive|please|can\s+you|could\s+you|would\s+you)\s+)+/i;

/** Quoted text is a literal, e.g. type "Do not click". A button name can
 * itself be a verb in a request to describe or highlight that control. */
function instructions(text: string): string {
  return text
    .trim()
    .toLowerCase()
    .replace(POLITE_PREFIX_RE, "")
    .replace(/"[^"\r\n]*"|「[^」\r\n]*」|“[^”\r\n]*”/gu, "…")
    .replace(
      /\b(?:save|submit|delete|send|open|click|select|type|press)\s+(?:button|link|tab|field)\b|(?:\u4fdd\u5b58|\u63d0\u4ea4|\u5220\u9664|\u53d1\u9001|\u8f93\u5165|\u6253\u5f00|\u70b9\u51fb|\u586b\u5199)(?:\u6309\u94ae|\u94fe\u63a5|\u9009\u9879\u5361|\u6846|\u680f)/gu,
      "…",
    );
}

// Match status-only lines narrowly. Never hide a clarification, error or
// approval just because a previous command had a successful receipt.
export function isActionRecap(text: string): boolean {
  if (
    /^(?:pressed (?:tab|return|enter|escape|space|backspace|delete|(?:left|right|up|down) arrow)|(?:\u8ba1\u7b97)?\u7ed3\u679c(?:\u4e3a|\u662f)[\uff1a:\s]*[-+]?\d[\d,]*(?:\.\d+)?)[.!\u3002\uff01]*$/iu.test(
      text.trim(),
    )
  )
    return true;
  return /^(?:done|all done|completed?|success(?:ful(?:ly)?)?|finished|(?:task|action|operation) (?:completed|finished)(?: successfully)?|opened|typed|saved|submitted|clicked|pressed|sent|(?:calculator|notes|calendar|reminders|safari|(?:google )?chrome) opened|opened (?:calculator|notes|calendar|reminders|safari|(?:google )?chrome)|(?:\u5df2\u7ecf|\u5df2)?(?:\u5b8c\u6210|\u64cd\u4f5c\u5b8c\u6210|\u4efb\u52a1\u5b8c\u6210|\u8f93\u5165\u5b8c\u6210|\u6253\u5f00(?:\u8ba1\u7b97\u5668|\u65e5\u5386|\u5907\u5fd8\u5f55|\u6d4f\u89c8\u5668)?|\u4fdd\u5b58|\u70b9\u51fb|\u63d0\u4ea4|\u53d1\u9001)|\u597d\u4e86)[.!\u3002\uff01]*$/iu.test(
    text.trim(),
  );
}

/** A successful action does not need a status bubble. A quoted search
 * query or control name is data, not an additional question. */
export function requestsConversationalAnswer(
  text: string,
  searchOnly: boolean,
): boolean {
  const query = instructions(text);
  if (
    searchOnly ||
    requestedAppLaunch(text)?.app === "Calculator" ||
    calculationRequest(text) ||
    !query ||
    /(?:\b(?:do not|don't|never)\s+(?:reply|report|answer)|\b(?:no reply|silently)\b|(?:\u4e0d\u8981|\u65e0\u9700|\u522b)(?:\u56de\u7b54|\u56de\u590d|\u64ad\u62a5|\u544a\u8bc9\u6211))/u.test(
      query,
    )
  )
    return false;
  if (
    /\b(?:tell me|explain|read back|report (?:the|what|how|back))\b|\u544a\u8bc9\u6211|\u89e3\u91ca|\u56de\u7b54|\u6c47\u62a5|\u8bfb\u51fa/u.test(
      query,
    )
  )
    return true;
  return (
    /(?:^|[.!,:;\uff0c\u3002]\s*)(?:is|are|has|have|did|does|was|were|can it|can i)\b.*[?\uff1f]\s*$/u.test(
      query,
    ) ||
    /\b(?:what|who|where|when|why|how|which|calculate|compute)\b/u.test(
      query,
    ) ||
    /(?:\u4ec0\u4e48|\u8c01|\u54ea\u91cc|\u54ea\u513f|\u4f55\u65f6|\u4e3a\u4ec0\u4e48|\u4e3a\u4f55|\u600e\u4e48|\u5982\u4f55|\u54ea\u4e2a|\u591a\u5c11|\u662f\u51e0|\u8ba1\u7b97(?!\u5668|\u673a)|\u7b97\u4e00\u4e0b)/u.test(
      query,
    ) ||
    /\u662f\u5426[^?\uff1f]*[?\uff1f]\s*$/u.test(query) ||
    /(?:\u5417|\u5462|\u7ed3\u679c|\u51e0(?:\u4e2a|\u6b21)?|\b(?:result|total))[?\uff1f]\s*$/u.test(
      query,
    )
  );
}

/** Keep the pixels for an explicit request to observe. A partial constraint
 * like "fill in the name but don't click Save" can still require input. */
function asksForReadOnlyScreen(text: string): boolean {
  const query = instructions(text);
  const noAction =
    /(?:\u4e0d\u8981|\u7981\u6b62|\u65e0\u9700|\u522b|\u8bf7\u52ff)(?:\u8fdb\u884c|\u6267\u884c)?(?:\u4efb\u4f55)?\u64cd\u4f5c|\b(?:(?:do not|don['’]t|without)\s+(?:act|interact|operate|(?:do|doing) anything|(?:take|taking|perform|performing) (?:any )?actions?)|no actions?)\b/u;
  if (noAction.test(query)) return true;
  const followedByAction =
    /\b(?:then|afterwards)\b|(?:\band\b|[,;.!?])\s*(?:click|type|press|open|save|send|submit|fill)\b|\u7136\u540e|\u63a5\u7740|(?:\u518d|[\uff0c\u3002；])\s*(?:\u70b9|\u586b|\u8f93|\u6309\u4e0b|\u6253\u5f00|\u4fdd\u5b58|\u63d0\u4ea4|\u53d1\u9001)/u;
  if (followedByAction.test(query)) return false;
  const onlyRead =
    /^(?:\u8bf7)?\u53ea(?:\u9700\u8981|\u9700|\u8981)?(?:\u544a\u8bc9\u6211|\u8bfb\u51fa|\u56de\u7b54|\u770b|\u8bf4\u51fa|\u63cf\u8ff0)|^(?:(?:only|just) (?:tell me|read|describe|say)|read[- ]only)\b/u;
  const readScreen =
    /^(?:\u8bf7)?(?:\u544a\u8bc9\u6211|\u8bfb\u51fa|\u770b\u4e00\u4e0b|\u770b\u770b).{0,20}(?:\u5c4f\u5e55|\u754c\u9762|\u9875\u9762|\u7a97\u53e3)|^(?:tell me|read|describe|what(?: is|['’]s)).{0,70}\b(?:screen|display|window)\b/u;
  const noClick =
    /^(?:read|tell me|show me|describe|identify|where|what)\b.*\b(?:do not|don['’]t) (?:click|tap|press)\b|(?:\u8bf7\u52ff|\u4e0d\u8981|\u522b)\u70b9\u51fb(?:\u4efb\u4f55|\u5c4f\u5e55)/u;
  return onlyRead.test(query) || readScreen.test(query) || noClick.test(query);
}

/** Shared by voice routing and turn creation. Recall must not expose a new
 * screen to the model. A visual question and an annotation need that screen. */
export function observationRequest(
  text: string,
): "recall" | "guide" | undefined {
  if (asksAboutPreviousReply(text)) return "recall";
  if (asksOnlyForAnnotation(text) || asksForReadOnlyScreen(text))
    return "guide";
}

/** A request for ink alone can use the narrower guide contract for one
 * turn. Leave mixed instructions and explicit operating modes alone. */
export function asksOnlyForAnnotation(text: string): boolean {
  if (text.length > MAX_INSTANT_CHARS) return false;
  const query = instructions(text);
  if (
    !/\u53ea(?:\u5708|\u6807\u51fa|\u9ad8\u4eae|\u6846\u51fa|\u6307\u51fa)./u.test(
      query,
    ) &&
    !/^(?:(?:only |just )?(?:circle|highlight|box|point (?:at|out|to))\s+|(?:\u8bf7)?(?:\u5e2e\u6211)?(?:\u53ea)?(?:\u5728\u5c4f\u5e55\u4e0a)?(?:\u5708\u51fa|\u5708\u8d77|\u5708\u4f4f|\u6846\u51fa|\u6807\u51fa|\u9ad8\u4eae|\u6307\u51fa))./u.test(
      query,
    )
  )
    return false;
  const actions = query
    .replace(
      /\b(?:(?:don['’]t|do not) (?:click|tap|press)|without (?:clicking|tapping|pressing))\b/gu,
      "",
    )
    .replace(
      /(?:\u4e0d\u8981|\u522b|\u7981\u6b62|(?<!\u4e0d\u5f97)\u4e0d)(?:\u70b9\u51fb|\u64cd\u4f5c)/gu,
      "",
    );
  return !/(?:\b(?:and|then|after|before|also|click|tap|drag|type|paste|open|press|scroll|fill|select|save|submit|delete|send)\b|\u7136\u540e|\u4e4b\u540e|\u63a5\u7740|\u518d|\u5e76|\u70b9\u51fb|\u70b9\u6309|\u62d6|\u6253\u5f00|\u586b|\u8f93\u5165|\u6309\u4e0b|\u7c98\u8d34|\u6eda\u52a8|\u9009\u4e2d|\u4fdd\u5b58|\u63d0\u4ea4|\u5220\u9664|\u53d1\u9001)/u.test(
    actions,
  );
}

const RESERVED_OPEN_NOUNS = new Set([
  "no",
  "nothing",
  "anything",
  "any",
  "everything",
  "app",
  "application",
  "browser",
  "a",
  "an",
  "the",
  "this",
  "that",
  "it",
  "tab",
  "window",
  "link",
  "button",
  "menu",
  "file",
  "folder",
  "document",
  "page",
  "result",
  "results",
  "settings",
  "preferences",
  "sidebar",
  "panel",
  "drawer",
  "dialog",
  "modal",
  "sheet",
  "popover",
  "dropdown",
  "picker",
  "list",
  "table",
  "row",
  "cell",
  "card",
  "item",
  "section",
  "view",
  "screen",
  "form",
  "field",
  "input",
  "search",
  "filter",
  "notification",
  "notifications",
  "message",
  "email",
  "invoice",
  "report",
  "project",
  "issue",
  "pr",
  "branch",
  "commit",
  "chat",
  "thread",
  "channel",
  "profile",
  "account",
  "history",
  "bookmarks",
  "devtools",
  "inspector",
  "recent",
  "new",
  "first",
  "second",
  "third",
  "last",
  "next",
  "previous",
  "selected",
  "current",
]);

// Map unambiguous localized names to the same open targets as English. In
// particular, protected names must reach SafetyGate under their canonical name.
const LOCALIZED_APPS = new Map([
  ["\u8ba1\u7b97\u5668", "Calculator"],
  ["\u8bbf\u8fbe", "Finder"],
  ["\u6587\u672c\u7f16\u8f91", "TextEdit"],
  ["\u5907\u5fd8\u5f55", "Notes"],
  ["\u65e5\u5386", "Calendar"],
  ["\u63d0\u9192\u4e8b\u9879", "Reminders"],
  ["\u9884\u89c8", "Preview"],
  ["\u7ec8\u7aef", "Terminal"],
  ["\u90ae\u4ef6", "Mail"],
  ["\u7167\u7247", "Photos"],
  ["\u5730\u56fe", "Maps"],
  ["\u65f6\u949f", "Clock"],
  ["\u6d3b\u52a8\u76d1\u89c6\u5668", "Activity Monitor"],
  ["\u78c1\u76d8\u5de5\u5177", "Disk Utility"],
  ["\u8bed\u97f3\u5907\u5fd8\u5f55", "Voice Memos"],
  ["\u8c37\u6b4c\u6d4f\u89c8\u5668", "Google Chrome"],
  ["\u7cfb\u7edf\u8bbe\u7f6e", "System Settings"],
  ["\u7cfb\u7edf\u504f\u597d\u8bbe\u7f6e", "System Preferences"],
  ["\u94a5\u5319\u4e32\u8bbf\u95ee", "Keychain Access"],
  ["\u5bc6\u7801", "Passwords"],
]);

const INSTANT_PHRASES = new Map([
  ["next page", "page down"],
  ["previous page", "page up"],
  ["\u653e\u5927", "zoom in"],
  ["\u7f29\u5c0f", "zoom out"],
  ["\u4e0b\u4e00\u4e2a\u6807\u7b7e\u9875", "next tab"],
  ["\u4e0a\u4e00\u4e2a\u6807\u7b7e\u9875", "previous tab"],
  ["\u4e0b\u4e00\u4e2a\u6807\u7b7e", "next tab"],
  ["\u4e0a\u4e00\u4e2a\u6807\u7b7e", "previous tab"],
  ["\u4e0b\u4e00\u9875", "page down"],
  ["\u4e0a\u4e00\u9875", "page up"],
]);

// Only translate a complete instruction, never a fragment or a quoted body.
function instantPhrase(text: string): string | undefined {
  const fixed = INSTANT_PHRASES.get(text.toLowerCase());
  if (fixed) return fixed;
  const scroll =
    /^(?:\u518d)?(?:\u5411|\u5f80)([\u4e0a\u4e0b])(?:(?:\u6eda\u52a8?|\u6ed1\u52a8?)(\u4e00\u70b9(?:\u70b9)?|\u4e00\u4e9b)?|(\u4e00\u70b9(?:\u70b9)?))$/u.exec(
      text,
    );
  if (!scroll) return;
  return (
    "scroll " +
    (scroll[1] === "\u4e0b" ? "down" : "up") +
    (scroll[2] || scroll[3] ? " a little" : "")
  );
}

const CANONICAL_MULTIWORD_MACOS_APPS = new Set([
  "activity monitor",
  "app store",
  "audio midi setup",
  "color sync utility",
  "console",
  "digital color meter",
  "disk utility",
  "font book",
  "google chrome",
  "image capture",
  "keychain access",
  "migration assistant",
  "photo booth",
  "quicktime player",
  "script editor",
  "system information",
  "system preferences",
  "system settings",
  "time machine",
  "visual studio code",
  "voice memos",
]);

function isExplicitStructuralOpenTarget(rawTarget: string): boolean {
  if (/^https?:\/\/[^\s/$.?#].[^\s]*$/i.test(rawTarget)) {
    try {
      const parsed = new URL(rawTarget);
      return Boolean(parsed.hostname && parsed.hostname.trim().length > 0);
    } catch {
      return false;
    }
  }
  if (rawTarget.startsWith("/") || rawTarget.endsWith(".app")) {
    return !/[\r\n\0]/.test(rawTarget);
  }
  if (/^[a-z0-9-]+(?:\.[a-z0-9-]+){2,}$/i.test(rawTarget)) {
    return true;
  }
  // Unrecognized localized names and ambiguous UI requests stay visual.
  if (
    !/^[A-Za-z0-9 ._-]+$/.test(rawTarget) ||
    !/[A-Za-z]/.test(rawTarget) ||
    isSensitiveOperation(rawTarget)
  ) {
    return false;
  }
  const words = rawTarget.split(/\s+/).filter((w) => w.length > 0);
  if (words.length === 0 || words.length > 4) return false;
  // Multi-word targets without `.app`, `/`, or reverse-DNS bundle ID are accepted
  // ONLY when matching a known canonical multi-word macOS application name [D1-03].
  // Checked before `RESERVED_OPEN_NOUNS` so canonical system apps like "System Settings"
  // and "System Preferences" match and hit SafetyGate Rule 2 fail-closed.
  if (words.length >= 2) {
    return CANONICAL_MULTIWORD_MACOS_APPS.has(rawTarget.toLowerCase());
  }
  if (words.some((w) => RESERVED_OPEN_NOUNS.has(w.toLowerCase()))) {
    return false;
  }
  return true;
}

const LAUNCH_BUNDLES = new Map([
  ["Calculator", "com.apple.calculator"],
  ["Google Chrome", "com.google.Chrome"],
  ["Safari", "com.apple.Safari"],
  ["Calendar", "com.apple.iCal"],
  ["Notes", "com.apple.Notes"],
  ["Reminders", "com.apple.reminders"],
]);
const LAUNCH_NAMES = [
  ...Array.from(
    LAUNCH_BUNDLES.keys(),
    (app) => [app.toLowerCase(), app] as const,
  ),
  ...LOCALIZED_APPS,
  ["chrome", "Google Chrome"],
  ["the browser", ""],
  ["browser", ""],
  ["\u6d4f\u89c8\u5668", ""],
] as const;

// A launch may contain a search *and* a request about the result.
// Only the exact, single query can end with submission at the address bar.
export function browserLaunchQuery(remainder: string): string | undefined {
  const task = remainder
    .replace(/[.!\u3002\uff01]$/u, "")
    .replace(/^(?:\u8bf7\s*)?(?:\u5e2e\u6211\s*)?/u, "");
  const query = task.replace(
    /^(?:\u641c\u7d22(?:\s*\u4e00\u4e0b)?|\u641c\u4e00\u4e0b|\u641c\u4e00\u641c|search(?:\s+for)?\b)\s*/iu,
    "",
  );
  if (
    query === task ||
    !/^(?!\u7ed3\u679c|\u680f|\u6846)[\p{L}\p{N}]/u.test(query) ||
    /\b(?:tell me|read|explain|summari[sz]e|answer|describe|report|circle|highlight|select|find|follow|visit|scroll|go to)\b|\u544a\u8bc9\u6211|\u56de\u7b54|\u6c47\u62a5|\u89e3\u91ca|\u8bfb\u51fa|\u63cf\u8ff0|\u5708\u9009|\u5708\u51fa|\u6807\u51fa|\u9009\u62e9|\u8fdb\u5165|\u6eda\u52a8|\u7ffb\u9875|\u627e\u51fa|\u603b\u7ed3|\u9605\u8bfb/iu.test(
      query,
    )
  )
    return;
  return query;
}

// Only a single, explicit continuation belongs to this app. Keep all other
// requests intact for the planner, including negation and changes of mind.
function matchesAppTask(app: string, remainder: string): boolean {
  const task = remainder
    .replace(/[.!\u3002\uff01]$/u, "")
    .replace(/^(?:\u8bf7\s*)?(?:\u5e2e\u6211\s*)?/u, "");
  if (app === "Calculator") {
    if (calculationRequest(task)) return true;
    const expression =
      /^(?:\u8ba1\u7b97(?:\u4e00\u4e0b)?|\u7b97(?:\u4e00[\u4e0b\u7b97])?|(?:calculate|compute)\s+)\s*(\d[^?\uff1f]*)$/iu.exec(
        task,
      )?.[1];
    return (
      !!expression &&
      /^[\d. +*/\u00d7\u00f7\uff0b-]+$/u.test(expression) &&
      isStandaloneConversation(expression)
    );
  }
  if (
    !/^[\p{L}\p{N} :-]+$/u.test(task) ||
    /\b(?:no|not|never|without|instead|unless|if|when|provided|before|after|only|or|and|then|also|but|wait|cancel|stop|background|open|launch|click|submit|share|invite|run|execute)\b/iu.test(
      task.normalize("NFKC"),
    ) ||
    /[\u4e0d\u522b\u52ff\u82e5\u6216\u5e76\u518d\u5417\u5462]|\u5982\u679c|\u5047\u5982|\u8981\u662f|\u524d\u63d0|\u662f\u5426|\u540e\u53f0|\u6539\u6210|\u6539\u4e3a|\u6539\u7528|\u6362\u6210|\u8fd8\u662f|\u53d6\u6d88|\u7b97\u4e86|\u7b49\u4e0b|\u7136\u540e|\u4e4b\u540e|\u63a5\u7740|\u6253\u5f00|\u542f\u52a8|\u70b9\u51fb|\u63d0\u4ea4|\u5206\u4eab|\u53d1\u7ed9|\u9080\u8bf7|\u6267\u884c|\u8fd0\u884c/u.test(
      task.replace(/\s+/gu, ""),
    )
  )
    return false;
  if (app === "Google Chrome" || app === "Safari")
    return browserLaunchQuery(remainder) !== undefined;
  if (app === "Notes") {
    const content = task.replace(
      /^(?:\u5199[\u4e0b\u5165]?|\u8bb0\u5f55|(?:write|draft)\b)\s*/iu,
      "",
    );
    return content !== task && /^[\p{L}\p{N}]/u.test(content);
  }
  if (
    app === "Reminders" &&
    /^(?:\u63d0\u9192\u6211\s*|remind\s+me\s+to\s+)[\p{L}\p{N}]/iu.test(task)
  )
    return true;

  const item =
    /^(?:(?:\u5728?\s*(?:\u4eca\u5929|\u660e\u5929|\u540e\u5929|\d{1,2}\s*\u6708\s*\d{1,2}\s*[\u65e5\u53f7])\s*)?(?:\u8bbe\u7f6e|\u6dfb\u52a0|\u65b0\u589e|\u521b\u5efa|\u65b0\u5efa|\u5b89\u6392|\u52a0)(?:\u4e00[\u4e2a\u6761\u573a])?\s*|(?:add|create|schedule|set)\s+(?:(?:a|an)\s+)?(?:new\s+)?)(.+)$/iu.exec(
      task,
    )?.[1];
  if (!item) return false;
  return app === "Calendar"
    ? /^(?:\u65e5\u7a0b|\u4e8b\u9879|\u4e8b\u4ef6|\u4f1a\u8bae|\u5907\u5fd8|\u63d0\u9192|(?:meeting|appointment|event|reminder)\b)/iu.test(
        item,
      )
    : /^(?:\u63d0\u9192|\u4e8b\u9879|(?:reminder|task)\b)/iu.test(item);
}

// A classifier may return "open_app" for the first few words of a longer
// utterance. A shortcut cannot represent the rest of that assignment.
export function hasLaunchContinuation(text: string) {
  return /^(?:(?:please\s+)?(?:open|launch)\s+.+(?:\s+(?:and|then|to|but|if|without|before|after|search|write|calculate|compute|tell|read|click|type)\b|[,;?])|(?:\u8bf7\s*)?(?:\u5e2e\u6211\s*)?(?:\u6253\u5f00|\u542f\u52a8).+?(?:[\uff0c,\uff1b;\uff1f?]|\u8ba1\u7b97(?!\u5668)|\u7b97(?:\u4e00[\u4e0b\u7b97]|\s*\d)|\u7136\u540e|\u63a5\u7740|\u518d|\u5e76|\u5e2e\u6211|\u641c|\u67e5\u627e|\u5199|\u521b\u5efa|\u65b0\u5efa|\u6dfb\u52a0|\u8f93\u5165|\u70b9\u51fb|\u544a\u8bc9|\u5708\u9009|\u5982\u679c|\u522b|\u4e0d\u8981))/iu.test(
    text.trim(),
  );
}

/** Recognize the initial launch only. The rest must still be planned on a
 * fresh observation of the requested application. */
export function requestedAppLaunch(
  userText: string,
  capabilities?: ReadonlySet<string>,
):
  | {
      app: string;
      bundleId: string;
      remainder: string;
    }
  | undefined {
  if (
    userText.length > MAX_INSTANT_CHARS ||
    /[\p{Cc}\p{Default_Ignorable_Code_Point}\u2028\u2029]/u.test(userText)
  )
    return;
  const body =
    /^(?:(?:please\s+)?open\s+|(?:\u8bf7\s*)?(?:\u5e2e\u6211\s*)?\u6253\u5f00\s*)(.+)$/iu.exec(
      userText.trim(),
    )?.[1];
  if (!body) return;
  const lower = body.toLowerCase();
  const target = LAUNCH_NAMES.find(([name]) => lower.startsWith(name));
  if (!target) return;
  const [name, explicit] = target;
  // A generic "browser" is ambiguous unless the local companion can
  // attribute the default HTTPS handler to one supported application.
  const chrome = !!capabilities?.has("browser.chrome");
  const safari = !!capabilities?.has("browser.safari");
  const app =
    explicit || (chrome === safari ? "" : chrome ? "Google Chrome" : "Safari");
  const bundleId = LAUNCH_BUNDLES.get(app);
  if (!bundleId || !isExplicitStructuralOpenTarget(app)) return;
  const tail = body.slice(name.length);
  if (/^\s*[.!\u3002\uff01]?$/u.test(tail))
    return { app, bundleId, remainder: "" };
  // Adjacent Han verbs need no space. English clauses need a separator.
  if (/^[a-z]/iu.test(tail)) return;
  const remainder = tail
    .trimStart()
    .replace(
      /^(?:[,\uff0c]\s*)?(?:(?:and(?:\s+then)?|then)\s+|(?:\u7136\u540e|\u5e76\u4e14?|\u518d)\s*)?/iu,
      "",
    );
  if (
    !remainder ||
    (/^[a-z]/iu.test(remainder) && remainder === tail.trimStart()) ||
    isSensitiveOperation(remainder) ||
    !matchesAppTask(app, remainder)
  )
    return;
  return { app, bundleId, remainder };
}

const MODIFIER_ALIASES: Readonly<Record<string, string>> = {
  cmd: "cmd",
  command: "cmd",
  meta: "cmd",
  super: "cmd",
  ctrl: "ctrl",
  control: "ctrl",
  opt: "option",
  option: "option",
  alt: "option",
  shift: "shift",
};

const KEY_ALIASES: Readonly<Record<string, string>> = {
  enter: "return",
  return: "return",
  esc: "escape",
  escape: "escape",
  space: "space",
  spacebar: "space",
  tab: "tab",
  backspace: "delete",
  delete: "delete",
  del: "forwarddelete",
  up: "up",
  down: "down",
  left: "left",
  right: "right",
  pageup: "pageup",
  pagedown: "pagedown",
  home: "home",
  end: "end",
  plus: "=",
  minus: "-",
};

export interface InstantMatchContext {
  readonly frameMeta?: MediaFrameMetaData;
  readonly coordinateSpace: "pixels" | "norm1000";
  readonly nowMs?: number;
}

export interface InstantMatchResult {
  readonly kind:
    | "open"
    | "scroll"
    | "tab"
    | "zoom"
    | "press"
    | "click"
    | "type";
  readonly lines: readonly string[];
  readonly summary: string;
}

interface InstantPlan {
  readonly scriptedInstantLines?: readonly string[];
  readonly resolveInstantLines?: (
    frameMeta: MediaFrameMetaData | undefined,
    axElements?: AxElementsData,
  ) => readonly string[] | undefined;
}

function resolveAnchor(
  frameMeta: MediaFrameMetaData | undefined,
  space: "pixels" | "norm1000",
): {
  readonly x: number;
  readonly y: number;
  readonly inFrame: boolean;
  readonly pageHeight: number;
} {
  if (!frameMeta) {
    return {
      x: space === "norm1000" ? 500 : 640,
      y: space === "norm1000" ? 500 : 400,
      inFrame: false,
      pageHeight: 720,
    };
  }
  const [rx, ry, rw, rh] = frameMeta.active_display_rect;
  const safeW = Math.max(1, rw);
  const safeH = Math.max(1, rh);
  const cx = frameMeta.cursor.x;
  const cy = frameMeta.cursor.y;
  const inFrame = cx >= rx && cx < rx + safeW && cy >= ry && cy < ry + safeH;

  const normX = inFrame ? (cx - rx) / safeW : 0.5;
  const normY = inFrame ? (cy - ry) / safeH : 0.5;

  const [x, y] = projectActivePoint(frameMeta, normX, normY, space);
  return {
    x,
    y,
    inFrame,
    pageHeight: Math.max(200, Math.round(activeImageHeight(frameMeta))),
  };
}

function normalizeKeyChord(raw: string): string | undefined {
  const parts = raw
    .trim()
    .toLowerCase()
    .split(/\s*\+\s*|\s+/)
    .filter((p) => p.length > 0);
  if (parts.length === 0 || parts.length > 4) return undefined;

  const mods: string[] = [];
  let mainKey: string | undefined;

  for (let i = 0; i < parts.length; i += 1) {
    const token = parts[i]!;
    const mod = MODIFIER_ALIASES[token];
    if (mod && i < parts.length - 1) {
      if (!mods.includes(mod)) mods.push(mod);
      continue;
    }
    if (i !== parts.length - 1) {
      return undefined;
    }
    const mapped = KEY_ALIASES[token];
    if (mapped) {
      mainKey = mapped;
    } else if (/^[a-z0-9]$/.test(token) || /^f(?:1[0-2]|[1-9])$/.test(token)) {
      mainKey = token;
    } else {
      return undefined;
    }
  }

  if (!mainKey) return undefined;
  return [...mods, mainKey].join("+");
}

export class InstantCommandMatcher {
  readonly #capabilities?: () => ReadonlySet<string>;
  constructor(capabilities?: () => ReadonlySet<string>) {
    this.#capabilities = capabilities;
  }

  #lastScroll: { readonly dy: number; readonly atMs: number } | undefined;

  reset(): void {
    this.#lastScroll = undefined;
  }

  prepare(
    rawInput: string,
    coordinateSpace: InstantMatchContext["coordinateSpace"],
  ): InstantPlan | undefined {
    const context = { coordinateSpace, nowMs: Date.now() };
    const candidate = this.#match(rawInput, context, true);
    if (!candidate) return undefined;
    if (candidate.kind !== "click" && candidate.kind !== "scroll") {
      return { scriptedInstantLines: candidate.lines };
    }
    // Input submission can precede its screen frame. Previewing must neither
    // reuse the previous cursor nor advance the repeat-scroll history.
    return {
      resolveInstantLines: (frameMeta) => {
        if (!frameMeta || !resolveAnchor(frameMeta, coordinateSpace).inFrame)
          return undefined;
        return this.match(rawInput, { ...context, frameMeta })?.lines;
      },
    };
  }

  match(rawInput: string, ctx: InstantMatchContext): InstantMatchResult | null {
    return this.#match(rawInput, ctx, false);
  }

  #match(
    rawInput: string,
    ctx: InstantMatchContext,
    preview: boolean,
  ): InstantMatchResult | null {
    if (rawInput.includes("\n") || rawInput.includes("\r")) return null;
    if (rawInput.length > MAX_INSTANT_CHARS) return null;

    const trimmed = rawInput.trim();
    if (trimmed.length === 0) return null;

    // Exact quoted type fast-path (`type "hello world"`), checked before punctuation guard.
    const quotedType =
      /^(?:(?:please|hey\s+skydive)\s+)?type\s+"([^"\r\n]+)"\s*\.?$/i.exec(
        trimmed,
      );
    if (quotedType?.[1]) {
      const payload = quotedType[1];
      return {
        kind: "type",
        lines: [`type ${JSON.stringify(payload)}`, 'done "Typed text"'],
        summary: "Typed text",
      };
    }

    const original = trimmed
      .replace(POLITE_PREFIX_RE, "")
      .replace(/\.+$/g, "")
      .trim();
    const localized = original
      .replace(/^(?:\u8bf7\s*)?(?:\u5e2e\u6211\s*)?/u, "")
      .replace(/[\u3002\uff01]$/u, "")
      .trim();
    const stripped = instantPhrase(localized) ?? original;
    if (stripped.length === 0) return null;

    const lower = stripped.toLowerCase();
    const nowMs = ctx.nowMs ?? Date.now();
    const anchor = resolveAnchor(ctx.frameMeta, ctx.coordinateSpace);
    const rememberScroll = (dy: number): void => {
      if (!preview) this.#lastScroll = { dy, atMs: nowMs };
    };

    // Exact fixed single-step phrases (checked before the general conjunction filter,
    // because phrases like "zoom in" contain the preposition "in").
    if (lower === "zoom in") {
      return {
        kind: "zoom",
        lines: ["press cmd+=", 'done "Zoomed in"'],
        summary: "Zoomed in",
      };
    }
    if (lower === "zoom out") {
      return {
        kind: "zoom",
        lines: ["press cmd+-", 'done "Zoomed out"'],
        summary: "Zoomed out",
      };
    }
    if (lower === "next tab") {
      return {
        kind: "tab",
        lines: ["press ctrl+tab", 'done "Switched to next tab"'],
        summary: "Switched to next tab",
      };
    }
    if (lower === "previous tab" || lower === "prev tab") {
      return {
        kind: "tab",
        lines: ["press ctrl+shift+tab", 'done "Switched to previous tab"'],
        summary: "Switched to previous tab",
      };
    }

    // Explicit single-token http(s) URL open (checked before `:`/`?` punctuation filter) [D1-03].
    const explicitUrlOpen =
      /^open\s+(?:"(https?:\/\/[^\s"]+)"|'(https?:\/\/[^\s']+)'|(https?:\/\/\S+))$/i.exec(
        stripped,
      );
    const urlTarget =
      explicitUrlOpen?.[1] ?? explicitUrlOpen?.[2] ?? explicitUrlOpen?.[3];
    if (urlTarget && isExplicitStructuralOpenTarget(urlTarget)) {
      return {
        kind: "open",
        lines: [
          `open ${JSON.stringify(urlTarget)}`,
          `done "Opened ${urlTarget}"`,
        ],
        summary: `Opened ${urlTarget}`,
      };
    }

    if (CONJUNCTION_OR_PUNCT_RE.test(stripped)) return null;

    // 1. Repeat recent scroll (`again`, `a little more`, `another page`)
    if (
      this.#lastScroll &&
      nowMs - this.#lastScroll.atMs <= REPEAT_SCROLL_WINDOW_MS
    ) {
      if (lower === "again" || lower === "more") {
        const dy = this.#lastScroll.dy;
        rememberScroll(dy);
        return {
          kind: "scroll",
          lines: [
            `scroll ${anchor.x} ${anchor.y} 0 ${dy}`,
            'done "Scrolled again"',
          ],
          summary: "Scrolled again",
        };
      }
      if (lower === "a little more" || lower === "a bit more") {
        const dy =
          Math.round(this.#lastScroll.dy * 0.5) ||
          Math.sign(this.#lastScroll.dy) * NOTCH_PX;
        rememberScroll(dy);
        return {
          kind: "scroll",
          lines: [
            `scroll ${anchor.x} ${anchor.y} 0 ${dy}`,
            'done "Scrolled a bit more"',
          ],
          summary: "Scrolled a bit more",
        };
      }
      if (lower === "another page") {
        const dir = Math.sign(this.#lastScroll.dy) || 1;
        const dy = dir * Math.round(anchor.pageHeight * PAGE_FRACTION);
        rememberScroll(dy);
        return {
          kind: "scroll",
          lines: [
            `scroll ${anchor.x} ${anchor.y} 0 ${dy}`,
            'done "Scrolled another page"',
          ],
          summary: "Scrolled another page",
        };
      }
    }

    // 2. Scroll / Page up / Page down
    const pageMatch = /^page\s+(up|down)$/i.exec(lower);
    if (pageMatch?.[1]) {
      const dir = pageMatch[1] === "down" ? 1 : -1;
      const dy = dir * Math.round(anchor.pageHeight * PAGE_FRACTION);
      rememberScroll(dy);
      return {
        kind: "scroll",
        lines: [
          `scroll ${anchor.x} ${anchor.y} 0 ${dy}`,
          `done "Paged ${pageMatch[1]}"`,
        ],
        summary: `Paged ${pageMatch[1]}`,
      };
    }

    const scrollMatch =
      /^scroll\s+(up|down)(?:\s+(a\s+bit|a\s+little|a\s+lot|half\s+a\s+page|(\d+)\s+pages?|(\d+)))?$/i.exec(
        lower,
      );
    if (scrollMatch?.[1]) {
      const dir = scrollMatch[1] === "down" ? 1 : -1;
      const quant = scrollMatch[2]?.toLowerCase();
      let magnitude = NOTCH_PX * 3;
      if (quant === "a bit" || quant === "a little") {
        magnitude = NOTCH_PX * 2;
      } else if (quant === "a lot") {
        magnitude = Math.round(anchor.pageHeight * PAGE_FRACTION);
      } else if (quant === "half a page") {
        magnitude = Math.round(anchor.pageHeight * PAGE_FRACTION * 0.5);
      } else if (scrollMatch[3]) {
        const pages = Math.max(1, Math.min(5, Number(scrollMatch[3])));
        magnitude = Math.round(anchor.pageHeight * PAGE_FRACTION * pages);
      } else if (scrollMatch[4]) {
        const notches = Math.max(1, Math.min(30, Number(scrollMatch[4])));
        magnitude = notches * NOTCH_PX;
      }
      const dy = dir * Math.min(4500, magnitude);
      rememberScroll(dy);
      return {
        kind: "scroll",
        lines: [
          `scroll ${anchor.x} ${anchor.y} 0 ${dy}`,
          `done "Scrolled ${scrollMatch[1]}"`,
        ],
        summary: `Scrolled ${scrollMatch[1]}`,
      };
    }

    // 3. Click at cursor (requires cursor inside active frame)
    if (
      (preview || anchor.inFrame) &&
      (lower === "click" || lower === "double click" || lower === "right click")
    ) {
      const cmdLine =
        lower === "double click"
          ? `double ${anchor.x} ${anchor.y}`
          : lower === "right click"
            ? `click ${anchor.x} ${anchor.y} right`
            : `click ${anchor.x} ${anchor.y} left`;
      return {
        kind: "click",
        lines: [cmdLine, `done "Executed ${lower}"`],
        summary: `Executed ${lower}`,
      };
    }

    // 5. Press key chord (`press cmd+l`, `press return`)
    const pressMatch = /^press\s+(.+)$/i.exec(stripped);
    if (pressMatch?.[1]) {
      const chord = normalizeKeyChord(pressMatch[1]);
      if (chord) {
        return {
          kind: "press",
          lines: [`press ${chord}`, `done "Pressed ${chord}"`],
          summary: `Pressed ${chord}`,
        };
      }
      return null;
    }

    // 6. Open explicit structural app, bundle ID, path, or http(s) URL [D1-03]
    const localizedOpen = /^\u6253\u5f00\s*(.+)$/u.exec(localized);
    const openMatch = localizedOpen ?? /^open\s+(.+)$/i.exec(stripped);
    if (openMatch?.[1]) {
      const launch = requestedAppLaunch(rawInput, this.#capabilities?.());
      if (launch?.remainder) return null;
      const name = openMatch[1].trim();
      const quoted =
        /^(?:"([^"]+)"|'([^']+)'|\u201c([^\u201d]+)\u201d|\u300c([^\u300d]+)\u300d|\u300e([^\u300f]+)\u300f)$/u.exec(
          name,
        );
      const unwrapped = quoted?.slice(1).find(Boolean)?.trim() ?? name;
      if (
        /["'\u201c\u201d\u300c\u300d\u300e\u300f\p{Default_Ignorable_Code_Point}]/u.test(
          unwrapped,
        )
      )
        return null;
      const rawTarget =
        launch?.app ?? LOCALIZED_APPS.get(unwrapped) ?? unwrapped;
      if (localizedOpen && !/^[A-Za-z0-9 ._-]+$/.test(rawTarget)) return null;
      if (rawTarget.length > 0 && isExplicitStructuralOpenTarget(rawTarget)) {
        return {
          kind: "open",
          lines: [
            `open ${JSON.stringify(rawTarget)}`,
            `done "Opened ${rawTarget}"`,
          ],
          summary: `Opened ${rawTarget}`,
        };
      }
    }

    return null;
  }
}
