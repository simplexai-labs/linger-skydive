import { isInActiveImage, isPressTarget } from "../display/composition.js";
import {
  getStrippedSecureIndices,
  isProtectedBundleId,
  type AxElementEntry,
  type AxElementsData,
  type MediaFrameMetaData,
  type VisualLabel,
} from "../protocol/index.js";
import { isHighRiskActionElement } from "../safety/safety-gate.js";

/** One observed relation, never a list of future commands or coordinates. */
export interface ElementMatch {
  readonly kind: "element";
  readonly source: number;
  readonly button: number;
  readonly choices: ReadonlySet<string>;
  readonly path?: {
    readonly heading: string;
    readonly remaining: readonly string[];
  };
  readonly bounds: AxElementEntry["bounds"];
  readonly name: string;
  readonly scope: string;
  readonly tableId: string;
  readonly frameSeq: number;
}

type Bounds = AxElementEntry["bounds"];

export interface DrawingSurface {
  readonly area: Bounds;
  readonly owner: string;
}

export interface VisualMatch {
  readonly kind: "visual";
  readonly owner: string;
  readonly frameSeq: number;
  readonly name: string;
  readonly scope: string;
  readonly cue: Bounds;
  readonly cueText: string;
  readonly bounds: Bounds;
  readonly slots: readonly Bounds[];
}

export type FollowMatch = ElementMatch | VisualMatch;

export interface ActiveFollow {
  readonly match: FollowMatch;
  readonly limit: number;
  readonly acknowledged: number;
  readonly recheck?: boolean;
}

type Box = Pick<AxElementEntry, "bounds">;

function overlaps(a: Box, b: Box): boolean {
  const [x, y, w, h] = a.bounds;
  const [u, v, r, s] = b.bounds;
  return x < u + r && u < x + w && y < v + s && v < y + h;
}

function contains(outer: Box, inner: Box): boolean {
  const [x, y, w, h] = outer.bounds;
  const [a, b, c, d] = inner.bounds;
  return c > 0 && d > 0 && a >= x && b >= y && a + c <= x + w && b + d <= y + h;
}

// Equal-size controls in unrelated panels must not be part of the same set.
function connected(
  buttons: readonly AxElementEntry[],
  start: AxElementEntry,
): boolean {
  const found = new Set([start]);
  for (const button of found) {
    const [x, y, w, h] = button.bounds;
    for (const other of buttons) {
      const [a, b] = other.bounds;
      if (
        (Math.abs(x - a) <= 2 && Math.abs(y - b) <= h * 1.6) ||
        (Math.abs(y - b) <= 2 && Math.abs(x - a) <= w * 1.6)
      )
        found.add(other);
    }
  }
  return found.size === buttons.length;
}

interface ButtonPanel {
  readonly heading: AxElementEntry;
  readonly buttons: readonly AxElementEntry[];
  readonly scope: string;
}

/** A single list of navigation choices, never a form, toolbar, or dialog. */
export function buttonPanel(
  table: AxElementsData,
  meta: MediaFrameMetaData,
): ButtonPanel | undefined {
  const window = visibleWindow(table, meta);
  if (!window || meta.tile_budget_tier === "inspect") return;
  const areas = table.elements.filter((e) => e.role === "AXWebArea");
  const area = areas[0];
  if (!area || areas.length !== 1 || !contains(window, area)) return;
  const inside = table.elements.filter(
    (e) => e !== window && e !== area && overlaps(area, e),
  );
  const headings = inside.filter((e) => e.role === "AXHeading");
  const heading = headings[0];
  if (
    !heading ||
    headings.length !== 1 ||
    !heading.name ||
    !contains(area, heading) ||
    !isInActiveImage(heading, meta) ||
    isPressTarget(heading)
  )
    return;
  if (
    inside.some(
      (e) =>
        ![
          "AXHeading",
          "AXGroup",
          "AXStaticText",
          "AXButton",
          "AXImage",
        ].includes(e.role) ||
        (e.role !== "AXButton" && isPressTarget(e)),
    )
  )
    return;
  const buttons = inside
    .filter((e) => e.role === "AXButton")
    .sort((a, b) => a.bounds[1] - b.bounds[1]);
  const first = buttons[0];
  if (
    !first ||
    buttons.length < 2 ||
    new Set(buttons.map((b) => b.name)).size !== buttons.length
  )
    return;
  // A warning, explanation or illustration in the menu column changes
  // the decision. Static copies of the heading and button captions do not.
  const column: Box = {
    bounds: [first.bounds[0], area.bounds[1], first.bounds[2], area.bounds[3]],
  };
  const rows = [heading, ...buttons];
  if (
    inside.some(
      (e) =>
        (e.role === "AXStaticText" || e.role === "AXImage") &&
        (e.name || overlaps(column, e)) &&
        !rows.some(
          (row) =>
            (!e.name || e.name === row.name) &&
            row.bounds[0] - 2 <= e.bounds[0] &&
            row.bounds[1] - 2 <= e.bounds[1] &&
            row.bounds[0] + row.bounds[2] + 2 >= e.bounds[0] + e.bounds[2] &&
            row.bounds[1] + row.bounds[3] + 2 >= e.bounds[1] + e.bounds[3],
        ),
    )
  )
    return;
  for (const [i, b] of buttons.entries()) {
    const [x, y, w, h] = b.bounds;
    const prev = buttons[i - 1] ?? heading;
    // Accessibility coordinates round to whole points at touching edges.
    if (
      !b.enabled ||
      !b.name ||
      b.name.length > 80 ||
      isHighRiskActionElement(b) ||
      !contains(area, b) ||
      !isInActiveImage(b, meta) ||
      Math.abs(x - first.bounds[0]) > 2 ||
      Math.abs(w - first.bounds[2]) > 2 ||
      Math.abs(h - first.bounds[3]) > 2 ||
      y < prev.bounds[1] + prev.bounds[3] - 1
    )
      return;
  }
  return {
    heading,
    buttons,
    scope: JSON.stringify([
      "path",
      meta.frame_gen,
      meta.display_id,
      meta.active_display_rect,
      table.target_pid,
      table.target_bundle_id,
      window.name,
      window.bounds,
      area.name,
      area.bounds,
    ]),
  };
}

/** Validate the provenance of structured label data, without inferring intent. */
export function hasPathLabels(
  request: string,
  labels: readonly string[],
): boolean {
  const segments = new Intl.Segmenter(undefined, {
    granularity: "word",
  }).segment(request);
  let offset = 0;
  for (const label of labels) {
    const start = request.indexOf(label, offset);
    if (start < 0 || segments.containing(start)?.index !== start) return false;
    offset = start + label.length;
    if (
      offset < request.length &&
      segments.containing(offset)?.index !== offset
    )
      return false;
  }
  return true;
}

export function bindPath(
  table: AxElementsData,
  meta: MediaFrameMetaData,
  button: number | string,
  remaining: readonly string[],
): ElementMatch | undefined {
  const panel = buttonPanel(table, meta);
  if (!panel) return;
  const selected = panel.buttons.find((b) =>
    typeof button === "number" ? b.n === button : b.name === button,
  );
  if (!selected) return;
  const choices = new Set(panel.buttons.map((b) => b.name));
  if (
    selected.name === panel.heading.name ||
    remaining.some(
      (name) =>
        choices.has(name) ||
        name === panel.heading.name ||
        isHighRiskActionElement({ ...selected, name }),
    )
  )
    return;
  return {
    kind: "element",
    source: panel.heading.n,
    button: selected.n,
    choices,
    bounds: selected.bounds,
    name: selected.name,
    scope: panel.scope,
    tableId: table.table_id,
    frameSeq: table.frame_seq,
    path: { heading: panel.heading.name, remaining },
  };
}

export function currentBinding(
  prior: ElementMatch,
  table: AxElementsData,
  meta: MediaFrameMetaData,
): ElementMatch | undefined {
  return prior.path
    ? bindPath(table, meta, prior.name, prior.path.remaining)
    : findFollowMatch(table, meta);
}

/** Only offer a single, unambiguous binding that the model can see in full. */
function visibleWindow(
  table: AxElementsData,
  meta: MediaFrameMetaData,
  region?: Box,
): AxElementEntry | undefined {
  if (
    table.truncated ||
    getStrippedSecureIndices(table).size ||
    !meta.capture_pid ||
    meta.capture_pid !== table.target_pid ||
    !meta.capture_bundle_id ||
    meta.capture_bundle_id !== table.target_bundle_id ||
    meta.frontmost_bundle_id !== table.target_bundle_id ||
    isProtectedBundleId(meta.capture_bundle_id) ||
    meta.secure_input ||
    meta.capture_monotonic_ms === undefined ||
    table.frame_seq > meta.seq ||
    new Set(table.elements.map((e) => e.n)).size !== table.elements.length
  )
    return;

  // macOS can list the traffic-light controls as a separate window.
  // For a single drawing surface, every intersecting window must count.
  const windows = table.elements.filter(
    (e) => e.role === "AXWindow" && (!region || overlaps(e, region)),
  );
  return windows.length === 1 ? windows[0] : undefined;
}

export function findFollowMatch(
  table: AxElementsData,
  meta: MediaFrameMetaData,
): ElementMatch | undefined {
  const window = visibleWindow(table, meta);
  if (!window || meta.tile_budget_tier === "inspect") return;
  const visible = table.elements.filter((e) => isInActiveImage(e, meta));
  const controls = visible.filter(isPressTarget);
  const buttons = controls.filter((e) => e.role === "AXButton");
  const sources = visible.filter(
    (e) =>
      (e.role === "AXHeading" || e.role === "AXStaticText") &&
      e.name.length > 0 &&
      e.name.length <= 80 &&
      !e.actions.includes("AXPress") &&
      contains(window, e) &&
      !controls.some((b) => overlaps(b, e)),
  );
  let result: ElementMatch | undefined;
  for (const source of sources) {
    const hits = buttons.filter((e) => e.name && source.name.includes(e.name));
    const hit = hits[0];
    if (hits.length !== 1 || !hit) continue;
    const parts = source.name.split(hit.name);
    if (parts.length !== 2) continue;
    const group = buttons.filter(
      ({ bounds }) =>
        Math.abs(bounds[2] - hit.bounds[2]) <= 2 &&
        Math.abs(bounds[3] - hit.bounds[3]) <= 2,
    );
    const names = group.map((b) => b.name);
    if (
      group.length < 2 ||
      !connected(group, hit) ||
      new Set(names).size !== group.length ||
      group.some(
        (b) =>
          !b.enabled ||
          !b.name ||
          b.name.length > 80 ||
          isHighRiskActionElement(b) ||
          !contains(window, b) ||
          controls.some((other) => other !== b && overlaps(b, other)),
      )
    )
      continue;
    // A static child may repeat a heading. Prefer the heading but never
    // choose between two equally plausible cues.
    if (
      result &&
      source.role === "AXStaticText" &&
      visible.some(
        (e) =>
          e.n === result?.source &&
          e.role === "AXHeading" &&
          e.name === source.name &&
          overlaps(e, source),
      )
    )
      continue;
    if (result) return;
    result = {
      kind: "element",
      source: source.n,
      button: hit.n,
      choices: new Set(names),
      bounds: hit.bounds,
      name: hit.name,
      tableId: table.table_id,
      frameSeq: table.frame_seq,
      // Names may move between the original slots. No new control, owner,
      // instruction template or window geometry can join an active run.
      scope: JSON.stringify([
        meta.frame_gen,
        meta.display_id,
        meta.active_display_rect,
        table.target_pid,
        table.target_bundle_id,
        window.name,
        window.bounds,
        source.role,
        source.bounds,
        parts,
        names.sort(),
        group.map((e) => e.bounds).sort(),
      ]),
    };
  }
  return result;
}

export function advancesFollow(
  prior: FollowMatch,
  next: FollowMatch,
  recheck = false,
): boolean {
  if (
    next.scope !== prior.scope ||
    next.frameSeq <= prior.frameSeq ||
    (recheck
      ? prior.kind !== "visual" ||
        next.name !== prior.name ||
        !nearCenter(prior.bounds, next.bounds)
      : next.name === prior.name)
  )
    return false;
  if (prior.kind === "element") {
    if (next.kind !== "element" || next.tableId === prior.tableId) return false;
    if (prior.path)
      return (
        next.path?.heading === prior.name &&
        prior.path.remaining[0] === next.name
      );
    return !next.path;
  }
  if (next.kind !== "visual") return false;
  const [x, y, w] = prior.cue;
  const [a, b, c] = next.cue;
  const aligned = [0, 0.5, 1].some((k) => Math.abs(x + k * w - a - k * c) <= 8);
  return (
    aligned &&
    Math.abs(y - b) <= 8 &&
    prior.slots.length === next.slots.length &&
    prior.slots.every(
      (slot) => next.slots.filter((s) => nearCenter(slot, s)).length === 1,
    )
  );
}

// Browsers can replace the rows before the old heading or remove one
// button mid-scan. Incomplete evidence permits a read, never a click.
export function hasMixedChoices(
  prior: ElementMatch,
  table: AxElementsData,
  meta: MediaFrameMetaData,
): boolean {
  const window = visibleWindow(table, meta);
  if (!window || table.frame_seq <= prior.frameSeq) return false;
  if (prior.path) {
    const headings = table.elements.filter(
      (e) => e.role === "AXHeading" && contains(window, e),
    );
    if (headings.length !== 1) return false;
    const title = headings[0]?.name;
    if (title === prior.path.heading) return true;
    if (title !== prior.name) return false;
    // The new heading may appear before the old choices disappear.
    const rows = table.elements.filter(
      (e) => e.role === "AXButton" && contains(window, e),
    );
    return (
      rows.some((e) => e.name === prior.name) &&
      !rows.some((e) => e.name === prior.path?.remaining[0])
    );
  }
  const group = table.elements.filter(
    (e) =>
      e.role === "AXButton" &&
      contains(window, e) &&
      Math.abs(e.bounds[2] - prior.bounds[2]) <= 2 &&
      Math.abs(e.bounds[3] - prior.bounds[3]) <= 2,
  );
  return (
    group.length === prior.choices.size &&
    group.every((e) => e.enabled && prior.choices.has(e.name)) &&
    new Set(group.map((e) => e.name)).size !== group.length
  );
}

export function sameFollowTarget(
  prior: ElementMatch,
  live: ElementMatch | undefined,
): boolean {
  return (
    !!live &&
    live.scope === prior.scope &&
    live.name === prior.name &&
    live.path?.heading === prior.path?.heading &&
    (!prior.path ||
      (live.choices.size === prior.choices.size &&
        [...live.choices].every((name) => prior.choices.has(name)))) &&
    live.bounds.every((value, i) => value === prior.bounds[i])
  );
}

function nearCenter(a: Bounds, b: Bounds): boolean {
  return (
    Math.abs(a[0] + a[2] / 2 - b[0] - b[2] / 2) <= 8 &&
    Math.abs(a[1] + a[3] / 2 - b[1] - b[3] / 2) <= 8
  );
}

/** Only inspect a single, unobstructed surface without accessible actions. */
export function drawingSurface(
  table: AxElementsData,
  meta: MediaFrameMetaData,
): DrawingSurface | undefined {
  if (!meta.can_read_labels) return;
  const areas = table.elements.filter(
    (e) => e.role === "AXWebArea" && isInActiveImage(e, meta),
  );
  const surface = areas[0];
  const window = visibleWindow(table, meta, surface);
  if (
    !window ||
    areas.length !== 1 ||
    !surface ||
    !contains(window, surface) ||
    table.elements.some(
      (e) =>
        e !== surface &&
        overlaps(surface, e) &&
        (isPressTarget(e) ||
          e.role === "AXTextField" ||
          e.role === "AXTextArea" ||
          e.role === "AXHeading" ||
          e.role === "AXStaticText"),
    )
  )
    return;
  return {
    area: surface.bounds,
    owner: JSON.stringify([
      table.target_pid,
      table.target_bundle_id,
      window.name,
      window.bounds,
      meta.frame_gen,
      meta.display_id,
      meta.active_display_rect,
      surface.name,
      surface.bounds,
    ]),
  };
}

function neighboring(a: Bounds, b: Bounds): boolean {
  const dx = Math.abs(a[0] + a[2] / 2 - b[0] - b[2] / 2);
  const dy = Math.abs(a[1] + a[3] / 2 - b[1] - b[3] / 2);
  const h = Math.max(a[3], b[3]);
  return (
    (dx <= 8 && dy >= 1.5 * h && dy <= 7 * h) ||
    (dy <= 8 && dx >= 1.5 * h && dx <= 14 * h)
  );
}

/** Text is only data. Require one literal cue, stable slots and a closed set of choices. */
export function findVisualMatch(
  surface: DrawingSurface,
  meta: MediaFrameMetaData,
  previous?: VisualMatch,
): VisualMatch | undefined {
  const labels = meta.visual_labels;
  if (
    !labels?.length ||
    labels.some((l) => !contains({ bounds: surface.area }, l))
  )
    return;
  let result: VisualMatch | undefined;
  for (const cue of labels) {
    const hits = labels.filter(
      (l) =>
        l !== cue &&
        cue.text.includes(l.text) &&
        l.bounds[1] > cue.bounds[1] + cue.bounds[3],
    );
    const hit = hits[0];
    if (!hit || hits.length !== 1) continue;
    const parts = cue.text.split(hit.text);
    if (parts.length !== 2) continue;
    if (previous && !previous.slots.some((s) => nearCenter(s, hit.bounds)))
      continue;
    // A stack of caption and value lines is not a single-label button.
    // Rebuild all neighbors, including additions outside the old slots.
    const peers = labels.filter((label) => {
      const [x, y, w, h] = label.bounds;
      if (y <= cue.bounds[1] + cue.bounds[3]) return false;
      if (
        !previous?.slots.some((slot) => nearCenter(slot, label.bounds)) &&
        Math.min(h, hit.bounds[3]) < Math.max(h, hit.bounds[3]) * 0.7
      )
        return false;
      return !labels.some((other) => {
        const [a, b, c, d] = other.bounds;
        return (
          other !== label &&
          Math.abs(x + w / 2 - a - c / 2) <= 8 &&
          Math.abs(y + h / 2 - b - d / 2) < 1.65 * Math.max(h, d)
        );
      });
    });
    if (!peers.includes(hit)) continue;
    const linked = new Set<VisualLabel>([hit]);
    for (const label of linked) {
      for (const other of peers)
        if (neighboring(label.bounds, other.bounds)) linked.add(other);
    }
    const group = [...linked];
    const names = group.map((e) => e.text);
    // A single tall glyph can change a word's Vision box. Compare the
    // heading to the middle height of the group, not just that word.
    const heights = group.map((label) => label.bounds[3]).sort((a, b) => a - b);
    if (
      group.length < 3 ||
      cue.bounds[3] <= heights[Math.floor(heights.length / 2)]! ||
      [cue, ...group].some((box) =>
        labels.some((other) => box !== other && overlaps(box, other)),
      ) ||
      new Set(names).size !== group.length ||
      group.some(({ text, bounds }) =>
        isHighRiskActionElement({
          n: 0,
          role: "AXButton",
          actions: [],
          name: text,
          bounds,
        }),
      )
    )
      continue;
    if (result) return;
    result = {
      kind: "visual",
      owner: surface.owner,
      frameSeq: meta.seq,
      name: hit.text,
      cue: cue.bounds,
      cueText: cue.text,
      bounds: hit.bounds,
      scope: JSON.stringify([surface.owner, parts, names.sort()]),
      slots: group.map((l) => l.bounds),
    };
  }
  return result;
}
