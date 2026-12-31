import type { ResolvedCoordinateSpace } from "../display/composition.js";

interface Button {
  x: number;
  y: number;
  width: number;
  height: number;
}
interface Image {
  data: Uint8Array;
  width: number;
  height: number;
}

// Measure compact button faces. No OCR, fixed layout,
// label-to-key mapping or interaction with the accessibility tree.
function faces({ data, width, height }: Image): Button[] {
  const pixels = width * height;
  const luma = new Uint8Array(pixels);
  const seen = new Uint8Array(pixels);
  const queue = new Int32Array(pixels);
  for (let i = 0; i < pixels; i++) {
    const p = 4 * i;
    luma[i] = (data[p]! + 2 * data[p + 1]! + data[p + 2]!) >> 2;
  }
  const buttons: Button[] = [];
  let count = 0;
  function visit(i: number, value: number) {
    if (!seen[i] && Math.abs(luma[i]! - value) <= 16) {
      queue[count++] = i;
      seen[i] = 1;
    }
  }
  for (let seed = 0; seed < pixels; seed++) {
    if (seen[seed]) continue;
    const value = luma[seed]!;
    let left = width,
      top = height,
      right = 0,
      bottom = 0;
    count = 0;
    visit(seed, value);
    for (let j = 0; j < count; j++) {
      const i = queue[j]!;
      const x = i % width,
        y = Math.floor(i / width);
      left = Math.min(left, x);
      right = Math.max(right, x);
      top = Math.min(top, y);
      bottom = Math.max(bottom, y);
      if (x > 0) visit(i - 1, value);
      if (x + 1 < width) visit(i + 1, value);
      if (y > 0) visit(i - width, value);
      if (y + 1 < height) visit(i + width, value);
    }
    const w = right - left + 1,
      h = bottom - top + 1;
    if (
      Math.min(w, h) < 12 ||
      Math.max(w, h) > 160 ||
      Math.max(w, h) > 2.5 * Math.min(w, h) ||
      count < 0.48 * w * h
    )
      continue;
    buttons.push({
      x: (left + right) / 2,
      y: (top + bottom) / 2,
      width: w,
      height: h,
    });
    if (buttons.length > 128) return [];
  }
  return buttons;
}

function centers(values: number[], size: number) {
  const groups: number[][] = [];
  for (const v of values.sort((a, b) => a - b)) {
    const last = groups.at(-1);
    if (last && v - last[0]! <= 0.2 * size) last.push(v);
    else groups.push([v]);
  }
  if (groups.length < 2 || groups.some((g) => g.length < 2)) return;
  const coords = groups.map((g) => g.reduce((a, b) => a + b, 0) / g.length);
  const pitch = (coords.at(-1)! - coords[0]!) / (coords.length - 1);
  if (
    pitch < size + 1.5 ||
    pitch > size * 1.45 ||
    coords.some(
      (v, i) => i > 0 && Math.abs(v - coords[i - 1]! - pitch) > pitch * 0.12,
    )
  )
    return;
  return coords;
}

function connected(a: Button, b: Button) {
  const w = (a.width + b.width) / 2;
  const h = (a.height + b.height) / 2;
  const dx = Math.abs(a.x - b.x) / w,
    dy = Math.abs(a.y - b.y) / h;
  return (
    Math.abs(a.width - b.width) < 0.2 * w &&
    Math.abs(a.height - b.height) < 0.2 * h &&
    Math.min(dx, dy) < 0.2 &&
    Math.max(dx, dy) >= 1 &&
    Math.max(dx, dy) <= 1.5
  );
}

export interface ButtonGrid {
  readonly columns: readonly number[];
  readonly rows: readonly number[];
  readonly width: number;
  readonly height: number;
}

export function measureButtonGrid(
  image: Image,
  space: ResolvedCoordinateSpace,
): ButtonGrid | undefined {
  if (image.width * image.height > 2_100_000) return;
  const remaining = new Set(faces(image));
  let found: ButtonGrid | undefined;
  for (const seed of remaining) {
    const group = [seed];
    remaining.delete(seed);
    for (const button of group) {
      for (const candidate of remaining) {
        if (!connected(button, candidate)) continue;
        remaining.delete(candidate);
        group.push(candidate);
      }
    }
    if (group.length < 9) continue;
    const w = group.reduce((sum, b) => sum + b.width, 0) / group.length;
    const h = group.reduce((sum, b) => sum + b.height, 0) / group.length;
    const columns = centers(
      group.map((b) => b.x),
      w,
    );
    const rows = centers(
      group.map((b) => b.y),
      h,
    );
    if (!columns || !rows || group.length < 0.85 * columns.length * rows.length)
      continue;
    // Ambiguous screenshot. Do not pick one of multiple grids.
    if (found) return;
    const scale = (v: number, edge: number) =>
      Math.round(space === "norm1000" ? (v * 1000) / edge : v);
    found = {
      columns: columns.map((v) => scale(v, image.width)),
      rows: rows.map((v) => scale(v, image.height)),
      width: scale(w, image.width),
      height: scale(h, image.height),
    };
  }
  return found;
}

export function insideGrid(grid: ButtonGrid, x: number, y: number) {
  const inside = (axis: readonly number[], p: number, size: number) =>
    p >= axis[0]! - size / 2 && p <= axis.at(-1)! + size / 2;
  return (
    inside(grid.columns, x, grid.width) && inside(grid.rows, y, grid.height)
  );
}

// A gutter cannot choose a neighbor. Limit the veto to measured spacing,
// without treating ordinary off-center points as misses.
export function betweenButtons(grid: ButtonGrid, x: number, y: number) {
  const gap = (axis: readonly number[], p: number, size: number) =>
    axis.some(
      (v, i) => i > 0 && p > axis[i - 1]! + size / 2 && p < v - size / 2,
    );
  return (
    insideGrid(grid, x, y) &&
    (gap(grid.columns, x, grid.width) || gap(grid.rows, y, grid.height))
  );
}
