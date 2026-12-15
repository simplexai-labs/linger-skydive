import {
  getStrippedSecureIndices,
  sanitizeAxElements,
  type AxElementEntry,
  type AxElementsData,
  type DisplayInfo,
  type MediaFrameMetaData,
  type SkydiveCoordinateSpace,
} from "../protocol/index.js";

export interface GlobalPoint {
  readonly x: number;
  readonly y: number;
  readonly displayId: number;
}

export interface GlobalRect {
  readonly x: number;
  readonly y: number;
  readonly width: number;
  readonly height: number;
  readonly displayId: number;
}

export interface DisplayFenceCheck {
  readonly ok: boolean;
  readonly currentFrameGen: number;
  readonly reason?: "stale_display_frame";
}

export type ResolvedCoordinateSpace = "pixels" | "norm1000";

export function resolveEffectiveCoordinateSpace(
  space: SkydiveCoordinateSpace,
  provider?: string,
): ResolvedCoordinateSpace {
  if (space === "pixels" || space === "norm1000") {
    return space;
  }
  if (provider === "gemini" || provider === "fake") {
    return "norm1000";
  }
  return "pixels";
}

export class MultiDisplayComposition {
  #frameGen = 0;
  #frameSeq = 0;
  #activeDisplayId = 0;
  #activeRect: readonly [number, number, number, number] = [0, 0, 1440, 900];
  #pixelWidth = 1440;
  #pixelHeight = 900;
  #scale = 1;
  #displays: readonly DisplayInfo[] = [];
  #frontmostBundleId: string | undefined;
  #frontmostApp: string | undefined;
  #secureInput = false;

  get frameGen(): number {
    return this.#frameGen;
  }

  get frameSeq(): number {
    return this.#frameSeq;
  }

  get activeDisplayId(): number {
    return this.#activeDisplayId;
  }

  get activeRect(): readonly [number, number, number, number] {
    return this.#activeRect;
  }

  get pixelWidth(): number {
    return this.#pixelWidth;
  }

  get pixelHeight(): number {
    return this.#pixelHeight;
  }

  get scale(): number {
    return this.#scale;
  }

  get displays(): readonly DisplayInfo[] {
    return this.#displays;
  }

  get frontmostBundleId(): string | undefined {
    return this.#frontmostBundleId;
  }

  get frontmostApp(): string | undefined {
    return this.#frontmostApp;
  }

  get secureInput(): boolean {
    return this.#secureInput;
  }

  updateFromMeta(meta: MediaFrameMetaData): {
    readonly displayChanged: boolean;
  } {
    const prevDisplay = this.#activeDisplayId;
    const prevRect = this.#activeRect;
    const rectChanged =
      prevRect[0] !== meta.active_display_rect[0] ||
      prevRect[1] !== meta.active_display_rect[1] ||
      prevRect[2] !== meta.active_display_rect[2] ||
      prevRect[3] !== meta.active_display_rect[3];
    const displayChanged =
      this.#frameSeq > 0 && (meta.display_id !== prevDisplay || rectChanged);

    this.#frameSeq = meta.seq;
    this.#activeDisplayId = meta.display_id;
    this.#activeRect = meta.active_display_rect;
    this.#pixelWidth = Math.max(1, meta.width);
    this.#pixelHeight = Math.max(1, meta.height);
    this.#scale = meta.scale > 0 ? meta.scale : 1;
    this.#displays = meta.displays;
    this.#frontmostBundleId = meta.frontmost_bundle_id;
    this.#frontmostApp = meta.frontmost_app;
    this.#secureInput = Boolean(meta.secure_input);

    if (meta.frame_gen > this.#frameGen) {
      this.#frameGen = meta.frame_gen;
    } else if (displayChanged) {
      this.#frameGen += 1;
    }

    return { displayChanged };
  }

  toGlobalPoint(
    x: number,
    y: number,
    space: SkydiveCoordinateSpace,
  ): GlobalPoint {
    const effective: ResolvedCoordinateSpace =
      space === "pixels" ? "pixels" : "norm1000";
    const [rx, ry, rw, rh] = this.#activeRect;
    if (effective === "norm1000") {
      const px = (x / 1000) * this.#pixelWidth;
      const py = (y / 1000) * this.#pixelHeight;
      const gx = rx + (px / this.#pixelWidth) * rw;
      const gy = ry + (py / this.#pixelHeight) * rh;
      return {
        x: Math.round(gx * 100) / 100,
        y: Math.round(gy * 100) / 100,
        displayId: this.#activeDisplayId,
      };
    }

    const gx = rx + (x / this.#pixelWidth) * rw;
    const gy = ry + (y / this.#pixelHeight) * rh;
    return {
      x: Math.round(gx * 100) / 100,
      y: Math.round(gy * 100) / 100,
      displayId: this.#activeDisplayId,
    };
  }

  fromGlobalPoint(
    gx: number,
    gy: number,
    space: ResolvedCoordinateSpace,
  ): readonly [number, number] {
    const [rx, ry, rw, rh] = this.#activeRect;
    const safeW = Math.max(1, rw);
    const safeH = Math.max(1, rh);
    const nx = Math.max(0, Math.min(1, (gx - rx) / safeW));
    const ny = Math.max(0, Math.min(1, (gy - ry) / safeH));
    if (space === "norm1000") {
      return [Math.round(nx * 1000), Math.round(ny * 1000)];
    }
    return [
      Math.round(nx * this.#pixelWidth),
      Math.round(ny * this.#pixelHeight),
    ];
  }

  toGlobalRect(
    x: number,
    y: number,
    w: number,
    h: number,
    space: SkydiveCoordinateSpace,
  ): GlobalRect {
    const effective: ResolvedCoordinateSpace =
      space === "pixels" ? "pixels" : "norm1000";
    const origin = this.toGlobalPoint(x, y, effective);
    const [, , rw, rh] = this.#activeRect;
    if (effective === "norm1000") {
      return {
        x: origin.x,
        y: origin.y,
        width: Math.round((w / 1000) * rw * 100) / 100,
        height: Math.round((h / 1000) * rh * 100) / 100,
        displayId: this.#activeDisplayId,
      };
    }
    return {
      x: origin.x,
      y: origin.y,
      width: Math.round((w / this.#pixelWidth) * rw * 100) / 100,
      height: Math.round((h / this.#pixelHeight) * rh * 100) / 100,
      displayId: this.#activeDisplayId,
    };
  }
}

export class DisplayFrameFence {
  readonly #composition: MultiDisplayComposition;

  constructor(composition: MultiDisplayComposition) {
    this.#composition = composition;
  }

  get currentFrameGen(): number {
    return this.#composition.frameGen;
  }

  check(commandFrameGen: number): DisplayFenceCheck {
    const current = this.#composition.frameGen;
    if (commandFrameGen < current) {
      return {
        ok: false,
        currentFrameGen: current,
        reason: "stale_display_frame",
      };
    }
    return {
      ok: true,
      currentFrameGen: current,
    };
  }
}

export interface BufferedFrame {
  readonly seq: number;
  readonly frameGen: number;
  readonly ts: number;
  readonly meta?: MediaFrameMetaData;
  readonly jpeg?: Uint8Array;
}

export class FrameRing {
  readonly #capacity: number;
  readonly #frames: BufferedFrame[] = [];
  #latestAx: AxElementsData | undefined;
  #strippedSecureIndices = new Set<number>();
  #frameVersion = 0;
  #axVersion = 0;

  constructor(capacity = 8) {
    if (!Number.isInteger(capacity) || capacity < 1) {
      throw new RangeError("FrameRing capacity must be >= 1");
    }
    this.#capacity = capacity;
  }

  get size(): number {
    return this.#frames.length;
  }

  get frameVersion(): number {
    return this.#frameVersion;
  }

  get axVersion(): number {
    return this.#axVersion;
  }

  get latestFrame(): BufferedFrame | undefined {
    return this.#frames[this.#frames.length - 1];
  }

  get latestAx(): AxElementsData | undefined {
    return this.#latestAx;
  }

  pushMeta(meta: MediaFrameMetaData, ts = Date.now()): void {
    const existing = this.#frames.find((entry) => entry.seq === meta.seq);
    if (existing) {
      const idx = this.#frames.indexOf(existing);
      this.#frames[idx] = { ...existing, meta, frameGen: meta.frame_gen, ts };
      return;
    }
    this.#push({
      seq: meta.seq,
      frameGen: meta.frame_gen,
      ts,
      meta,
    });
  }

  pushJpeg(seq: number, ts: number, jpeg: Uint8Array, frameGen = 0): void {
    this.#frameVersion += 1;
    const existing = this.#frames.find((entry) => entry.seq === seq);
    if (existing) {
      const idx = this.#frames.indexOf(existing);
      this.#frames[idx] = { ...existing, jpeg, ts };
      return;
    }
    this.#push({
      seq,
      frameGen,
      ts,
      jpeg,
    });
  }

  setAxElements(data: AxElementsData): AxElementsData {
    const preStripped = getStrippedSecureIndices(data);
    const sanitized = sanitizeAxElements(data);
    const postStripped = getStrippedSecureIndices(sanitized);
    const combined = new Set<number>(preStripped);
    for (const idx of postStripped) combined.add(idx);
    this.#strippedSecureIndices = combined;
    this.#latestAx = sanitized;
    this.#axVersion += 1;
    return sanitized;
  }

  findAxElement(index: number): AxElementEntry | undefined {
    return this.#latestAx?.elements.find((el) => el.n === index);
  }

  findAxElementAtPoint(gx: number, gy: number): AxElementEntry | undefined {
    const elements = this.#latestAx?.elements;
    if (!elements || elements.length === 0) return undefined;
    let best: AxElementEntry | undefined;
    let bestArea = Number.POSITIVE_INFINITY;
    for (const el of elements) {
      const [x, y, w, h] = el.bounds;
      if (w <= 0 || h <= 0) continue;
      if (gx >= x && gx <= x + w && gy >= y && gy <= y + h) {
        const area = w * h;
        if (area <= bestArea) {
          best = el;
          bestArea = area;
        }
      }
    }
    return best;
  }

  isStrippedSecureElement(index: number): boolean {
    return this.#strippedSecureIndices.has(index);
  }

  clearSensitive(): void {
    this.#frames.length = 0;
    this.#latestAx = undefined;
    this.#strippedSecureIndices.clear();
  }

  snapshot(): readonly BufferedFrame[] {
    return [...this.#frames];
  }

  #push(frame: BufferedFrame): void {
    if (this.#frames.length >= this.#capacity) {
      this.#frames.shift();
    }
    this.#frames.push(frame);
  }
}
