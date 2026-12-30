import type { MediaFrameMetaData } from "../protocol/types.js";
import type { LiveFrame } from "./types.js";

interface CapturedWindow {
  readonly frame_seq: number;
  readonly frame_gen: number;
  readonly display_id: number;
  readonly input_capture_window_id: number;
  readonly input_capture_pid: number;
  readonly target_bundle_id: string;
  readonly input_capture_monotonic_ms?: number;
  readonly input_capture_ntp_ms?: number;
}

export type BackgroundTarget = CapturedWindow & {
  readonly lease_epoch: number;
};

/** Only the uninterrupted run of frames for this window can authorize writes.
 * Native code additionally checks application launch time, AX window and focus.
 */
export class BackgroundTargets {
  readonly #frames = new Map<number, CapturedWindow>();
  #last?: CapturedWindow;
  clear(): void {
    this.#frames.clear();
    this.#last = undefined;
  }
  observe(meta: MediaFrameMetaData): void {
    const pid = meta.capture_pid;
    const window = meta.capture_window_id;
    const bundle = meta.capture_bundle_id;
    if (
      meta.secure_input ||
      !pid ||
      pid <= 1 ||
      pid > 0x7fffffff ||
      !window ||
      window > 0xffffffff ||
      !bundle?.trim() ||
      bundle !== bundle.trim() ||
      meta.display_id > 0xffffffff ||
      ![pid, window, meta.seq, meta.frame_gen, meta.display_id].every(
        (v) => Number.isSafeInteger(v) && v > 0,
      )
    ) {
      this.clear();
      return;
    }
    const prev = this.#last;
    if (
      prev &&
      (prev.input_capture_pid !== pid ||
        prev.input_capture_window_id !== window ||
        prev.target_bundle_id !== bundle ||
        prev.display_id !== meta.display_id ||
        prev.frame_gen !== meta.frame_gen)
    )
      this.clear();
    if (
      prev &&
      prev.frame_gen === meta.frame_gen &&
      meta.seq <= prev.frame_seq
    ) {
      this.clear();
      return;
    }
    const target = Object.freeze({
      frame_seq: meta.seq,
      frame_gen: meta.frame_gen,
      display_id: meta.display_id,
      input_capture_pid: pid,
      input_capture_window_id: window,
      target_bundle_id: bundle,
      input_capture_monotonic_ms: meta.capture_monotonic_ms,
      input_capture_ntp_ms: meta.capture_ntp_ms,
    });
    this.#last = target;
    this.#frames.set(meta.seq, target);
    if (this.#frames.size > 64)
      this.#frames.delete(this.#frames.keys().next().value!);
  }
  forFrame(frame?: LiveFrame): CapturedWindow | undefined {
    if (!frame?.companionSeq || frame.secureInput) return;
    const observed = this.#frames.get(frame.companionSeq);
    if (
      !observed ||
      observed.frame_gen !== frame.frameGen ||
      (frame.activeDisplayId !== undefined &&
        observed.display_id !== frame.activeDisplayId) ||
      (frame.captureMonotonicMs !== undefined &&
        observed.input_capture_monotonic_ms !== frame.captureMonotonicMs)
    )
      return;
    return observed;
  }
  current(target: CapturedWindow): boolean {
    return this.#frames.get(target.frame_seq) === target;
  }
}
