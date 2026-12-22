import type {
  AxElementEntry,
  AxElementsData,
  MediaFrameMetaData,
} from "../protocol/types.js";

export const MAX_CONSECUTIVE_AX_DELTAS = 8;
const MAX_AX_DELTA_CHARS = 8192;

export interface AxDiffRenderResult {
  readonly isDelta: boolean;
  readonly headerSuffix: string;
  readonly body: string;
  readonly keyframeReason?: string;
}

export type FormatAxElementFn = (
  el: AxElementEntry,
  frameMeta: MediaFrameMetaData | undefined,
  space: "pixels" | "norm1000",
) => string;

function elementStateSignature(
  el: AxElementEntry,
  frameMeta: MediaFrameMetaData | undefined,
  space: "pixels" | "norm1000",
  formatLine: FormatAxElementFn,
): string {
  return formatLine(el, frameMeta, space);
}

/**
 * Cross-turn structural AX differ enforcing P0.3 stable-ID invariants:
 * emits depth-first `+` (insert) / `~` (update) / `-` (remove) deltas ONLY when
 * the companion advertised `ax_delta_stable_ids`, the `chain_id` and target app
 * are unchanged, fewer than `MAX_CONSECUTIVE_AX_DELTAS` deltas have elapsed,
 * no forced keyframe occurred, and no existing element ID changed role/identity.
 */
export class AXTreeDiffer {
  #lastChainId: string | undefined;
  #lastBundleId: string | undefined;
  #lastPid: number | undefined;
  #consecutiveDeltas = 0;
  #lastElements = new Map<
    number,
    {
      readonly role: string;
      readonly axIdentifier: string | undefined;
      readonly rendered: string;
    }
  >();

  /** Compare observed state without advancing the model's delta chain.
   * Renumbering, keyframe policy and capture ids are transport details. */
  static materiallyChanged(
    before: AxElementsData,
    after: AxElementsData,
  ): boolean {
    if (
      before.target_pid !== after.target_pid ||
      before.target_bundle_id !== after.target_bundle_id ||
      before.selected_text !== after.selected_text ||
      before.truncated !== after.truncated ||
      before.elements.length !== after.elements.length
    )
      return true;
    return before.elements.some((prior, i) => {
      const next = after.elements[i]!;
      return (
        prior.role !== next.role ||
        prior.ax_identifier !== next.ax_identifier ||
        prior.name !== next.name ||
        prior.value !== next.value ||
        prior.enabled !== next.enabled ||
        prior.is_focused_editable !== next.is_focused_editable ||
        prior.is_selectable_row !== next.is_selectable_row ||
        prior.in_dialog !== next.in_dialog ||
        prior.is_default !== next.is_default ||
        prior.is_cancel !== next.is_cancel ||
        prior.shortcut !== next.shortcut ||
        prior.actions.length !== next.actions.length ||
        prior.actions.some((action, index) => next.actions[index] !== action) ||
        prior.bounds.some((v, index) => Math.abs(v - next.bounds[index]!) > 2)
      );
    });
  }

  /**
   * Exp 03 guard: returns `true` ONLY when AX positively confirms that no
   * controls were added/removed, focus did not change, neither snapshot was
   * truncated, and the AX scan covers at least `candidateFrameSeq`.
   * Any uncertainty returns `false` so the new frame is retained.
   */
  static canConfirmIdleUnchanged(
    before: AxElementsData | undefined,
    after: AxElementsData | undefined,
    candidateFrameSeq?: number,
  ): boolean {
    if (!before || !after) return false;
    if (before.truncated || after.truncated) return false;
    if (before.elements.length === 0 || after.elements.length === 0) {
      return false;
    }
    if (
      candidateFrameSeq !== undefined &&
      after.frame_seq < candidateFrameSeq
    ) {
      return false;
    }
    return !AXTreeDiffer.materiallyChanged(before, after);
  }

  get consecutiveDeltas(): number {
    return this.#consecutiveDeltas;
  }

  get activeChainId(): string | undefined {
    return this.#lastChainId;
  }

  reset(): void {
    this.#lastChainId = undefined;
    this.#lastBundleId = undefined;
    this.#lastPid = undefined;
    this.#consecutiveDeltas = 0;
    this.#lastElements.clear();
  }

  render(options: {
    readonly ax: AxElementsData | undefined;
    readonly frameMeta: MediaFrameMetaData | undefined;
    readonly space: "pixels" | "norm1000";
    readonly maxElements: number;
    readonly formatLine: FormatAxElementFn;
    readonly stableIdsCapable: boolean;
    readonly forceKeyframe?: boolean;
  }): AxDiffRenderResult {
    const {
      ax,
      frameMeta,
      space,
      maxElements,
      formatLine,
      stableIdsCapable,
      forceKeyframe,
    } = options;

    if (!ax || ax.elements.length === 0) {
      this.reset();
      return {
        isDelta: false,
        headerSuffix: "",
        body: "(none)",
        keyframeReason: "empty",
      };
    }

    const bounded = ax.elements.slice(0, maxElements);
    let keyframeReason: string | undefined;

    if (forceKeyframe) {
      keyframeReason = "forced";
    } else if (!stableIdsCapable || !ax.chain_id) {
      keyframeReason = "no_stable_chain";
    } else if (ax.is_keyframe === true) {
      keyframeReason = "companion_keyframe";
    } else if (this.#lastChainId === undefined) {
      keyframeReason = "initial";
    } else if (this.#lastChainId !== ax.chain_id) {
      keyframeReason = "chain_changed";
    } else if (
      this.#lastBundleId !== ax.target_bundle_id ||
      this.#lastPid !== ax.target_pid
    ) {
      keyframeReason = "app_switched";
    } else if (this.#consecutiveDeltas >= MAX_CONSECUTIVE_AX_DELTAS) {
      keyframeReason = "max_deltas";
    }

    const nextMap = new Map<
      number,
      {
        readonly role: string;
        readonly axIdentifier: string | undefined;
        readonly rendered: string;
      }
    >();

    // Defensive check: if any existing ID changed role or ax_identifier in the
    // same chain, force a full keyframe immediately to prevent misclicks (P0.3).
    for (const el of bounded) {
      const rendered = elementStateSignature(el, frameMeta, space, formatLine);
      if (!keyframeReason) {
        const prev = this.#lastElements.get(el.n);
        if (
          prev &&
          (prev.role !== el.role ||
            (prev.axIdentifier !== undefined &&
              el.ax_identifier !== undefined &&
              prev.axIdentifier !== el.ax_identifier))
        ) {
          keyframeReason = "id_identity_mismatch";
        }
      }
      nextMap.set(el.n, {
        role: el.role,
        axIdentifier: el.ax_identifier,
        rendered,
      });
    }

    if (keyframeReason) {
      this.#lastChainId = ax.chain_id;
      this.#lastBundleId = ax.target_bundle_id;
      this.#lastPid = ax.target_pid;
      this.#consecutiveDeltas = 0;
      this.#lastElements = nextMap;
      return {
        isDelta: false,
        headerSuffix: ax.chain_id ? `, keyframe chain=${ax.chain_id}` : "",
        body: [...nextMap.values()].map((entry) => entry.rendered).join("\n"),
        keyframeReason,
      };
    }

    const deltaLines: string[] = [];
    for (const [id, entry] of nextMap) {
      const prev = this.#lastElements.get(id);
      if (!prev) {
        deltaLines.push(`+ ${entry.rendered}`);
      } else if (prev.rendered !== entry.rendered) {
        deltaLines.push(`~ ${entry.rendered}`);
      }
    }
    for (const prevId of this.#lastElements.keys()) {
      if (!nextMap.has(prevId)) {
        deltaLines.push(`- #${prevId}`);
      }
    }

    if (
      deltaLines.length > maxElements ||
      deltaLines.reduce((size, line) => size + line.length + 1, 0) >
        MAX_AX_DELTA_CHARS
    ) {
      // This is a replacement observation, never a partial patch to an older table.
      // Start a new chain after a summary so omitted handles cannot leak into the next delta.
      const inserted = deltaLines.filter((line) => line.startsWith("+")).length;
      const removed = deltaLines.filter((line) => line.startsWith("-")).length;
      const updated = deltaLines.length - inserted - removed;
      let summary = `AX changes: ${inserted} inserted, ${updated} updated, ${removed} removed. Current controls:`;
      for (const el of bounded) {
        if (el.role === "AXStaticText" && !el.actions.length) continue;
        const line = nextMap.get(el.n)!.rendered;
        if (summary.length + line.length + 1 > MAX_AX_DELTA_CHARS) break;
        summary += "\n" + line;
      }
      this.reset();
      return {
        isDelta: false,
        headerSuffix: ", replacement summary",
        body: summary,
        keyframeReason: "delta_budget",
      };
    }
    this.#consecutiveDeltas += 1;
    this.#lastElements = nextMap;

    return {
      isDelta: true,
      headerSuffix: `, delta ${this.#consecutiveDeltas}/${MAX_CONSECUTIVE_AX_DELTAS} chain=${ax.chain_id}`,
      body: deltaLines.length > 0 ? deltaLines.join("\n") : "(no AX changes)",
    };
  }
}
