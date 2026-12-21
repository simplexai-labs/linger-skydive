import { AXTreeDiffer } from "../display/ax-differ.js";
import type { BufferedFrame, CompleteFrame } from "../display/composition.js";
import type { ParsedCommand } from "../parser/line-parser.js";
import type {
  AxElementsData,
  ComputerCommandResultsData,
} from "../protocol/types.js";

interface Point {
  readonly x: number;
  readonly y: number;
}

export const CHANGE_MODALITY =
  "Change modality now. No more coordinate clicks in this area. Use a verified AX #N, open, a keyboard shortcut or inspect. Never repeat a completed action.";

/** Count only acknowledged UI work. An action batch has one observation;
 * receipt count and observation count intentionally differ. */
export class UIProgress {
  #anchor?: Point;
  #clicks = 0;
  #unchanged = 0;
  #blocked?: Point;

  get unchangedSteps(): number {
    return this.#unchanged;
  }
  get requiresAlternative(): boolean {
    return this.#unchanged >= 3 || !!this.#blocked;
  }

  #near(a: Point, b: Point): boolean {
    return Math.abs(a.x - b.x) <= 16 && Math.abs(a.y - b.y) <= 16;
  }

  rejects(point?: Point): boolean {
    return (
      !!point &&
      (this.#unchanged >= 3 ||
        (!!this.#blocked && this.#near(this.#blocked, point)))
    );
  }

  acknowledge(command: ParsedCommand, point?: Point): void {
    if (!["click", "double"].includes(command.verb) || !point) {
      if (!["inspect", "wait", "release"].includes(command.verb)) {
        this.#clicks = 0;
        this.#anchor = undefined;
      }
      return;
    }
    // Use a fixed anchor in desktop points. Chaining pairwise distances
    // would treat a line of adjacent controls as one target.
    if (!this.#anchor || !this.#near(this.#anchor, point)) {
      this.#anchor = point;
      this.#clicks = 0;
    }
    if (++this.#clicks >= 3) this.#blocked = this.#anchor;
  }

  observe(
    before: BufferedFrame | undefined,
    after: CompleteFrame | undefined,
    previousAX: AxElementsData | undefined,
    nextAX: AxElementsData | undefined,
    receipt: ComputerCommandResultsData,
    tail?: CompleteFrame,
  ): boolean | undefined {
    const meta = after?.meta;
    const prior = before?.meta;
    // A newer capture is mandatory, including on old companions that do not
    // provide an explicit luma comparison. Never fall back to the same frame.
    if (
      !before ||
      !prior ||
      !after ||
      !meta ||
      after.seq <= before.seq ||
      meta.tile_budget_tier === "inspect" ||
      (receipt.completed_monotonic_ms !== undefined &&
        (meta.capture_monotonic_ms ?? -1) < receipt.completed_monotonic_ms) ||
      (meta.verification_cmd_id !== undefined &&
        meta.verification_cmd_id !== receipt.cmd_id)
    ) {
      this.#unchanged = 0;
      return;
    }
    if (
      before.frameGen !== after.frameGen ||
      prior.display_id !== meta.display_id ||
      prior.capture_pid !== meta.capture_pid ||
      prior.capture_bundle_id !== meta.capture_bundle_id ||
      prior.frontmost_bundle_id !== meta.frontmost_bundle_id
    ) {
      this.#unchanged = this.#clicks = 0;
      this.#anchor = this.#blocked = undefined;
      return false;
    }
    const screenUnchanged =
      meta.verification_cmd_id === receipt.cmd_id
        ? meta.screen_unchanged_after_action
        : before.jpeg?.length && before.jpeg.length > 256
          ? Buffer.from(
              before.jpeg.buffer,
              before.jpeg.byteOffset,
              before.jpeg.byteLength,
            ).equals(after.jpeg)
          : undefined;
    const post = receipt.post_state;
    // A static wait/release can publish the latest AX scan after the
    // action JPEG. It may extend the scan window, never replace that JPEG.
    const scanThrough =
      tail &&
      tail.seq > after.seq &&
      tail.frameGen === after.frameGen &&
      tail.meta.display_id === meta.display_id &&
      tail.meta.capture_pid === meta.capture_pid &&
      tail.meta.capture_bundle_id === meta.capture_bundle_id &&
      tail.meta.frontmost_bundle_id === meta.frontmost_bundle_id &&
      tail.meta.screen_unchanged_after_action === true &&
      tail.meta.tile_budget_tier !== "inspect"
        ? tail.seq
        : after.seq;
    const scan =
      nextAX &&
      nextAX.frame_seq > before.seq &&
      nextAX.frame_seq <= scanThrough &&
      (meta.capture_pid === undefined ||
        nextAX.target_pid === meta.capture_pid) &&
      (meta.capture_bundle_id === undefined ||
        nextAX.target_bundle_id === meta.capture_bundle_id)
        ? nextAX
        : undefined;
    const changed =
      post?.window_opened ||
      post?.focus_changed ||
      post?.value_changed ||
      (previousAX && scan
        ? AXTreeDiffer.materiallyChanged(previousAX, scan)
        : !!scan?.elements.length);
    if (changed || screenUnchanged === false) {
      this.#unchanged = 0;
      if (!this.#anchor || this.#clicks < 3) this.#blocked = undefined;
    } else if (screenUnchanged && (!previousAX?.elements.length || scan)) {
      this.#unchanged += 1;
    } else {
      // Unavailable AX on a previously populated surface is not proof of stasis.
      this.#unchanged = 0;
    }
    return screenUnchanged;
  }
}
