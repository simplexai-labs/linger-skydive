import { randomUUID } from "node:crypto";
import {
  buildFencedPlannerPrompt,
  type ModelAdapter,
  type ModelTurnUsage,
  type PlannerTurnInput,
} from "../models/adapters.js";

// A draft owns a single, unparsed model stream. It cannot dispatch anything,
// update history, or emit live typing. Only the real planner can consume it.
function signature(input: PlannerTurnInput) {
  const f = input.frameMeta;
  return JSON.stringify([
    input.userText,
    input.memoryTaskId,
    input.mode,
    input.coordinateSpace,
    input.requiresVision === true,
    input.maxOutputTokens,
    input.turnNumber,
    input.maxTurns,
    f?.frame_gen,
    f?.capture_pid,
    f?.capture_bundle_id,
    f?.frontmost_bundle_id,
    f?.display_id,
    f?.width,
    f?.height,
    f?.scale,
    f?.active_display_rect,
    f?.secure_input,
    input.axElements?.target_pid,
    input.purpose,
    input.formatRetry,
    input.enableThinking,
    input.roiRect,
    buildFencedPlannerPrompt(input),
  ]);
}
function identical(a?: Uint8Array, b?: Uint8Array) {
  return (
    a === b ||
    (a && b && Buffer.from(a.buffer, a.byteOffset, a.length).equals(b))
  );
}

export class VoiceDraft {
  readonly #abort = new AbortController();
  readonly #iterator: AsyncIterator<string>;
  readonly #first: Promise<IteratorResult<string> | undefined>;
  readonly #expiry: ReturnType<typeof setTimeout>;
  readonly #key: string;
  #usage?: ModelTurnUsage;

  constructor(
    private readonly model: ModelAdapter,
    private readonly input: PlannerTurnInput,
  ) {
    this.#key = signature(input);
    const signal = this.#abort.signal;
    const stream = model.planStream(
      {
        ...input,
        turnId: "voice-draft-" + randomUUID(),
        taskSignal: signal,
        generationSignal: signal,
        onUsage: (usage) => {
          this.#usage = usage;
        },
      },
      signal,
    );
    this.#iterator = stream[Symbol.asyncIterator]();
    // Read one chunk for TTFT overlap. Let the transport provide backpressure.
    this.#first = this.#iterator.next().catch(() => undefined);
    this.#expiry = setTimeout(() => this.cancel(), 5000);
    this.#expiry.unref?.();
  }

  cancel() {
    clearTimeout(this.#expiry);
    if (this.#abort.signal.aborted) return;
    this.#abort.abort();
    void this.#iterator.return?.().catch(() => undefined);
  }

  async *consume(
    model: ModelAdapter,
    current: PlannerTurnInput,
    signal: AbortSignal,
  ) {
    const stop = () => this.cancel();
    const generation = current.generationSignal;
    const valid =
      !this.#abort.signal.aborted &&
      this.model === model &&
      !current.inspectJpeg &&
      !current.frameMeta?.secure_input &&
      identical(this.input.frameJpeg, current.frameJpeg) &&
      identical(this.input.roiJpeg, current.roiJpeg) &&
      this.#key === signature(current);
    clearTimeout(this.#expiry);
    if (valid && !signal.aborted && !generation?.aborted) {
      signal.addEventListener("abort", stop, { once: true });
      generation?.addEventListener("abort", stop, { once: true });
      try {
        let item = await this.#first;
        if (item && !item.done) {
          while (!item.done && !this.#abort.signal.aborted) {
            yield item.value;
            item = await this.#iterator.next();
          }
          if (this.#usage) current.onUsage?.(this.#usage);
          return;
        }
      } finally {
        signal.removeEventListener("abort", stop);
        generation?.removeEventListener("abort", stop);
        this.cancel();
      }
    }
    this.cancel();
    if (!signal.aborted && !generation?.aborted)
      yield* model.planStream(current, signal);
  }
}
