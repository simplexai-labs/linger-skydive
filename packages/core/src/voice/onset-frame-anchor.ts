/**
 * Speech-onset visual frame anchor tracker and opt-in system audio loopback
 * capture policy descriptor.
 *
 * Binds the exact VAD speech-onset millisecond timestamp to the visual frame
 * captured at or immediately before speech began, preventing fast-moving UI
 * transitions during an utterance from shifting what "this" / "that" referred
 * to when the user started speaking.
 */

import type { FrameRing } from "../display/composition.js";

export const DEFAULT_ONSET_LOOKBACK_WINDOW_MS = 1_500 as const;
export const DEFAULT_ONSET_MAX_CHECKPOINTS = 64 as const;

export interface FrameCheckpoint {
  readonly seq: number;
  readonly capturedAtMs: number;
}

export interface LockedOnsetAnchor {
  readonly onsetMs: number;
  readonly anchorFrameSeq: number;
  readonly frameCapturedAtMs: number;
  readonly deltaMs: number;
  readonly annotation: string;
}

export interface SystemAudioCapturePolicy {
  readonly enabled: boolean;
  readonly excludesCurrentProcessAudio: boolean;
  readonly requiresPerSessionConsent: boolean;
  readonly indicatorVisible: boolean;
}

export interface OnsetFrameAnchorOptions {
  readonly maxCheckpoints?: number;
  readonly lookbackWindowMs?: number;
  readonly systemAudioPolicy?: Partial<SystemAudioCapturePolicy>;
}

export const DEFAULT_SYSTEM_AUDIO_CAPTURE_POLICY: Readonly<SystemAudioCapturePolicy> =
  Object.freeze({
    enabled: false,
    excludesCurrentProcessAudio: true,
    requiresPerSessionConsent: true,
    indicatorVisible: false,
  });

export function createSystemAudioCapturePolicy(
  overrides?: Partial<SystemAudioCapturePolicy>,
): SystemAudioCapturePolicy {
  const enabled = overrides?.enabled ?? false;
  return {
    enabled,
    excludesCurrentProcessAudio: overrides?.excludesCurrentProcessAudio ?? true,
    requiresPerSessionConsent: overrides?.requiresPerSessionConsent ?? true,
    indicatorVisible: overrides?.indicatorVisible ?? enabled,
  };
}

export function formatOnsetFrameAnnotation(
  anchor: Pick<LockedOnsetAnchor, "anchorFrameSeq">,
): string {
  return `[speech_onset_frame=seq#${String(anchor.anchorFrameSeq)}]`;
}

export function attachOnsetAnchorToUtterance(
  utterance: string,
  anchor: LockedOnsetAnchor | undefined,
): string {
  const trimmed = utterance.trim();
  if (!anchor) return trimmed;
  return trimmed ? `${anchor.annotation} ${trimmed}` : anchor.annotation;
}

export class OnsetFrameAnchorTracker {
  readonly #maxCheckpoints: number;
  readonly #lookbackWindowMs: number;
  readonly #checkpoints: FrameCheckpoint[] = [];
  #currentAnchor: LockedOnsetAnchor | undefined;
  #systemAudioPolicy: SystemAudioCapturePolicy;

  constructor(options: OnsetFrameAnchorOptions = {}) {
    this.#maxCheckpoints = Math.max(
      1,
      Math.trunc(options.maxCheckpoints ?? DEFAULT_ONSET_MAX_CHECKPOINTS),
    );
    this.#lookbackWindowMs = Math.max(
      0,
      options.lookbackWindowMs ?? DEFAULT_ONSET_LOOKBACK_WINDOW_MS,
    );
    this.#systemAudioPolicy = createSystemAudioCapturePolicy(
      options.systemAudioPolicy,
    );
  }

  get checkpoints(): readonly FrameCheckpoint[] {
    return [...this.#checkpoints];
  }

  get systemAudioPolicy(): SystemAudioCapturePolicy {
    return { ...this.#systemAudioPolicy };
  }

  setSystemAudioPolicy(
    update: Partial<SystemAudioCapturePolicy>,
  ): SystemAudioCapturePolicy {
    const nextEnabled = update.enabled ?? this.#systemAudioPolicy.enabled;
    const indicatorVisible =
      update.indicatorVisible ??
      (update.enabled !== undefined
        ? nextEnabled
        : this.#systemAudioPolicy.indicatorVisible);
    this.#systemAudioPolicy = {
      enabled: nextEnabled,
      excludesCurrentProcessAudio:
        update.excludesCurrentProcessAudio ??
        this.#systemAudioPolicy.excludesCurrentProcessAudio,
      requiresPerSessionConsent:
        update.requiresPerSessionConsent ??
        this.#systemAudioPolicy.requiresPerSessionConsent,
      indicatorVisible,
    };
    return this.systemAudioPolicy;
  }

  /**
   * Records a rolling timestamped visual frame checkpoint. Newer frames arriving
   * after `markSpeechOnset()` intentionally do not overwrite the locked anchor.
   */
  recordFrame(seq: number, capturedAtMs: number): void {
    if (
      !Number.isFinite(seq) ||
      !Number.isFinite(capturedAtMs) ||
      seq < 0 ||
      !Number.isInteger(seq)
    ) {
      return;
    }

    const existingIdx = this.#checkpoints.findIndex((cp) => cp.seq === seq);
    if (existingIdx !== -1) {
      this.#checkpoints.splice(existingIdx, 1);
    }

    // Insert maintaining ascending capturedAtMs (ties broken by ascending seq).
    let insertIdx = this.#checkpoints.length;
    while (
      insertIdx > 0 &&
      (this.#checkpoints[insertIdx - 1]!.capturedAtMs > capturedAtMs ||
        (this.#checkpoints[insertIdx - 1]!.capturedAtMs === capturedAtMs &&
          this.#checkpoints[insertIdx - 1]!.seq > seq))
    ) {
      insertIdx -= 1;
    }
    this.#checkpoints.splice(insertIdx, 0, { seq, capturedAtMs });

    while (this.#checkpoints.length > this.#maxCheckpoints) {
      this.#checkpoints.shift();
    }
  }

  /**
   * Imports buffered frame checkpoints directly from a `FrameRing`.
   */
  syncFromFrameRing(ring: Pick<FrameRing, "snapshot">): void {
    for (const frame of ring.snapshot()) {
      const capturedAtMs = frame.meta?.capture_monotonic_ms ?? frame.ts;
      this.recordFrame(frame.seq, capturedAtMs);
    }
  }

  /**
   * Locates the exact frame captured at or immediately before `onsetMs` within
   * the configured lookback window and locks it until consumed or cleared.
   */
  markSpeechOnset(onsetMs: number): LockedOnsetAnchor | undefined {
    if (!Number.isFinite(onsetMs)) {
      this.#currentAnchor = undefined;
      return undefined;
    }

    let best: FrameCheckpoint | undefined;
    for (let i = this.#checkpoints.length - 1; i >= 0; i -= 1) {
      const cp = this.#checkpoints[i]!;
      if (cp.capturedAtMs <= onsetMs) {
        const deltaMs = onsetMs - cp.capturedAtMs;
        if (deltaMs <= this.#lookbackWindowMs) {
          best = cp;
        }
        break;
      }
    }

    if (!best) {
      this.#currentAnchor = undefined;
      return undefined;
    }

    const deltaMs = onsetMs - best.capturedAtMs;
    const anchor: LockedOnsetAnchor = {
      onsetMs,
      anchorFrameSeq: best.seq,
      frameCapturedAtMs: best.capturedAtMs,
      deltaMs,
      annotation: formatOnsetFrameAnnotation({ anchorFrameSeq: best.seq }),
    };
    this.#currentAnchor = anchor;
    return anchor;
  }

  peekCurrentAnchor(): LockedOnsetAnchor | undefined {
    return this.#currentAnchor;
  }

  /**
   * Consumes and clears the locked speech-onset anchor so it is attached once
   * to the finalized utterance turn.
   */
  consumeCurrentAnchor(): LockedOnsetAnchor | undefined {
    const current = this.#currentAnchor;
    this.#currentAnchor = undefined;
    return current;
  }

  clearCurrentAnchor(): void {
    this.#currentAnchor = undefined;
  }

  reset(): void {
    this.#checkpoints.length = 0;
    this.#currentAnchor = undefined;
  }
}
