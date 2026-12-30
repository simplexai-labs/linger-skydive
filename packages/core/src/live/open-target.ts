import type { LiveCommand, LiveActionResult } from "./types.js";
import type { LiveTargetOs } from "./prompts.js";
import type {
  ComputerCommandResultsData,
  MediaFrameMetaData,
} from "../protocol/types.js";

/**
 * Common Chinese/English macOS application aliases -> macOS `.app` bundle names.
 */
export const MAC_APP_ALIASES: Readonly<Record<string, string>> = Object.freeze({
  微信: "WeChat",
  wechat: "WeChat",
  浏览器: "Google Chrome",
  谷歌浏览器: "Google Chrome",
  chrome: "Google Chrome",
  "google chrome": "Google Chrome",
  safari: "Safari",
  safari浏览器: "Safari",
  访达: "Finder",
  finder: "Finder",
  终端: "Terminal",
  terminal: "Terminal",
  备忘录: "Notes",
  notes: "Notes",
  系统设置: "System Settings",
  设置: "System Settings",
  settings: "System Settings",
  "system settings": "System Settings",
  "system preferences": "System Settings",
  计算器: "Calculator",
  calculator: "Calculator",
  日历: "Calendar",
  calendar: "Calendar",
  邮件: "Mail",
  mail: "Mail",
  音乐: "Music",
  网易云音乐: "NeteaseMusic",
  飞书: "Lark",
  lark: "Lark",
  feishu: "Lark",
  钉钉: "DingTalk",
  vscode: "Visual Studio Code",
  "vs code": "Visual Studio Code",
  code: "Visual Studio Code",
  预览: "Preview",
  preview: "Preview",
  活动监视器: "Activity Monitor",
  信息: "Messages",
  messages: "Messages",
  wps: "wpsoffice",
  "wps office": "wpsoffice",
  wpsoffice: "wpsoffice",
  powerpoint: "Microsoft PowerPoint",
  ppt: "Microsoft PowerPoint",
  无边记: "Freeform",
  freeform: "Freeform",
  画板: "Freeform",
  白板: "Freeform",
});

export const WINDOWS_APP_ALIASES: Readonly<Record<string, string>> =
  Object.freeze({
    calc: "Calculator",
    calculator: "Calculator",
    计算器: "Calculator",
    notepad: "Notepad",
    记事本: "Notepad",
    备忘录: "Notepad",
    notes: "Notepad",
    mspaint: "Paint",
    paint: "Paint",
    "ms paint": "Paint",
    画图: "Paint",
    画板: "Paint",
    白板: "Paint",
    explorer: "Explorer",
    "file explorer": "Explorer",
    "windows explorer": "Explorer",
    文件资源管理器: "Explorer",
    资源管理器: "Explorer",
    访达: "Explorer",
    finder: "Explorer",
    chrome: "Google Chrome",
    "google chrome": "Google Chrome",
    谷歌浏览器: "Google Chrome",
    浏览器: "Google Chrome",
    browser: "Google Chrome",
    msedge: "Microsoft Edge",
    edge: "Microsoft Edge",
    "microsoft edge": "Microsoft Edge",
    code: "Visual Studio Code",
    vscode: "Visual Studio Code",
    "vs code": "Visual Studio Code",
    "visual studio code": "Visual Studio Code",
    wt: "Windows Terminal",
    "windows terminal": "Windows Terminal",
    终端: "Windows Terminal",
    terminal: "Windows Terminal",
    微信: "WeChat",
    wechat: "WeChat",
    飞书: "Lark",
    lark: "Lark",
    feishu: "Lark",
    钉钉: "DingTalk",
    dingtalk: "DingTalk",
    slack: "Slack",
    spotify: "Spotify",
    notion: "Notion",
    outlook: "Outlook",
    olk: "Outlook",
    mail: "Outlook",
    邮件: "Outlook",
    calendar: "Outlook",
    日历: "Outlook",
    settings: "Settings",
    "windows settings": "Settings",
    "system settings": "Settings",
    "system preferences": "Settings",
    系统设置: "Settings",
    系统偏好设置: "Settings",
    设置: "Settings",
    control: "Control Panel",
    "control panel": "Control Panel",
    控制面板: "Control Panel",
  });

export function resolveWindowsAppName(rawName: string): string {
  const trimmed = rawName.trim();
  if (!trimmed) return trimmed;
  const collapsed = trimmed.replace(/\s+/gu, " ");
  const lower = collapsed.toLowerCase();
  const direct = WINDOWS_APP_ALIASES[collapsed] ?? WINDOWS_APP_ALIASES[lower];
  if (typeof direct === "string") return direct;
  const noSuffix = collapsed.replace(/\.(?:exe|app)$/i, "").trim();
  const lowerNoSuffix = noSuffix.toLowerCase();
  const mapped =
    WINDOWS_APP_ALIASES[noSuffix] ?? WINDOWS_APP_ALIASES[lowerNoSuffix];
  if (typeof mapped === "string") return mapped;
  if (
    /\.(?:exe|app)$/i.test(collapsed) &&
    !/[/\\:]/.test(collapsed) &&
    noSuffix.length > 0
  ) {
    return noSuffix;
  }
  return trimmed;
}

export function resolveMacAppName(rawName: string): string {
  const trimmed = rawName.trim();
  if (!trimmed) return trimmed;
  const direct =
    MAC_APP_ALIASES[trimmed] ?? MAC_APP_ALIASES[trimmed.toLowerCase()];
  if (typeof direct === "string") return direct;
  const noSuffix = trimmed.replace(/\.app$/i, "").trim();
  const mapped =
    MAC_APP_ALIASES[noSuffix] ?? MAC_APP_ALIASES[noSuffix.toLowerCase()];
  return typeof mapped === "string" ? mapped : trimmed;
}

const MAC_BUNDLES = new Map([
  ["safari", "com.apple.Safari"],
  ["finder", "com.apple.finder"],
  ["terminal", "com.apple.Terminal"],
  ["notes", "com.apple.Notes"],
  ["system settings", "com.apple.systempreferences"],
  ["calculator", "com.apple.calculator"],
  ["calendar", "com.apple.iCal"],
  ["mail", "com.apple.mail"],
  ["music", "com.apple.Music"],
  ["preview", "com.apple.Preview"],
  ["activity monitor", "com.apple.ActivityMonitor"],
  ["messages", "com.apple.MobileSMS"],
  ["freeform", "com.apple.freeform"],
  ["textedit", "com.apple.TextEdit"],
  ["google chrome", "com.google.Chrome"],
  ["visual studio code", "com.microsoft.VSCode"],
]);

/** URL serialization strips explicit default ports and may change the path.
 * Use the parser to validate, then preserve the exact target on the wire. */
export function normalizedHttpUrl(value: string): string | undefined {
  const raw = value.trim();
  const parts = /^(https?):\/\/([^/?#]+)([/?#].*)?$/iu.exec(raw);
  if (!parts || /[\s\\\p{Cc}]/u.test(raw) || parts[2]!.includes("@")) return;
  try {
    const url = new URL(raw);
    if (!url.hostname || url.username || url.password) return;
    const suffix = parts[3] ?? "";
    return parts[1]!.toLowerCase() + "://" + parts[2]!.toLowerCase() + suffix;
  } catch {
    return;
  }
}

export function openUrlKey(raw: string): string {
  const normalized = normalizedHttpUrl(raw);
  if (!normalized) return raw.trim();
  return normalized.replace(/^(https?:\/\/[^/?#]+)\/(?=[?#]|$)/u, "$1");
}

export function isOpen(cmd: LiveCommand): boolean {
  return cmd.verb === "open_app" || cmd.verb === "open_url";
}

/** Observing, hovering and switching displays do not consume a launch binding. */
export function consumesOpenProof(command: LiveCommand): boolean {
  return (
    command.kind === "gui" &&
    !isOpen(command) &&
    !["move", "wait", "switch_display", "scroll"].includes(command.verb)
  );
}

export function openCommandKey(cmd: LiveCommand, os: LiveTargetOs): string {
  if (cmd.verb === "open_url")
    return "open_url:" + openUrlKey(String(cmd.args.url ?? ""));
  const raw = String(cmd.args.app ?? "").trim();
  // A path is not an application alias. Preserve its case and directory.
  if (/[/\\:]/u.test(raw)) return "open_app:" + raw;
  const app =
    os === "windows"
      ? resolveWindowsAppName(raw)
      : os === "macos"
        ? resolveMacAppName(raw)
        : raw;
  const name = app.toLowerCase().replace(/\.app$/u, "");
  return (
    "open_app:" +
    (os === "macos" ? (MAC_BUNDLES.get(name)?.toLowerCase() ?? name) : name)
  );
}

export function verifiedOpen(
  result: Pick<LiveActionResult, "command" | "ok" | "openProof">,
): boolean {
  const proof = result.openProof;
  return (
    result.ok &&
    !!proof &&
    proof.kind === (result.command.verb === "open_url" ? "url" : "app") &&
    proof.commandId.length > 0 &&
    Number.isSafeInteger(proof.pid) &&
    proof.pid > 1 &&
    Number.isSafeInteger(proof.windowId) &&
    proof.windowId > 0 &&
    Number.isSafeInteger(proof.frameSeq) &&
    proof.frameSeq > 0
  );
}

/** Only consume the result matched by the command waiter. The URL itself
 * remains with the companion. A newer frame can contradict a nominal success.
 */
export function verifyOpenArrival(input: {
  cmd: LiveCommand;
  os: LiveTargetOs;
  receipt: ComputerCommandResultsData;
  commandId: string;
  priorSeq: number;
  priorGen: number;
  epoch: number | undefined;
  meta: MediaFrameMetaData | undefined;
  strict: boolean;
}): LiveActionResult["openProof"] {
  const {
    cmd,
    os,
    receipt,
    meta,
    commandId,
    priorSeq,
    priorGen,
    strict,
    epoch,
  } = input;
  if (
    !receipt.ok ||
    receipt.cmd_id !== commandId ||
    receipt.status === "error" ||
    receipt.status === "skipped" ||
    receipt.error ||
    (receipt.code && receipt.code !== "ok") ||
    (receipt.lease_epoch !== undefined && receipt.lease_epoch !== epoch) ||
    !meta ||
    meta.seq <= priorSeq ||
    meta.frame_gen < priorGen ||
    meta.secure_input ||
    meta.roi_rect ||
    meta.peek_static ||
    meta.seq < (receipt.post_state?.settled_frame_seq ?? 0)
  )
    return;
  const pid = meta.capture_pid,
    windowId = meta.capture_window_id;
  const bundle = meta.capture_bundle_id;
  if (
    !pid ||
    pid <= 1 ||
    !windowId ||
    !bundle ||
    meta.frontmost_bundle_id !== bundle
  )
    return;
  const kind = cmd.verb === "open_url" ? "url" : "app";
  const native = receipt.observed;
  const app = resolveMacAppName(String(cmd.args.app ?? ""))
    .toLowerCase()
    .replace(/\.app$/u, "");
  const expected =
    kind === "app" && os === "macos" ? MAC_BUNDLES.get(app) : undefined;
  if (expected && expected.toLowerCase() !== bundle.toLowerCase()) return;
  if (strict) {
    if (
      meta.seq !== receipt.post_state?.settled_frame_seq ||
      meta.verification_cmd_id !== commandId ||
      meta.tile_budget_tier !== "standard" ||
      native?.open_verified !== kind ||
      native.open_pid !== String(pid) ||
      native.open_window_id !== String(windowId) ||
      (native.open !== undefined && native.open !== bundle)
    )
      return;
  } else if (!expected || kind !== "app") return;
  return { commandId, kind, pid, windowId, frameSeq: meta.seq };
}
