import { randomUUID } from "node:crypto";

/** One stop requires both a local drain and proof of native cleanup.
 * A later stop or disconnect permanently retires this cancellation id.
 */
export class InputCleanup {
  readonly id = randomUUID();
  readonly done: Promise<void>;
  readonly #finish: () => void;
  #local = false;
  #native = false;
  #state: "pending" | "verified" | "unverified" = "pending";
  readonly #timer: NodeJS.Timeout;

  constructor(
    readonly requiresAck: boolean,
    readonly verifyNeutral = false,
  ) {
    let resolve!: () => void;
    this.done = new Promise<void>((finish) => {
      resolve = finish;
    });
    this.#finish = resolve;
    this.#timer = setTimeout(() => this.fail(), 2500);
    this.#timer.unref?.();
  }

  get state() {
    return this.#state;
  }
  localDone(): void {
    this.#local = true;
    if (this.#native) this.#settle("verified");
  }
  acknowledge(ok: boolean, neutral?: boolean): void {
    if (!ok || (this.verifyNeutral && neutral !== true)) return this.fail();
    this.#native = true;
    if (this.#local) this.#settle("verified");
  }
  fail(): void {
    this.#settle("unverified");
  }
  #settle(state: "verified" | "unverified"): void {
    if (this.#state !== "pending") return;
    clearTimeout(this.#timer);
    this.#state = state;
    this.#finish();
  }
}
