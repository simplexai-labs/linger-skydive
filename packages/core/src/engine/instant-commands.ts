import type { MediaFrameMetaData } from "../protocol/types.js";

const NOTCH_PX = 120;
const PAGE_FRACTION = 0.85;
const REPEAT_SCROLL_WINDOW_MS = 15_000;
const MAX_INSTANT_CHARS = 200;

const CONJUNCTION_OR_PUNCT_RE =
  /\b(?:and|then|in|into|on|onto|to|with|for|from|at|about|after|before|until|so|that|which|if)\b|[,;:!?]/i;

const POLITE_PREFIX_RE =
  /^(?:(?:hey\s+skydive|skydive|please|can\s+you|could\s+you|would\s+you)\s+)+/i;

const RESERVED_OPEN_NOUNS = new Set([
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
  // Reject non-ASCII / natural-language phrases so ambiguous localized UI requests
  // never bypass AX / VLM resolution [D1-03].
  if (!/^[A-Za-z0-9 ._-]+$/.test(rawTarget)) {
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

  // Rounding the final pixel up to the extent would hit the next display.
  const width = space === "norm1000" ? 1000 : frameMeta.width;
  const height = space === "norm1000" ? 1000 : frameMeta.height;
  return {
    x: Math.min(width - 1, Math.round(normX * width)),
    y: Math.min(height - 1, Math.round(normY * height)),
    inFrame,
    pageHeight: Math.max(200, Math.round(frameMeta.height)),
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

    const stripped = trimmed
      .replace(POLITE_PREFIX_RE, "")
      .replace(/\.+$/g, "")
      .trim();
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
    const openMatch = /^open\s+(.+)$/i.exec(stripped);
    if (openMatch?.[1]) {
      const rawTarget = openMatch[1].replace(/^["']|["']$/g, "").trim();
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
