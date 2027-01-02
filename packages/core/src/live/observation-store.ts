import type {
  AxElementsData,
  AxInvalidatedData,
  AxVerifiedData,
  MediaFrameMetaData,
} from "../protocol/types.js";
import type { LiveFrame } from "./types.js";
import {
  capturedAfterAction,
  hostMonotonicClock,
  type ActionBoundary,
} from "./observation-time.js";

const MAX_AGE_MS = 1500;

interface ScopeFingerprint {
  readonly frameGen: number;
  readonly displayId: number;
  readonly activeDisplayRectKey: string;
  readonly scale: number;
  readonly width: number;
  readonly height: number;
  readonly interruptionRevision: number | undefined;
  readonly exclusionEpoch: number | undefined;
  readonly focusKey: string;
}

/** Only references to admitted live frames, never a second JPEG/AX transport. */
export class ObservationStore {
  static readonly #MAX_PINNED_REFERENCES = 2;
  #frames: LiveFrame[] = [];
  #pinnedRefs: LiveFrame[] = [];
  #latestAt = 0;
  #reviewSeq?: number;
  #bytes = 0;
  #scope = "";
  #scopeRevision = 0;
  readonly #scopeMetaByRevision = new Map<number, ScopeFingerprint>();
  #pid: number | undefined;
  #bundle: string | undefined;
  #exclusionEpoch?: number;
  #generation = 0;
  #scanId = 0;
  #ax:
    | {
        table: AxElementsData;
        hint?: string;
        scan: AxVerifiedData["scan"];
        received: number;
        frame: LiveFrame;
      }
    | undefined;

  constructor(
    private readonly clock: () => number = Date.now,
    private readonly monotonic = hostMonotonicClock(clock),
  ) {}

  clear(): void {
    this.#scopeRevision++;
    this.#reviewSeq = undefined;
    this.#frames = [];
    this.#pinnedRefs = [];
    this.#scope = "";
    this.#bytes = this.#generation = this.#scanId = 0;
    this.#ax = undefined;
    this.#pid = this.#bundle = this.#exclusionEpoch = undefined;
  }

  record(
    frame: LiveFrame,
    meta: MediaFrameMetaData,
  ): "new" | "changed" | "stale" | "blocked" {
    if (frame.secureInput || meta.secure_input) {
      this.clear();
      return "blocked";
    }
    const previous = this.#frames.at(-1);
    if (
      previous &&
      (frame.companionSeq <= previous.companionSeq ||
        frame.frameGen < previous.frameGen ||
        (frame.captureMonotonicMs !== undefined &&
          previous.captureMonotonicMs !== undefined &&
          frame.captureMonotonicMs < previous.captureMonotonicMs))
    )
      return "stale";
    const bundle = meta.capture_bundle_id ?? meta.frontmost_bundle_id;
    const scope = JSON.stringify([
      frame.frameGen,
      meta.display_id,
      meta.active_display_rect,
      meta.scale,
      meta.interruption_revision,
      meta.frontmost_bundle_id,
      meta.width,
      meta.height,
      meta.exclusion_epoch,
      meta.capture_pid,
      bundle,
    ]);
    const changed = !!previous && scope !== this.#scope;
    if (changed) this.clear();
    this.#exclusionEpoch = meta.exclusion_epoch;
    this.#pid = meta.capture_pid;
    this.#bundle = bundle;
    this.#scope = scope;
    this.#scopeMetaByRevision.set(this.#scopeRevision, {
      frameGen: frame.frameGen,
      displayId: meta.display_id,
      activeDisplayRectKey: JSON.stringify(meta.active_display_rect),
      scale: meta.scale,
      width: meta.width,
      height: meta.height,
      interruptionRevision: meta.interruption_revision,
      exclusionEpoch: meta.exclusion_epoch,
      focusKey: `${meta.frontmost_bundle_id ?? ""}|${String(meta.capture_pid ?? "")}|${bundle ?? ""}`,
    });
    for (const rev of this.#scopeMetaByRevision.keys()) {
      if (rev < this.#scopeRevision - 4) {
        this.#scopeMetaByRevision.delete(rev);
      }
    }
    this.#frames.push(frame);
    this.#latestAt = this.monotonic();
    this.#bytes += frame.jpeg.byteLength;
    while (
      this.#frames.length > 1 &&
      (this.#frames.length > 16 || this.#bytes > 12 * 1024 * 1024)
    ) {
      this.#bytes -= this.#frames.shift()!.jpeg.byteLength;
    }
    return changed ? "changed" : "new";
  }

  contains(frame: LiveFrame): boolean {
    return this.#frames.includes(frame) || this.#pinnedRefs.includes(frame);
  }

  /** Pin a planning reference frame (`F0`) so it survives ring eviction during model tail latency. */
  pinReference(frame: LiveFrame | undefined): void {
    if (!frame || frame.secureInput || !this.contains(frame)) return;
    const existingIdx = this.#pinnedRefs.findIndex(
      (f) => f.companionSeq === frame.companionSeq && f.frameGen === frame.frameGen,
    );
    if (existingIdx !== -1) {
      this.#pinnedRefs.splice(existingIdx, 1);
    }
    this.#pinnedRefs.push(frame);
    while (this.#pinnedRefs.length > ObservationStore.#MAX_PINNED_REFERENCES) {
      this.#pinnedRefs.shift();
    }
  }

  pinnedReference(companionSeq?: number): LiveFrame | undefined {
    if (companionSeq === undefined) return this.#pinnedRefs.at(-1);
    return (
      this.#pinnedRefs.find((f) => f.companionSeq === companionSeq) ??
      this.#frames.find((f) => f.companionSeq === companionSeq)
    );
  }

  resetTask(): void {
    this.#pinnedRefs.length = 0;
  }

  hasCapture(
    seq: number,
    minimumGen: number,
    exclusionEpoch?: number,
  ): boolean {
    return (
      (exclusionEpoch === undefined ||
        this.#exclusionEpoch === exclusionEpoch) &&
      this.#frames.some(
        (f) => f.companionSeq === seq && f.frameGen >= minimumGen,
      )
    );
  }

  #anchor(
    data: AxElementsData | AxInvalidatedData | AxVerifiedData,
  ): LiveFrame | undefined {
    if (
      (this.#pid !== undefined && data.target_pid !== this.#pid) ||
      (this.#bundle && data.target_bundle_id !== this.#bundle)
    )
      return;
    return this.#frames.find((f) => f.companionSeq === data.frame_seq);
  }

  invalidate(data: AxInvalidatedData, retained?: AxElementsData): boolean {
    // An AX table (and its last verification) can outlive both image rings.
    // The retained identity can revoke a table, never authorize a new one.
    const table = this.#ax?.table ?? retained;
    const pinned =
      table &&
      table.target_pid === data.target_pid &&
      table.target_bundle_id === data.target_bundle_id &&
      (table.frame_seq === data.frame_seq ||
        this.#ax?.frame.companionSeq === data.frame_seq);
    if (
      (!pinned && !this.#anchor(data)) ||
      data.ax_generation <=
        Math.max(this.#generation, table?.scan?.generation ?? 0)
    )
      return false;
    this.#generation = data.ax_generation;
    this.#ax = undefined;
    return true;
  }

  verify(data: AxVerifiedData): boolean {
    const frame = this.#anchor(data);
    const ax = this.#ax;
    if (
      !frame ||
      !ax ||
      data.table_id !== ax.table.table_id ||
      data.target_pid !== ax.table.target_pid ||
      data.target_bundle_id !== ax.table.target_bundle_id ||
      data.scan.revision !== ax.table.scan?.revision ||
      data.scan.generation !== this.#generation ||
      data.scan.id <= this.#scanId ||
      frame.companionSeq < ax.frame.companionSeq ||
      (frame.captureMonotonicMs !== undefined &&
        data.scan.started_ms < frame.captureMonotonicMs)
    )
      return false;
    this.#scanId = data.scan.id;
    this.#ax = {
      table: ax.table,
      hint: ax.hint,
      scan: data.scan,
      frame,
      received: this.clock(),
    };
    return true;
  }

  recordAx(table: AxElementsData): boolean {
    const frame = this.#anchor(table);
    const scan = table.scan;
    if (
      !frame ||
      !scan ||
      scan.generation < this.#generation ||
      scan.id <= this.#scanId ||
      (this.#ax && this.#ax.frame.companionSeq > table.frame_seq) ||
      (frame.captureMonotonicMs !== undefined &&
        scan.started_ms < frame.captureMonotonicMs)
    )
      return false;
    this.#generation = scan.generation;
    this.#scanId = scan.id;
    this.#ax = { table, scan, frame, received: this.clock() };
    return true;
  }

  latest(): LiveFrame | undefined {
    return this.#frames.at(-1);
  }

  // A long review can outlive the ring. Keep only the admitted sequence
  // until the next review or a scope reset, never a reference to its image.
  beginReview(frame: LiveFrame | undefined): void {
    this.#reviewSeq =
      frame && this.contains(frame) ? frame.companionSeq : undefined;
  }

  latestAfterReview(): LiveFrame | undefined {
    const latest = this.latest();
    if (
      latest &&
      this.#reviewSeq !== undefined &&
      latest.companionSeq > this.#reviewSeq &&
      this.monotonic() - this.#latestAt <= MAX_AGE_MS
    )
      return latest;
    return undefined;
  }

  /** Only advance a normal, full-sized observation inside the current scope. */
  select(frame: LiveFrame): LiveFrame {
    return this.contains(frame)
      ? (this.#newerCompatible(frame) ?? frame)
      : frame;
  }

  // Eviction only removes history. A reset (including A -> B -> A) revokes
  // the selection even if the new scope happens to have the same fields.
  scopeOf(frame: LiveFrame): number | undefined {
    return this.contains(frame) ? this.#scopeRevision : undefined;
  }

  /**
   * Returns `true` only when `toFrame` belongs to the immediate next scope
   * revision (`fromRevision + 1`) on the exact same display, geometry,
   * frame generation, interruption revision, and exclusion epoch — differing
   * strictly in focus identity (app/PID) as expected when clicking an
   * unfocused window on the active display. Rejects A->B->A bounces,
   * multi-hop shifts, display changes, and human interruption bumps.
   */
  isSameDisplayFocusShift(fromRevision: number, toFrame: LiveFrame): boolean {
    if (!this.contains(toFrame)) return false;
    if (this.#scopeRevision !== fromRevision + 1) return false;
    const prev = this.#scopeMetaByRevision.get(fromRevision);
    const curr = this.#scopeMetaByRevision.get(this.#scopeRevision);
    if (!prev || !curr) return false;
    return (
      prev.displayId === curr.displayId &&
      prev.frameGen === curr.frameGen &&
      prev.activeDisplayRectKey === curr.activeDisplayRectKey &&
      prev.scale === curr.scale &&
      prev.width === curr.width &&
      prev.height === curr.height &&
      prev.interruptionRevision === curr.interruptionRevision &&
      prev.exclusionEpoch === curr.exclusionEpoch &&
      prev.focusKey !== curr.focusKey
    );
  }

  resolveJoin(selected: LiveFrame, revision: number): LiveFrame | undefined {
    if (revision !== this.#scopeRevision) return;
    if (this.contains(selected)) return this.select(selected);
    if (this.#pid && this.#bundle) return this.#newerCompatible(selected);
  }

  #newerCompatible(frame: LiveFrame): LiveFrame | undefined {
    const latest = this.latest();
    if (
      latest &&
      latest.companionSeq > frame.companionSeq &&
      this.monotonic() - this.#latestAt <= MAX_AGE_MS &&
      latest.width === frame.width &&
      latest.height === frame.height
    )
      return latest;
  }

  /** The one-shot marker may already be followed by an unmarked motion frame.
   * Keep the coordinates as evidence, never substitute the older JPEG. */
  landingFrame(
    after: LiveFrame,
    through: LiveFrame,
    startedAt: number,
  ): LiveFrame | undefined {
    if (!this.contains(after) || !this.contains(through)) return undefined;
    for (let i = this.#frames.length - 1; i >= 0; i--) {
      const f = this.#frames[i]!;
      if (f.companionSeq <= after.companionSeq) break;
      if (
        f.companionSeq <= through.companionSeq &&
        f.ts >= startedAt &&
        f.pointerMarker
      )
        return f;
    }
    return undefined;
  }

  // No AX names, values, ids, bounds, or selected text enter the prompt.
  // Use a self-contained state summary so eviction cannot orphan a delta.
  hint(
    frame: LiveFrame,
    afterActionMs: number,
    boundary?: ActionBoundary,
  ): string | undefined {
    const ax = this.#ax;
    if (
      !ax ||
      frame.secureInput ||
      !this.#frames.includes(frame) ||
      frame.companionSeq < ax.frame.companionSeq ||
      this.clock() - ax.received > MAX_AGE_MS ||
      ax.scan.finished_ms < ax.scan.started_ms ||
      ax.table.truncated
    )
      return;
    // A late AX result can predate the action even on identical pixels.
    // Use the existing verification anchor without walking the table again.
    const native = boundary && capturedAfterAction(frame, boundary);
    if (native === false) return;
    if (native && boundary) {
      if (
        ax.scan.started_ms < (boundary.completedMonotonicMs ?? 0) ||
        ax.frame.companionSeq < (boundary.settledFrameSeq ?? 0)
      )
        return;
    } else if (frame.ts < afterActionMs || ax.received <= afterActionMs) return;
    // When video outruns AX, a frame captured during the same bounded scan
    // can use these non-actionable facts. Never transfer native handles.
    if (frame.seq !== ax.frame.seq) {
      const captured = frame.captureMonotonicMs;
      if (
        this.#pid === undefined ||
        !this.#bundle ||
        captured === undefined ||
        captured < ax.scan.started_ms ||
        captured > ax.scan.finished_ms ||
        ax.scan.finished_ms - ax.scan.started_ms > 250
      )
        return;
    }
    // ax.verified keeps the same table revision. Cache even an empty
    // summary, but always recheck eligibility before returning it.
    if (ax.hint !== undefined) return ax.hint || undefined;
    const elements = ax.table.elements;
    const facts: string[] = [];
    if (elements.some((e) => e.is_focused_editable))
      facts.push("editable focused");
    if (
      elements.some(
        (e) => e.in_dialog || e.role === "AXSheet" || e.role === "AXDialog",
      )
    )
      facts.push("dialog open");
    if (elements.some((e) => e.role === "AXMenuItem"))
      facts.push("menu items present");
    if (elements.some((e) => e.is_default && e.enabled !== false))
      facts.push("default button enabled");
    if (
      elements.some(
        (e) => e.role === "AXScrollArea" && e.scroll_y !== undefined,
      )
    )
      facts.push("vertical scroll area");
    ax.hint = facts.length
      ? "[AX hints, verify visually] " + facts.join(", ")
      : "";
    return ax.hint || undefined;
  }
}
