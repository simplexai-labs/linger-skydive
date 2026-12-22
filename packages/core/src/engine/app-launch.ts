import type {
  ComputerCommandResultsData,
  MediaFrameMetaData,
} from "../protocol/types.js";

// During a user-requested open, frames can beat the NSWorkspace receipt.
// Quarantine them without changing the active fence. Only a new, requested
// capture after a successful native foreground check can end this transition.
export class AppLaunchObservation {
  readonly #source: MediaFrameMetaData;
  readonly bundleId: string;
  #pid?: number;
  #generation?: number;
  #seenTarget = false;

  constructor(source: MediaFrameMetaData, bundleId: string) {
    this.#source = source;
    this.bundleId = bundleId;
  }

  get ready() {
    return this.#generation !== undefined;
  }

  get pid() {
    return this.ready ? this.#pid : undefined;
  }

  observe(frame: MediaFrameMetaData): boolean {
    const source = this.#source;
    if (
      frame.secure_input ||
      source.secure_input ||
      frame.display_id !== source.display_id ||
      frame.scale !== source.scale ||
      frame.exclusion_epoch !== source.exclusion_epoch ||
      frame.interruption_revision !== source.interruption_revision ||
      frame.active_display_rect.some(
        (v, i) => v !== source.active_display_rect[i],
      ) ||
      frame.displays.length !== source.displays.length ||
      !source.displays.every((d) =>
        frame.displays.some(
          (other) =>
            d.display_id === other.display_id &&
            d.scale === other.scale &&
            !!d.rect &&
            !!other.rect &&
            d.rect.every((v, i) => v === other.rect?.[i]),
        ),
      ) ||
      frame.frame_gen < source.frame_gen ||
      frame.capture_bundle_id !== frame.frontmost_bundle_id ||
      !frame.capture_pid ||
      (this.ready && frame.frame_gen !== this.#generation)
    )
      return false;
    if (frame.capture_bundle_id !== this.bundleId) {
      return (
        !this.#seenTarget &&
        !this.ready &&
        frame.capture_pid === source.capture_pid &&
        frame.capture_bundle_id === source.capture_bundle_id &&
        frame.frontmost_bundle_id === source.frontmost_bundle_id
      );
    }
    this.#seenTarget = true;
    this.#pid ??= frame.capture_pid;
    return this.#pid === frame.capture_pid;
  }

  bind(receipt: ComputerCommandResultsData) {
    const pid = Number(receipt.observed?.open_pid);
    if (
      !receipt.ok ||
      receipt.status !== "succeeded" ||
      receipt.aborted_at !== undefined ||
      !Number.isSafeInteger(pid) ||
      pid <= 1 ||
      String(pid) !== receipt.observed?.open_pid ||
      receipt.observed.open !== this.bundleId ||
      receipt.post_state?.app_activated !== this.bundleId ||
      (this.#pid !== undefined && this.#pid !== pid)
    )
      return false;
    this.#pid = pid;
    return true;
  }

  accept(
    frame: MediaFrameMetaData,
    requestId: string,
    afterSeq: number,
    completedAt: number,
  ) {
    if (
      !this.#pid ||
      this.ready ||
      frame.seq <= afterSeq ||
      frame.request_id !== requestId ||
      (frame.capture_monotonic_ms ?? -1) < completedAt ||
      frame.tile_budget_tier !== "standard" ||
      frame.roi_rect ||
      frame.roi_native_1x ||
      frame.capture_pid !== this.#pid ||
      frame.capture_bundle_id !== this.bundleId ||
      !this.observe(frame)
    )
      return false;
    this.#generation = frame.frame_gen;
    return true;
  }
}
