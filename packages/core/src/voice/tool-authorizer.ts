import type { SkydiveMode } from "../protocol/types.js";

export type VoiceToolName = "skydive_act" | "skydive_guide" | "skydive_stop";

export interface HumanUtteranceGrant {
  readonly sessionId: string;
  readonly generation: number;
  readonly inputItemId: string;
  readonly transcript: string;
  readonly grantedAtMs: number;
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

/**
 * Enforces that only a completed, non-empty human utterance in the active
 * `(sessionId, generation)` grants screen-acting or guide tool authorization.
 * Raw VAD `speech_started`, interim `in_progress` transcripts, and background
 * `note()`/`tell()` context updates never authorize tools (`P0-01`, `A01..A05`).
 */
export class VoiceToolAuthorizer {
  #sessionId: string;
  #generation: number;
  #activeGrant: HumanUtteranceGrant | undefined;
  readonly #seenCallIds = new Set<string>();

  constructor(sessionId: string, generation: number) {
    this.#sessionId = sessionId;
    this.#generation = generation;
  }

  rotateSession(sessionId: string, generation: number): void {
    this.#sessionId = sessionId;
    this.#generation = generation;
    this.#activeGrant = undefined;
    this.#seenCallIds.clear();
  }

  /**
   * Called on raw `speech_started` (barge-in): revokes any prior turn's grant
   * without granting new authority until a final human transcript arrives.
   */
  onSpeechStarted(): void {
    this.#activeGrant = undefined;
  }

  /**
   * Called ONLY when a final (`status !== "in_progress"`) non-empty human
   * transcript is observed for `inputItemId`.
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
    const normalized = params.transcript.trim();
    if (normalized.length === 0 || params.inputItemId.trim().length === 0) {
      return false;
    }
    this.#activeGrant = {
      sessionId: params.sessionId,
      generation: params.generation,
      inputItemId: params.inputItemId,
      transcript: normalized,
      grantedAtMs: Date.now(),
    };
    return true;
  }

  revokeAll(): void {
    this.#activeGrant = undefined;
  }

  onReplyCompleted(responseHadPendingTools: boolean): void {
    if (!responseHadPendingTools) {
      this.#activeGrant = undefined;
    }
  }

  authorize(params: {
    readonly sessionId: string;
    readonly generation: number;
    readonly callId: string;
    readonly toolName: string;
    readonly userMode: SkydiveMode;
    readonly requestedMode?: SkydiveMode;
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
    if (!grant) {
      return { authorized: false, reason: "missing_final_human_transcript" };
    }
    if (
      params.inputItemId !== undefined &&
      params.inputItemId.length > 0 &&
      params.inputItemId !== grant.inputItemId
    ) {
      return { authorized: false, reason: "missing_final_human_transcript" };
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
 * Strictly serializes voice-delegated `PlannerLoop` turns FIFO so multi-tool
 * responses never self-cancel with `superseded_by_new_turn`, and suppresses
 * late completions from cancelled/superseded responses (`P1-05`, `P1-06`, `A11`).
 */
export class VoiceToolExecutionQueue {
  #sessionId: string;
  #generation: number;
  readonly #cancelledResponses = new Set<string>();
  #tail: Promise<void> = Promise.resolve();

  constructor(sessionId: string, generation: number) {
    this.#sessionId = sessionId;
    this.#generation = generation;
  }

  rotateSession(sessionId: string, generation: number): void {
    this.#sessionId = sessionId;
    this.#generation = generation;
    this.#cancelledResponses.clear();
  }

  cancelResponse(responseId: string): void {
    if (responseId.length > 0) {
      this.#cancelledResponses.add(responseId);
    }
  }

  isTicketCurrent(ticket: QueuedVoiceToolTicket): boolean {
    return (
      ticket.sessionId === this.#sessionId &&
      ticket.generation === this.#generation &&
      !this.#cancelledResponses.has(ticket.responseId)
    );
  }

  enqueue<T>(
    ticket: QueuedVoiceToolTicket,
    work: () => Promise<T>,
  ): Promise<
    { readonly stale: true } | { readonly stale: false; readonly value: T }
  > {
    const run = async (): Promise<
      { readonly stale: true } | { readonly stale: false; readonly value: T }
    > => {
      if (!this.isTicketCurrent(ticket)) {
        return { stale: true };
      }
      const value = await work();
      if (!this.isTicketCurrent(ticket)) {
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
