import type { SkydiveMode } from "../protocol/types.js";
import { hasExplicitDesktopActionIntent } from "./voice-intent-router.js";

export type VoiceToolName = "skydive_act" | "skydive_guide" | "skydive_stop";

export interface HumanUtteranceGrant {
  readonly sessionId: string;
  readonly generation: number;
  readonly inputItemId: string;
  readonly transcript: string;
  readonly grantedAtMs: number;
  boundResponseId?: string;
}

export type ToolAuthorizationDecision =
  | {
      readonly authorized: true;
      readonly toolName: VoiceToolName;
      readonly effectiveMode?: SkydiveMode;
      readonly latestWords: string;
    }
  | {
      readonly authorized: false;
      readonly reason:
        | "duplicate_call_id"
        | "session_mismatch"
        | "background_update_unauthorized"
        | "missing_final_human_transcript"
        | "response_grant_mismatch"
        | "missing_explicit_action_intent"
        | "guide_mode_acting_denied"
        | "unknown_tool";
    };

/**
 * Clamps a tool's requested execution mode so it can never escalate beyond the
 * user's configured global `userMode` or mutate global settings (`P0-02`).
 */
export function clampVoiceToolMode(
  userMode: SkydiveMode,
  toolName: "skydive_act" | "skydive_guide",
  requestedMode?: SkydiveMode,
): SkydiveMode | undefined {
  if (toolName === "skydive_guide") {
    return "guide";
  }
  if (userMode === "guide") {
    return undefined; // Acting is strictly forbidden while user is in Guide mode.
  }
  if (userMode === "dry-run") {
    return "dry-run";
  }
  if (userMode === "background") {
    if (requestedMode === "dry-run") return "dry-run";
    return "background";
  }
  // userMode === "drive"
  if (
    requestedMode === "dry-run" ||
    requestedMode === "background" ||
    requestedMode === "drive"
  ) {
    return requestedMode;
  }
  return "drive";
}

const MAX_CANCELLED_INPUT_IDS = 128;

/**
 * Enforces that only a completed, uncancelled human utterance in the active
 * `(sessionId, generation)` bound to the active `responseId` grants screen-acting
 * or guide tool authorization. Raw VAD `speech_started`, interim `in_progress`
 * transcripts, cancelled (`Escape`) inputs whose late transcription arrives
 * afterwards, stale `response_id` events, and non-action small-talk calls never
 * authorize screen actions (`P0-01`, `R2-P0-01`, `R2-P0-02`).
 */
export class VoiceToolAuthorizer {
  #sessionId: string;
  #generation: number;
  #activeGrant: HumanUtteranceGrant | undefined;
  #currentSpeechInputId: string | undefined;
  #activeSpeechCancelled = false;
  readonly #cancelledInputIds = new Set<string>();
  readonly #seenCallIds = new Set<string>();

  constructor(sessionId: string, generation: number) {
    this.#sessionId = sessionId;
    this.#generation = generation;
  }

  rotateSession(sessionId: string, generation: number): void {
    this.#sessionId = sessionId;
    this.#generation = generation;
    this.#activeGrant = undefined;
    this.#currentSpeechInputId = undefined;
    this.#activeSpeechCancelled = false;
    this.#cancelledInputIds.clear();
    this.#seenCallIds.clear();
  }

  /**
   * Called on raw `speech_started` (barge-in): revokes any prior turn's grant
   * and tracks the new input item without granting authority until its final
   * human transcript arrives.
   */
  onSpeechStarted(inputItemId?: string): void {
    this.#activeGrant = undefined;
    this.#activeSpeechCancelled = false;
    const trimmed = inputItemId?.trim();
    this.#currentSpeechInputId =
      trimmed && trimmed.length > 0 ? trimmed : undefined;
  }

  /**
   * Tombstones the active/specified input item on Escape or explicit abort so a
   * late `input_audio_transcription.completed` for that cancelled utterance can
   * NEVER recreate tool authorization (`R2-P0-02`).
   */
  cancelActiveInput(inputItemId?: string): void {
    this.#activeGrant = undefined;
    this.#activeSpeechCancelled = true;
    for (const raw of [this.#currentSpeechInputId, inputItemId]) {
      const id = raw?.trim();
      if (!id) continue;
      if (this.#cancelledInputIds.size >= MAX_CANCELLED_INPUT_IDS) {
        const oldest = this.#cancelledInputIds.values().next().value;
        if (oldest !== undefined) this.#cancelledInputIds.delete(oldest);
      }
      this.#cancelledInputIds.add(id);
    }
  }

  /**
   * Called ONLY when a final (`status !== "in_progress"`) non-empty human
   * transcript is observed for an uncancelled `inputItemId`.
   */
  grantFromFinalHumanTranscript(params: {
    readonly sessionId: string;
    readonly generation: number;
    readonly inputItemId: string;
    readonly transcript: string;
    readonly isInterim?: boolean;
  }): boolean {
    if (params.isInterim === true) {
      return false;
    }
    if (
      params.sessionId !== this.#sessionId ||
      params.generation !== this.#generation
    ) {
      return false;
    }
    const itemId = params.inputItemId.trim();
    const normalized = params.transcript.trim();
    if (normalized.length === 0 || itemId.length === 0) {
      return false;
    }
    if (this.#cancelledInputIds.has(itemId)) {
      return false;
    }
    if (
      this.#activeSpeechCancelled &&
      (!this.#currentSpeechInputId || this.#currentSpeechInputId === itemId)
    ) {
      this.#cancelledInputIds.add(itemId);
      return false;
    }
    this.#activeSpeechCancelled = false;
    this.#activeGrant = {
      sessionId: params.sessionId,
      generation: params.generation,
      inputItemId: itemId,
      transcript: normalized,
      grantedAtMs: Date.now(),
    };
    return true;
  }

  bindActiveGrantToResponse(responseId: string, inputItemId?: string): boolean {
    const grant = this.#activeGrant;
    const trimmedResp = responseId.trim();
    if (!grant || !trimmedResp) return false;
    if (
      inputItemId &&
      inputItemId.trim().length > 0 &&
      grant.inputItemId !== inputItemId.trim()
    ) {
      return false;
    }
    if (grant.boundResponseId && grant.boundResponseId !== trimmedResp) {
      return false;
    }
    grant.boundResponseId = trimmedResp;
    return true;
  }

  revokeAll(): void {
    this.#activeGrant = undefined;
  }

  get activeGrantTranscript(): string | undefined {
    return this.#activeGrant?.transcript;
  }

  onReplyCompleted(responseHadPendingTools: boolean): void {
    if (!responseHadPendingTools) {
      this.#activeGrant = undefined;
    }
  }

  authorize(params: {
    readonly sessionId: string;
    readonly generation: number;
    readonly responseId?: string;
    readonly callId: string;
    readonly toolName: string;
    readonly userMode: SkydiveMode;
    readonly requestedMode?: SkydiveMode;
    readonly userRequestedAction?: boolean;
    readonly isBackgroundUpdate?: boolean;
    readonly inputItemId?: string;
  }): ToolAuthorizationDecision {
    if (
      params.sessionId !== this.#sessionId ||
      params.generation !== this.#generation
    ) {
      return { authorized: false, reason: "session_mismatch" };
    }
    if (this.#seenCallIds.has(params.callId)) {
      return { authorized: false, reason: "duplicate_call_id" };
    }
    this.#seenCallIds.add(params.callId);

    if (params.isBackgroundUpdate === true) {
      return { authorized: false, reason: "background_update_unauthorized" };
    }

    if (params.toolName === "skydive_stop") {
      return {
        authorized: true,
        toolName: "skydive_stop",
        latestWords: this.#activeGrant?.transcript ?? "",
      };
    }

    if (
      params.toolName !== "skydive_act" &&
      params.toolName !== "skydive_guide"
    ) {
      return { authorized: false, reason: "unknown_tool" };
    }

    const grant = this.#activeGrant;
    if (!grant || this.#cancelledInputIds.has(grant.inputItemId)) {
      return { authorized: false, reason: "missing_final_human_transcript" };
    }
    if (
      params.inputItemId !== undefined &&
      params.inputItemId.length > 0 &&
      params.inputItemId !== grant.inputItemId
    ) {
      return { authorized: false, reason: "missing_final_human_transcript" };
    }
    if (params.responseId !== undefined) {
      const respId = params.responseId.trim();
      if (respId.length === 0) {
        return { authorized: false, reason: "response_grant_mismatch" };
      }
      if (grant.boundResponseId && grant.boundResponseId !== respId) {
        return { authorized: false, reason: "response_grant_mismatch" };
      }
      grant.boundResponseId = respId;
    }

    const hasExplicitIntent =
      params.userRequestedAction === true ||
      (params.userRequestedAction === undefined &&
        hasExplicitDesktopActionIntent(grant.transcript));
    if (params.toolName === "skydive_act" && !hasExplicitIntent) {
      return { authorized: false, reason: "missing_explicit_action_intent" };
    }

    const effectiveMode = clampVoiceToolMode(
      params.userMode,
      params.toolName,
      params.requestedMode,
    );
    if (!effectiveMode) {
      return { authorized: false, reason: "guide_mode_acting_denied" };
    }

    return {
      authorized: true,
      toolName: params.toolName,
      effectiveMode,
      latestWords: grant.transcript,
    };
  }
}

export interface QueuedVoiceToolTicket {
  readonly sessionId: string;
  readonly generation: number;
  readonly responseId: string;
  readonly callId: string;
}

/**
 * Strictly serializes voice-delegated live host turns FIFO so multi-tool
 * responses never self-cancel with `superseded_by_new_turn`, and suppresses
 * late completions from cancelled/superseded responses or global barge-ins
 * across `response.done` boundaries (`P1-05`, `P1-06`, `R2-P0-04`, `A11`).
 */
export class VoiceToolExecutionQueue {
  #sessionId: string;
  #generation: number;
  #cancelEpoch = 0;
  readonly #cancelledResponses = new Set<string>();
  #tail: Promise<void> = Promise.resolve();

  constructor(sessionId: string, generation: number) {
    this.#sessionId = sessionId;
    this.#generation = generation;
  }

  rotateSession(sessionId: string, generation: number): void {
    this.#sessionId = sessionId;
    this.#generation = generation;
    this.#cancelEpoch += 1;
    this.#cancelledResponses.clear();
  }

  cancelResponse(responseId: string): void {
    if (responseId.length > 0) {
      this.#cancelledResponses.add(responseId);
    }
  }

  cancelAllPending(): void {
    this.#cancelEpoch += 1;
  }

  isTicketCurrent(
    ticket: QueuedVoiceToolTicket,
    enqueuedEpoch?: number,
  ): boolean {
    return (
      ticket.sessionId === this.#sessionId &&
      ticket.generation === this.#generation &&
      (enqueuedEpoch === undefined || enqueuedEpoch === this.#cancelEpoch) &&
      !this.#cancelledResponses.has(ticket.responseId)
    );
  }

  enqueue<T>(
    ticket: QueuedVoiceToolTicket,
    work: () => Promise<T>,
  ): Promise<
    { readonly stale: true } | { readonly stale: false; readonly value: T }
  > {
    const enqueuedEpoch = this.#cancelEpoch;
    const run = async (): Promise<
      { readonly stale: true } | { readonly stale: false; readonly value: T }
    > => {
      if (!this.isTicketCurrent(ticket, enqueuedEpoch)) {
        return { stale: true };
      }
      const value = await work();
      if (!this.isTicketCurrent(ticket, enqueuedEpoch)) {
        return { stale: true };
      }
      return { stale: false, value };
    };

    const resultPromise = this.#tail.then(run, run);
    this.#tail = resultPromise.then(
      () => undefined,
      () => undefined,
    );
    return resultPromise;
  }
}
