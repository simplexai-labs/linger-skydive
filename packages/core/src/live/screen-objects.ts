import type { ResolvedCoordinateSpace } from "../display/composition.js";
import type { AxCandidateTable } from "../engine/ax-candidate-selector.js";
import type { AxElementEntry, MediaFrameMetaData } from "../protocol/types.js";
import type { LiveFrame } from "./types.js";
import { parseLiveCommand } from "./grammar.js";

type Box = AxElementEntry["bounds"];
// Normalized rectangles in the supplied JPEG, never global click coordinates.
export type ScreenTextLookup = (
  frame: LiveFrame,
  literal: string,
  signal: AbortSignal,
) => Promise<readonly Box[]>;
type Side = "left" | "right" | "top" | "bottom";
type Effect = "mark" | "activate";
export interface ScreenObject {
  readonly label: string;
  readonly bounds: Box;
  readonly source: "ax" | "ocr";
  readonly window?: number;
  readonly element?: AxElementEntry;
  readonly canSelect: boolean;
}

export function normal(s: string) {
  return s.normalize("NFKC").toLowerCase().trim().replace(/\s+/gu, " ");
}

export function inside(inner: Box, outer: Box) {
  const [x, y, w, h] = inner,
    [l, t, width, height] = outer;
  return (
    inner.every(Number.isFinite) &&
    w > 0 &&
    h > 0 &&
    x >= l &&
    y >= t &&
    x + w <= l + width &&
    y + h <= t + height
  );
}

function samePlace(a: Box, b: Box) {
  const [x, y, w, h] = a,
    [l, t, width, height] = b;
  const overlap =
    Math.max(0, Math.min(x + w, l + width) - Math.max(x, l)) *
    Math.max(0, Math.min(y + h, t + height) - Math.max(y, t));
  return overlap >= 0.8 * Math.min(w * h, width * height);
}

export function searchField(e: AxElementEntry) {
  return (
    e.role === "AXSearchField" ||
    (["AXTextField", "AXComboBox"].includes(e.role) &&
      /^(?:search|search box|search field|搜索|搜索框|搜索栏)$/iu.test(
        e.name.trim(),
      ))
  );
}
// Geometry and the original AX handle remain local. An OCR hit never acquires
// the ability to press an element, even when a control sits underneath it.
export function screenObjects(
  table: AxCandidateTable,
  meta: MediaFrameMetaData,
) {
  const list: ScreenObject[] = [];
  const windows = table.sanitizedAx.elements.filter(
    (e) => e.role === "AXWindow",
  );
  const add = (label: string, bounds: Box, element?: AxElementEntry) => {
    // The native AX compactor formats links as [label](origin).
    if (element?.role === "AXLink")
      label = /^\[(.+)\]\(https?:\/\/[^()\s]+\)$/iu.exec(label)?.[1] ?? label;
    label = normal(label);
    if (
      !label ||
      label.length > 180 ||
      !inside(bounds, meta.active_display_rect)
    )
      return;
    if (
      !element &&
      list.some((o) => o.label === label && samePlace(o.bounds, bounds))
    )
      return;
    const owners = windows.filter((w) => inside(bounds, w.bounds));
    const canSelect =
      !!element &&
      // A local exact match can inspect the full sanitized tree even when
      // the model's 51 candidate slots overflow.
      (element.role === "AXTab" ||
        element.role === "AXLink" ||
        searchField(element) ||
        element.role === "AXImage") &&
      element.enabled !== false &&
      !element.in_dialog &&
      !element.is_default &&
      !element.is_cancel &&
      (searchField(element) || element.actions.includes("AXPress"));
    list.push({
      label,
      bounds,
      ...(owners.length === 1 ? { window: owners[0]!.n } : {}),
      canSelect,
      source: element ? "ax" : "ocr",
      ...(element ? { element } : {}),
    });
  };
  for (const e of table.sanitizedAx.elements) {
    if (
      !e.in_dialog &&
      (!e.is_focused_editable || searchField(e)) &&
      (searchField(e) ||
        !/AX(?:TextArea|TextField|Window|Application|ScrollBar)$/u.test(e.role))
    )
      add(
        e.name ||
          (e.role === "AXSearchField"
            ? "search field"
            : e.role === "AXImage"
              ? "image"
              : ""),
        e.bounds,
        e,
      );
  }
  for (const v of meta.visual_labels ?? []) add(v.text, v.bounds);
  return { list, add };
}

// Normalized image region for the working display. Secondary tiles are
// previews only. They must never supply evidence for the active surface.
export function viewport(
  meta: MediaFrameMetaData,
  frame: LiveFrame,
): Box | undefined {
  const raw = frame.rawTiles ?? meta.tiles;
  const tiles = raw ?? frame.tiles;
  if (!tiles?.length) return [0, 0, 1, 1];
  const primary = tiles[0]!;
  if (primary.display_id !== meta.display_id) return;
  const width = raw ? (frame.sourceWidth ?? meta.width) : frame.width;
  const height = raw ? (frame.sourceHeight ?? meta.height) : frame.height;
  const [x, y, w, h] = primary.pixel_rect;
  if (!inside(primary.pixel_rect, [0, 0, width, height])) return;
  if (
    tiles.slice(1).some((tile) => {
      const [a, b, c, d] = tile.pixel_rect;
      return a < x + w && b < y + h && a + c > x && b + d > y;
    })
  )
    return;
  return [x / width, y / height, w / width, h / height];
}
export function fromImage(
  box: Box,
  meta: MediaFrameMetaData,
  frame: LiveFrame,
): Box | undefined {
  const view = viewport(meta, frame);
  if (!view || !inside(box, view)) return;
  const [x, y, w, h] = box,
    [vx, vy, vw, vh] = view,
    [rx, ry, rw, rh] = meta.active_display_rect;
  return [
    rx + ((x - vx) * rw) / vw,
    ry + ((y - vy) * rh) / vh,
    (w * rw) / vw,
    (h * rh) / vh,
  ];
}

const sideWords: Record<string, Side> = {
  左: "left",
  右: "right",
  上: "top",
  下: "bottom",
  left: "left",
  right: "right",
  top: "top",
  bottom: "bottom",
};
function reference(raw: string) {
  const scoped = /^(.+?)(?:里|内|中)的(.+)$/u.exec(raw);
  let name = (scoped?.[2] ?? raw)
    .trim()
    .replace(/^the /u, "")
    .replace(/(?:(?:这个|那个)?(?:标签页|选项卡)| tab)$/u, "")
    .trim();
  const side =
    /^(?:([左右上下])(?:边|侧|面)(?:的)?|(left|right|top|bottom)(?:most)? )\s*/u.exec(
      name,
    );
  if (side) name = name.slice(side[0].length);
  name = name.replace(/^[「“"'](.+)[」”"']$/u, "$1").trim();
  return {
    name,
    scope: scoped?.[1],
    side: side ? sideWords[side[1] ?? side[2]!] : undefined,
  };
}

// Only accept a complete relation to one object. Never strip an arbitrary
// qualifier such as a window or section name to force a substring match.
export function directRequest(text: string) {
  const activation =
    /^(?:点击|点一下|点开|点|打开(?:这个)?页面上的|切换?到|选择|click |select |switch to )\s*(.+)$/u.exec(
      text,
    ) ?? /^(?:去|打开)(.+(?:标签页|选项卡))$/u.exec(text);
  const annotation =
    /^(?:(?:用红色?)?圈(?:出来|一下|出|住|上)?|标(?:出来|一下|出|注)|指(?:出|一下)|circle |highlight |point (?:at|to) |show me where )\s*(.+)$/u.exec(
      text,
    ) ??
    /^(?:把|将)?(.+?)(?:用笔)?(?:圈起来|标出来|圈出来|标注出来)$/u.exec(text);
  const raw = (activation ?? annotation)?.[1];
  if (!raw) return;
  const effect: Effect = activation ? "activate" : "mark";
  const ref = reference(
    effect === "activate"
      ? raw.replace(/^(?:这个)?(?:页面|网页|屏幕)上的/u, "")
      : raw,
  );
  if (!ref.name) return;
  return { ...ref, effect };
}

// The wire representation is flat. Only an explicit, uniquely bounded region
// can narrow a request. Never infer a parent from traversal order or proximity.
export function objectsInScope(
  list: ScreenObject[],
  nodes: readonly AxElementEntry[],
  scope: string | undefined,
  app: string,
) {
  if (!scope) return list;
  if (normal(app) === scope) return list.filter((o) => o.window !== undefined);
  const toolbar = /^(?:工具栏|toolbar)$/u.test(scope);
  const named = /^(.+?)(?:这|那)?(行|列|分组|区域)$/u.exec(scope);
  if (!toolbar && !named) return [];
  const roles = toolbar
    ? ["AXToolbar"]
    : named?.[2] === "行"
      ? ["AXRow"]
      : named?.[2] === "列"
        ? ["AXColumn"]
        : ["AXGroup", "AXScrollArea", "AXTable", "AXList", "AXOutline"];
  const areas = nodes.filter(
    (e) =>
      roles.includes(e.role) &&
      !e.in_dialog &&
      (toolbar || normal(e.name) === named?.[1]?.trim()),
  );
  if (areas.length !== 1) return [];
  const area = areas[0]!;
  const owners = nodes.filter(
    (e) => e.role === "AXWindow" && inside(area.bounds, e.bounds),
  );
  if (owners.length !== 1 || area.enabled === false) return [];
  return list.filter(
    (o) =>
      o.window === owners[0]!.n &&
      o.element?.n !== area.n &&
      inside(o.bounds, area.bounds),
  );
}

export function resolveObject(
  list: ScreenObject[],
  ref: ReturnType<typeof reference>,
) {
  let hits = list.filter((o) => o.label === ref.name);
  if (!hits.length && !ref.side) {
    if (/^(?:搜索框|搜索栏|search (?:box|field|bar))$/u.test(ref.name))
      hits = list.filter((o) => o.element && searchField(o.element));
    else if (/^[a-z]{3,}$/u.test(ref.name))
      hits = list.filter(
        (o) =>
          o.element?.role === "AXLink" &&
          (o.label === ref.name + "s" || o.label + "s" === ref.name),
      );
  }
  if (!ref.side) return hits.length === 1 ? hits[0] : undefined;
  const axis = ref.side === "left" || ref.side === "right" ? 0 : 1;
  const reverse = ref.side === "right" || ref.side === "bottom";
  const edge = (o: ScreenObject) => o.bounds[axis];
  hits.sort((a, b) => (edge(a) - edge(b)) * (reverse ? -1 : 1));
  const [a, b] = hits;
  if (!a || !b || hits.some((o) => o.window !== a.window)) return;
  // Demand actual separation, not one pixel of layout jitter.
  if (
    reverse
      ? edge(b) + b.bounds[axis + 2]! > edge(a)
      : edge(a) + a.bounds[axis + 2]! > edge(b)
  )
    return;
  return a;
}

// Replace the matched noun before classifying a paraphrase. No arbitrary AX
// label, scope, field value, coordinate or OCR sentence goes to the scorer.
export function maskedReference(text: string, list: ScreenObject[]) {
  const hits = list.filter(
    (o) => o.label.length >= 2 && text.includes(o.label),
  );
  if (hits.length !== 1) return;
  const object = hits[0]!;
  const utterance = text.replace(object.label, "【目标】");
  const remaining = utterance.replace("【目标】", "");
  // Unknown modifiers and nested scopes require the visual planner.
  if (
    !remaining ||
    !/^(?:[\s,，?？]|请|帮|我|给|把|将|你|的|用|一个|一下|笔|圈|标|注|点|出来|出|画|告诉|写|指|位置|在|哪|里|儿|看|显示|show|me|where|is|it|without|clicking|point|to|find|the|please)+$/u.test(
      remaining,
    )
  )
    return;
  return { object, utterance };
}

export function markObject(
  target: ScreenObject,
  meta: MediaFrameMetaData,
  frame: LiveFrame,
  space: ResolvedCoordinateSpace,
) {
  const [x, y, w, h] = target.bounds,
    [l, t, width, height] = meta.active_display_rect;
  if (!inside(target.bounds, meta.active_display_rect)) return;
  const view = viewport(meta, frame);
  if (!view) return;
  const [vx, vy, vw, vh] = view;
  const iw = space === "norm1000" ? 1000 : frame.width,
    ih = space === "norm1000" ? 1000 : frame.height;
  const sx = (iw * vw) / width,
    sy = (ih * vh) / height;
  const coords = [
    vx * iw + (x + w / 2 - l) * sx,
    vy * ih + (y + h / 2 - t) * sy,
    Math.min(w / 2 + 5, x + w / 2 - l, l + width - x - w / 2) * sx,
    Math.min(h / 2 + 4, y + h / 2 - t, t + height - y - h / 2) * sy,
  ].map(Math.round);
  if (coords.some((v) => v <= 0 || !Number.isSafeInteger(v))) return;
  const cmd = parseLiveCommand(
    "ellipse " + coords.join(" ") + " 0 color=coral width=4",
  );
  return cmd?.kind === "overlay" ? cmd : undefined;
}

// Use the visible layout, never traversal order or guessed model coordinates.
export function gridIndex(name: string) {
  const m =
    /^第?([一二三四五六七八九十两]|\d{1,2})行的?第?([一二三四五六七八九十两]|\d{1,2})(?:张|个|列的?)?(?:图片|照片|图像|缩略图|图)$/u.exec(
      name,
    );
  if (!m) return;
  const index = (s: string) =>
    Number(s) || "〇一二三四五六七八九十".indexOf(s.replace("两", "二"));
  return { row: index(m[1]!), column: index(m[2]!) };
}
export function imageTile(
  list: ScreenObject[],
  index: { row: number; column: number },
) {
  const images = list
    .filter(
      (o) =>
        o.element?.role === "AXImage" && o.bounds[2] >= 32 && o.bounds[3] >= 32,
    )
    .sort((a, b) => a.bounds[1] - b.bounds[1]);
  const rows: ScreenObject[][] = [];
  for (const image of images) {
    const row = rows.at(-1);
    const anchor = row?.[0];
    if (
      !row ||
      !anchor ||
      image.bounds[1] >= anchor.bounds[1] + anchor.bounds[3] * 0.6
    )
      rows.push([image]);
    else row.push(image);
  }
  const row = rows.filter((items) => items.length >= 2)[index.row - 1];
  if (!row) return;
  row.sort((a, b) => a.bounds[0] - b.bounds[0]);
  const tile = row[index.column - 1];
  if (
    !tile ||
    row.some(
      (o, i) =>
        o.window !== tile.window ||
        (i > 0 && row[i - 1]!.bounds[0] + row[i - 1]!.bounds[2] > o.bounds[0]),
    )
  )
    return;
  if (tile.canSelect) return tile;
  // AX images are frequently children of pressable links. The link must
  // belong to this one tile, not an entire card group.
  const parents = list.filter(
    (o) =>
      o.window === tile.window &&
      o.element?.role === "AXLink" &&
      o.canSelect &&
      inside(tile.bounds, o.bounds) &&
      o.bounds[2] <= tile.bounds[2] * 1.3 &&
      o.bounds[3] <= tile.bounds[3] * 1.6,
  );
  return parents.length === 1 ? parents[0] : undefined;
}
