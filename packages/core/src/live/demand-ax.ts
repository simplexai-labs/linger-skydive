import type { AxElementsData, MediaFrameMetaData } from "../protocol/types.js";

export const DEMAND_AX_TIMEOUT_MS = 80;

/** A single structural lookup may be in flight for the current frame.
 * Arm it before sending, since an in-memory peer can reply synchronously. */
export class DemandAxCoordinator {
  #pending?: { id: string; frame: MediaFrameMetaData; finish: () => void };

  matches(
    table: AxElementsData,
    latest: MediaFrameMetaData | undefined,
  ): boolean {
    const pending = this.#pending;
    return (
      pending !== undefined &&
      pending.frame === latest &&
      pending.id === table.request_id &&
      latest.seq === table.frame_seq &&
      latest.capture_pid === table.target_pid &&
      (latest.capture_bundle_id ?? latest.frontmost_bundle_id) ===
        table.target_bundle_id
    );
  }

  cancel() {
    this.#pending?.finish();
  }

  request(
    frame: MediaFrameMetaData,
    signal: AbortSignal,
    randomId: () => string,
    send: (id: string) => boolean,
    onTimeout?: () => void,
  ): Promise<void> | undefined {
    if (this.#pending || signal.aborted) return;
    const id = randomId();
    return new Promise<void>((resolve) => {
      const finish = () => {
        clearTimeout(timer);
        signal.removeEventListener("abort", finish);
        if (this.#pending?.finish === finish) this.#pending = undefined;
        resolve();
      };
      const timer = setTimeout(() => {
        finish();
        onTimeout?.();
      }, DEMAND_AX_TIMEOUT_MS);
      timer.unref?.();
      signal.addEventListener("abort", finish, { once: true });
      this.#pending = { id, frame, finish };
      try {
        if (!send(id)) finish();
      } catch (error) {
        finish();
        throw error;
      }
    });
  }
}
