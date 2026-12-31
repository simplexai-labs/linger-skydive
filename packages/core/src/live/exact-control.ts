import { getStrippedSecureIndices } from "../protocol/codec.js";
import type {
  AxElementEntry,
  AxElementsData,
  MediaFrameMetaData,
} from "../protocol/types.js";
import {
  isSensitiveOperation,
  type SafetyVerdict,
} from "../safety/safety-gate.js";
import { computeVisualDiffRatio } from "./frames.js";
import type { LiveFrame } from "./types.js";

type Rect = AxElementEntry["bounds"];
type Control = AxElementEntry & {
  role: "AXLink" | "AXTab" | "AXRadioButton";
  window_id: number;
};
const normalize = (s: string) =>
  s.normalize("NFKC").trim().replace(/\s+/gu, " ").toLowerCase();
function inside([x, y, w, h]: Rect, [l, t, width, height]: Rect): boolean {
  return (
    w > 0 &&
    h > 0 &&
    x >= l &&
    y >= t &&
    x + w <= l + width &&
    y + h <= t + height
  );
}

// Consume the entire utterance. Only remove words in a request prefix or
// a location modifier. Never recover a substring from a multi-action goal.
export function exactControlLabel(
  goal: string,
  app?: string,
): string | undefined {
  if (goal.length > 180 || /[\r\n]/u.test(goal)) return;
  const request = normalize(goal).replace(
    /^(?:(?:呃|嗯|哦|然后|接着|我说的是|我说是|我说|我们|麻烦你|你帮我|帮我|请)\s*,?\s*){0,6}/u,
    "",
  );
  const match =
    /^(?:(?:点击|点开|选择|切换到|切换回|切回|切到|点到|点|打开)(?:一下)?\s*|(?:please )?(?:click(?: on)?|select|switch to) )(.+)$/u.exec(
      request,
    );
  if (!match) return;
  let name = match[1]!.replace(/[。.!！]$/u, "").trim();
  const active = normalize(app ?? "");
  const location =
    /^(?:(?:这个|当前|这里的)?(?:页面|网页|窗口|界面)|([a-z][a-z0-9 ._-]{0,30})?浏览器)(?:上面|里面|上|里|中)的\s*/u.exec(
      name,
    );
  let matchedLocation = false;
  if (location) {
    const scope = location[1]?.trim();
    if (scope && active !== scope && !active.endsWith(" " + scope)) return;
    name = name.slice(location[0].length);
    matchedLocation = true;
  } else if (active) {
    // Also strip a leading location naming the currently frontmost app itself
    // (e.g. "日历上的年" when frontmost_app === "日历"), without hardcoding apps.
    const bare = name.replace(/^(?:这个|当前|我的)\s*/u, "");
    if (bare.startsWith(active)) {
      const rest = bare.slice(active.length);
      const appLoc = /^\s*(?:应用|软件|窗口)?(?:上面|里面|上|里|中)的\s*/u.exec(
        rest,
      );
      if (appLoc) {
        name = rest.slice(appLoc[0].length);
        matchedLocation = true;
      }
    }
  }
  if (request.startsWith("打开") && !matchedLocation) return;
  name = name.replace(/^(?:呃|嗯)\s*,?\s*/u, "").trim();
  if (request.startsWith("切")) name = name.replace(/^(?:那个|这个)\s*/u, "");
  if (!/^[\p{L}\p{N}][\p{L}\p{N} _-]{0,47}$/u.test(name) || unsafeLabel(name))
    return;
  return name;
}

function unsafeLabel(name: string) {
  return (
    isSensitiveOperation(name) ||
    /然后|接着|同时|再点|并|之后|顺便|取消|删除|支付|购买|转账|退出|重置|清空|提交|发送|确认|卸载|\b(?:and|then|or|cancel|delete|buy|pay|submit|confirm|erase|reset|remove|install|quit|send|sign out|log out)\b/u.test(
      name,
    )
  );
}

function label(el: AxElementEntry): string {
  // AXTreeCompactor preserves the link handle but renders its host. Never
  // send this descriptor to a model, follow its URL, or parse arbitrary Markdown.
  if (el.role === "AXLink") {
    const wrapped = /^\[([^[\]]+)\]\(https?:\/\/[a-z0-9.-]+\)$/iu.exec(el.name);
    if (wrapped) return normalize(wrapped[1]!);
  }
  return normalize(el.name);
}

function trusted(
  frame: LiveFrame,
  meta: MediaFrameMetaData,
  ax: AxElementsData,
): boolean {
  const rect = meta.active_display_rect;
  return (
    !frame.secureInput &&
    !meta.secure_input &&
    !meta.roi_rect &&
    !meta.roi_native_1x &&
    meta.resume_ready !== false &&
    ax.truncated === false &&
    !!ax.table_id &&
    ax.table_id !== "latest" &&
    !getStrippedSecureIndices(ax).size &&
    frame.companionSeq === meta.seq &&
    frame.frameGen === meta.frame_gen &&
    ax.frame_seq === meta.seq &&
    ax.target_pid > 0 &&
    ax.target_pid === meta.capture_pid &&
    !!ax.target_bundle_id &&
    ax.target_bundle_id === meta.frontmost_bundle_id &&
    (meta.capture_bundle_id === undefined ||
      ax.target_bundle_id === meta.capture_bundle_id) &&
    frame.activeDisplayId === meta.display_id &&
    !!frame.activeDisplayRect?.every((v, i) => v === rect[i]) &&
    meta.displays.some(
      (d) =>
        d.display_id === meta.display_id &&
        d.is_active &&
        d.rect?.every((v, i) => v === rect[i]),
    )
  );
}

// Chrome can expose a text leaf with menu/scroll actions under the link.
// Only collapse that duplicate, never a second control or text elsewhere.
// The native hit test checks the actual parent chain again at delivery.
export function isControlText(
  el: AxElementEntry,
  owner: AxElementEntry,
): boolean {
  return (
    el.role === "AXStaticText" &&
    el.parent_n === owner.n &&
    el.window_id === owner.window_id &&
    el.actions.every((a) => a === "AXShowMenu" || a === "AXScrollToVisible") &&
    inside(el.bounds, owner.bounds) &&
    (label(el) === label(owner) ||
      (owner.role === "AXLink" &&
        !!label(el) &&
        label(owner).startsWith(label(el) + " ") &&
        !unsafeLabel(label(owner))))
  );
}

function surface(
  frame: LiveFrame,
  meta: MediaFrameMetaData,
  ax: AxElementsData,
) {
  if (!trusted(frame, meta, ax)) return;
  let win: AxElementEntry | undefined;
  for (const el of ax.elements) {
    if (
      el.in_dialog ||
      ["AXSheet", "AXDialog", "AXPopover", "AXMenu"].includes(el.role)
    )
      return;
    if (el.role === "AXWindow") {
      if (win) return;
      win = el;
    }
  }
  return win?.window_id && win.window_id > 0 ? win : undefined;
}

// Only containing ancestors can explain an overlapping AXPress. A sibling
// overlay, a detached node or an ambiguous table must still block delivery.
function ancestry(target: AxElementEntry, byId: Map<number, AxElementEntry>) {
  const ancestors = new Set<AxElementEntry>();
  let node = target;
  while (node.role !== "AXWindow" && node.parent_n !== undefined) {
    const parent = byId.get(node.parent_n);
    if (
      !parent ||
      parent === target ||
      ancestors.has(parent) ||
      parent.window_id !== target.window_id
    )
      return;
    ancestors.add(parent);
    node = parent;
  }
  return ancestors;
}

function uniqueControl(
  name: string,
  win: AxElementEntry,
  rect: Rect,
  ax: AxElementsData,
): Control | undefined {
  const byId = new Map(ax.elements.map((el) => [el.n, el]));
  if (byId.size !== ax.elements.length) return;
  let target: AxElementEntry | undefined;
  for (const el of ax.elements) {
    if (el === win || label(el) !== name) continue;
    const candidate =
      el.role === "AXStaticText" && el.parent_n !== undefined
        ? byId.get(el.parent_n)
        : el;
    if (
      !candidate ||
      (candidate !== el && !isControlText(el, candidate)) ||
      (target && target !== candidate) ||
      (candidate.role !== "AXTab" &&
        candidate.role !== "AXLink" &&
        candidate.role !== "AXRadioButton")
    )
      return;
    target = candidate;
  }
  if (
    !target ||
    target.window_id !== win.window_id ||
    !inside(target.bounds, win.bounds) ||
    !inside(target.bounds, rect) ||
    target.is_cancel ||
    target.is_default
  )
    return;
  const ancestors = ancestry(target, byId);
  if (!ancestors) return;
  const [l, t, w, h] = target.bounds,
    cx = l + w / 2,
    cy = t + h / 2;
  for (const el of ax.elements) {
    if (el === target) continue;
    if (el === win || isControlText(el, target)) continue;
    if (label(el) === name) return;
    if (
      el.role === "AXGroup" &&
      ancestors.has(el) &&
      inside(target.bounds, el.bounds) &&
      !el.is_cancel &&
      !el.is_default &&
      !unsafeLabel(label(el)) &&
      el.actions.every((a) =>
        ["AXPress", "AXScrollToVisible", "AXShowMenu"].includes(a),
      )
    )
      continue;
    const [x, y, width, height] = el.bounds;
    if (
      cx >= x &&
      cy >= y &&
      cx <= x + width &&
      cy <= y + height &&
      (["AXButton", "AXTab", "AXLink", "AXRadioButton"].includes(el.role) ||
        el.actions.some((a) => a !== "AXScrollToVisible" && a !== "AXShowMenu"))
    )
      return;
  }
  return target as Control;
}

// The app may be a separately spoken qualifier, never the tail of a word.
// Segment only the ambiguous unspaced case, including dictation in scripts
// where words are normally written without intervening spaces.
let words: Intl.Segmenter | undefined;
function qualifiedView(name: string, app: string) {
  if (!app || name.length <= app.length || !name.endsWith(app)) return;
  const offset = name.length - app.length;
  const prefix = name.slice(0, offset);
  if (!prefix.endsWith(" ")) {
    if (typeof Intl.Segmenter !== "function") return;
    words ??= new Intl.Segmenter("und", { granularity: "word" });
    const parts = words.segment(name);
    const suffix = parts.containing(offset);
    if (
      suffix?.index !== offset ||
      !suffix.isWordLike ||
      !parts.containing(offset - 1)?.isWordLike
    )
      return;
  }
  const view = prefix.trimEnd();
  if (view && !unsafeLabel(view)) return view;
}

export function exactControl(
  name: string,
  frame: LiveFrame,
  meta: MediaFrameMetaData,
  ax: AxElementsData,
) {
  const win = surface(frame, meta, ax);
  if (!win) return;
  const rect = meta.active_display_rect;
  const literal = uniqueControl(name, win, rect, ax);
  if (literal) return usableControl(literal, win, ax);
  if (ax.elements.some((el) => label(el) === name)) return;
  if (name.length > 1 && /[呢呀啊吧]$/u.test(name)) {
    const stripped = name.slice(0, -1).trimEnd();
    if (stripped && !unsafeLabel(stripped)) {
      const particleTarget = uniqueControl(stripped, win, rect, ax);
      if (
        particleTarget?.role === "AXRadioButton" ||
        particleTarget?.role === "AXTab"
      ) {
        return usableControl(particleTarget, win, ax);
      }
    }
  }
  const view = qualifiedView(name, normalize(meta.frontmost_app ?? ""));
  if (!view) return;
  const target = uniqueControl(view, win, rect, ax);
  if (target?.role !== "AXRadioButton" && target?.role !== "AXTab") return;
  return usableControl(target, win, ax);
}

function usableControl(
  target: Control | undefined,
  win: AxElementEntry,
  ax: AxElementsData,
) {
  if (!target || target.enabled !== true || !target.actions.includes("AXPress"))
    return;
  if (
    target.role !== "AXLink" &&
    !["0", "1", "true", "false"].includes(target.value ?? "")
  )
    return;
  if (target.role === "AXRadioButton") {
    const group = target.selection_group;
    if (!group) return;
    const peers = ax.elements.filter((el) => el.selection_group === group);
    if (
      peers.length < 2 ||
      peers.filter(selectedControl).length !== 1 ||
      peers.some(
        (el) =>
          el.role !== "AXRadioButton" ||
          el.window_id !== win.window_id ||
          !["0", "1", "true", "false"].includes(el.value ?? ""),
      )
    )
      return;
  }
  return target;
}

export const selectedControl = (el: AxElementEntry) =>
  (el.role === "AXTab" || el.role === "AXRadioButton") &&
  (el.value === "1" || el.value === "true");

function wasCurrentPeer(target: Control, peer: AxElementEntry): boolean {
  if (
    peer.role !== "AXLink" ||
    peer.window_id !== target.window_id ||
    peer.enabled !== false ||
    peer.is_cancel ||
    peer.is_default ||
    !label(peer)
  )
    return false;
  const [x, y, w, h] = target.bounds,
    [l, t, width, height] = peer.bounds;
  // Aligned siblings, horizontal or vertical. An unrelated disabled link
  // elsewhere on the page does not establish a change of current selection.
  return (
    (Math.abs(t - y) < 3 &&
      Math.abs(height - h) < 3 &&
      Math.abs(l - x) >= Math.min(width, w) - 1) ||
    (Math.abs(l - x) < 3 &&
      Math.abs(width - w) < 3 &&
      Math.abs(t - y) >= Math.min(height, h) - 1)
  );
}

export function controlEvidence(
  target: Control,
  before: LiveFrame,
  original: AxElementsData,
  after: LiveFrame,
  meta: MediaFrameMetaData,
  fresh: AxElementsData,
): "confirmed" | "invalid" | "pending" {
  const win = surface(after, meta, fresh);
  if (!win || win.window_id !== target.window_id) return "invalid";
  const name = label(target);
  if (target.role !== "AXLink") {
    // The label is the resolved control's identity, not a second utterance.
    // Reinterpreting an app suffix here can credit a different selected view.
    const selected = usableControl(
      uniqueControl(name, win, meta.active_display_rect, fresh),
      win,
      fresh,
    );
    if (
      !selected ||
      selected.role !== target.role ||
      selected.ax_identifier !== target.ax_identifier ||
      !selected.bounds.every((v, i) => v === target.bounds[i])
    )
      return "invalid";
    return selectedControl(selected) ? "confirmed" : "pending";
  }
  if (before.width !== after.width || before.height !== after.height)
    return "invalid";
  if (meta.screen_unchanged_after_action === true) return "pending";
  const visible = (el: AxElementEntry) =>
    el.window_id === target.window_id &&
    inside(el.bounds, win.bounds) &&
    inside(el.bounds, meta.active_display_rect);
  // A navigation may replace the whole document. Require a new, visible
  // destination title, or a reciprocal state change in a navigation group.
  if (fresh.arrived_from) {
    const areas = fresh.elements.filter((el) => el.role === "AXWebArea");
    if (
      fresh.arrived_from.table_id !== original.table_id ||
      fresh.arrived_from.index !== target.n ||
      areas.length !== 1 ||
      !visible(areas[0]!)
    )
      return "invalid";
    return computeVisualDiffRatio(before.jpeg, after.jpeg) > 0
      ? "confirmed"
      : "pending";
  }
  const destination = (el: AxElementEntry) =>
    (el.role === "AXHeading" || el.role === "AXWebArea") &&
    visible(el) &&
    label(el) === name;
  const newTitle =
    !original.elements.some(destination) &&
    fresh.elements.filter(destination).length === 1;
  const now = uniqueControl(name, win, meta.active_display_rect, fresh);
  const switched =
    now?.role === "AXLink" &&
    now.enabled === false &&
    now.bounds.every((v, i) => Math.abs(v - target.bounds[i]!) <= 3) &&
    original.elements.some((peer) => {
      if (!wasCurrentPeer(target, peer) || !visible(peer)) return false;
      const next = uniqueControl(
        label(peer),
        win,
        meta.active_display_rect,
        fresh,
      );
      return (
        next?.role === "AXLink" &&
        next.enabled === true &&
        next.actions.includes("AXPress") &&
        next.bounds.every((v, i) => Math.abs(v - peer.bounds[i]!) <= 3)
      );
    });
  return (newTitle || switched) &&
    computeVisualDiffRatio(before.jpeg, after.jpeg) > 0
    ? "confirmed"
    : "pending";
}

export function permitsControl(verdict: SafetyVerdict | undefined): boolean {
  return (
    verdict?.outcome === "allow" &&
    (verdict.riskClass === "PROVABLY_SAFE_READONLY" ||
      (verdict.riskClass === "INTERACTIVE_STANDARD" &&
        verdict.reason === "standard_ui_interaction"))
  );
}
