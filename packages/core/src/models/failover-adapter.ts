import {
  SkydiveModelError,
  type ModelAdapter,
  type PlannerTurnInput,
  type SkydiveModelCapabilities,
  type SkydiveModelProvider,
} from "./adapters.js";
import type { FastDeciderRequest } from "../safety/fast-decider.js";

export interface FailoverEvent {
  readonly reason: string;
  readonly error: unknown;
  readonly fromAdapterId: string;
  readonly toAdapterId: string;
}

export interface FailoverModelAdapterOptions {
  readonly primary: ModelAdapter;
  readonly fallback: ModelAdapter;
  readonly onFailover?: (reason: string, event: FailoverEvent) => void;
  readonly shouldFailover?: (err: unknown) => boolean;
  readonly id?: string;
}

const FAILOVER_HTTP_STATUSES = new Set<number>([408, 502, 503, 504, 522, 524]);

const FAILOVER_ERROR_CODES = new Set<string>([
  "ECONNREFUSED",
  "ECONNRESET",
  "ETIMEDOUT",
  "ENOTFOUND",
  "EAI_AGAIN",
  "EHOSTUNREACH",
  "ENETUNREACH",
  "EPIPE",
  "ECONNABORTED",
  "UND_ERR_CONNECT_TIMEOUT",
  "UND_ERR_HEADERS_TIMEOUT",
  "UND_ERR_BODY_TIMEOUT",
  "UND_ERR_SOCKET",
  "FETCH_ERROR",
]);

const FAILOVER_MESSAGE_RE =
  /(?:\b(?:502|503|504)\b|bad gateway|service unavailable|gateway timeout|fetch failed|network error|socket hang up|connection refused|connection reset|timed?\s*out|econnrefused|econnreset|etimedout|enotfound|eai_again)/i;

function extractNumericStatus(
  record: Record<string, unknown>,
): number | undefined {
  if (typeof record.status === "number" && Number.isFinite(record.status)) {
    return record.status;
  }
  if (
    typeof record.statusCode === "number" &&
    Number.isFinite(record.statusCode)
  ) {
    return record.statusCode;
  }
  const response = record.response;
  if (typeof response === "object" && response !== null) {
    const respStatus = (response as Record<string, unknown>).status;
    if (typeof respStatus === "number" && Number.isFinite(respStatus)) {
      return respStatus;
    }
  }
  return undefined;
}

function matchesFailoverError(err: unknown, depth: number): boolean {
  if (depth > 3 || err === null || err === undefined) return false;

  if (
    err instanceof SkydiveModelError &&
    (err.code === "MODEL_CONFIG_ERROR" ||
      err.code === "MODEL_VISION_UNSUPPORTED")
  ) {
    return false;
  }

  if (typeof err === "object") {
    const record = err as Record<string, unknown>;
    const status = extractNumericStatus(record);
    if (status !== undefined) {
      return FAILOVER_HTTP_STATUSES.has(status);
    }

    if (
      typeof record.code === "string" &&
      FAILOVER_ERROR_CODES.has(record.code.toUpperCase())
    ) {
      return true;
    }

    if (record.name === "TimeoutError") {
      return true;
    }

    if (
      typeof record.message === "string" &&
      FAILOVER_MESSAGE_RE.test(record.message)
    ) {
      return true;
    }

    if ("cause" in record && record.cause !== undefined) {
      return matchesFailoverError(record.cause, depth + 1);
    }
  }

  if (typeof err === "string") {
    return FAILOVER_MESSAGE_RE.test(err);
  }

  return false;
}

/**
 * Default failover predicate matching transient network, timeout, and
 * HTTP 502/503/504 gateway failures while excluding auth/config/validation errors.
 */
export function isDefaultFailoverError(err: unknown): boolean {
  return matchesFailoverError(err, 0);
}

function formatFailoverReason(err: unknown): string {
  if (err instanceof Error) {
    return err.message.length > 0 ? err.message : err.name;
  }
  if (typeof err === "string") {
    return err;
  }
  return "primary adapter failed";
}

function isCallerAborted(
  input: PlannerTurnInput | undefined,
  signal: AbortSignal | undefined,
): boolean {
  return Boolean(
    signal?.aborted ||
    input?.taskSignal?.aborted ||
    input?.generationSignal?.aborted,
  );
}

/**
 * Wraps a primary and fallback ModelAdapter with sticky failover semantics.
 *
 * Critical streaming invariant:
 * - If primary fails BEFORE emitting any non-empty text/command token, transparently
 *   switches to fallback and streams the turn cleanly.
 * - If primary fails AFTER emitting partial output, rethrows instead of corrupting
 *   the in-flight action stream.
 */
export class FailoverModelAdapter implements ModelAdapter {
  private readonly primary: ModelAdapter;
  private readonly fallback: ModelAdapter;
  private readonly onFailoverCallback?: (
    reason: string,
    event: FailoverEvent,
  ) => void;
  private readonly shouldFailoverPredicate: (err: unknown) => boolean;
  private readonly customId?: string;
  private usingFallbackState = false;

  readonly decide?: (
    request: FastDeciderRequest,
    signal?: AbortSignal,
  ) => Promise<{ readonly score0to4: number; readonly reason: string }>;

  constructor(options: FailoverModelAdapterOptions) {
    this.primary = options.primary;
    this.fallback = options.fallback;
    this.onFailoverCallback = options.onFailover;
    this.shouldFailoverPredicate =
      options.shouldFailover ?? isDefaultFailoverError;
    this.customId = options.id;

    if (
      typeof this.primary.decide === "function" ||
      typeof this.fallback.decide === "function"
    ) {
      this.decide = async (request: FastDeciderRequest, signal?: AbortSignal) =>
        this.decideWithFailover(request, signal);
    }
  }

  get activeAdapter(): ModelAdapter {
    return this.usingFallbackState ? this.fallback : this.primary;
  }

  get isUsingFallback(): boolean {
    return this.usingFallbackState;
  }

  resetToPrimary(): void {
    this.usingFallbackState = false;
  }

  get id(): string {
    return this.customId ?? `failover:${this.primary.id}->${this.fallback.id}`;
  }

  get provider(): SkydiveModelProvider {
    return this.activeAdapter.provider;
  }

  get model(): string {
    return this.activeAdapter.model;
  }

  get supportsVision(): boolean {
    return this.activeAdapter.supportsVision;
  }

  get canRefreshObservation(): boolean | undefined {
    return this.activeAdapter.canRefreshObservation;
  }

  get retainsAxHistory(): boolean | undefined {
    return this.activeAdapter.retainsAxHistory;
  }

  get canFollow(): boolean | undefined {
    return this.activeAdapter.canFollow;
  }

  get defaultActionTurns(): number | undefined {
    return this.activeAdapter.defaultActionTurns;
  }

  get capabilities(): Partial<SkydiveModelCapabilities> | undefined {
    return this.activeAdapter.capabilities;
  }

  get usesReasoningTokens(): boolean | undefined {
    return this.activeAdapter.usesReasoningTokens;
  }

  prepare(
    context: Pick<
      PlannerTurnInput,
      "mode" | "coordinateSpace" | "systemPrompt"
    >,
  ): void {
    this.primary.prepare?.(context);
    this.fallback.prepare?.(context);
  }

  release(task?: AbortSignal): void {
    this.primary.release?.(task);
    this.fallback.release?.(task);
  }

  async *planStream(
    input: PlannerTurnInput,
    signal?: AbortSignal,
  ): AsyncIterable<string> {
    if (this.usingFallbackState) {
      yield* this.fallback.planStream(input, signal);
      return;
    }

    let emittedAny = false;
    try {
      for await (const chunk of this.primary.planStream(input, signal)) {
        if (chunk.length > 0) {
          emittedAny = true;
        }
        yield chunk;
      }
      return;
    } catch (err: unknown) {
      if (
        emittedAny ||
        isCallerAborted(input, signal) ||
        !this.shouldFailoverPredicate(err)
      ) {
        throw err;
      }
      this.activateFallback(err);
    }

    yield* this.fallback.planStream(input.refreshForRetry?.() ?? input, signal);
  }

  private async decideWithFailover(
    request: FastDeciderRequest,
    signal?: AbortSignal,
  ): Promise<{ readonly score0to4: number; readonly reason: string }> {
    if (this.usingFallbackState) {
      if (!this.fallback.decide) {
        throw new SkydiveModelError(
          "MODEL_CONFIG_ERROR",
          `Fallback adapter ${this.fallback.id} does not support risk decisions`,
        );
      }
      return this.fallback.decide(request, signal);
    }

    if (!this.primary.decide) {
      if (!this.fallback.decide) {
        throw new SkydiveModelError(
          "MODEL_CONFIG_ERROR",
          "Neither primary nor fallback adapter supports risk decisions",
        );
      }
      return this.fallback.decide(request, signal);
    }

    try {
      return await this.primary.decide(request, signal);
    } catch (err: unknown) {
      if (
        signal?.aborted ||
        !this.fallback.decide ||
        !this.shouldFailoverPredicate(err)
      ) {
        throw err;
      }
      this.activateFallback(err);
      return this.fallback.decide(request, signal);
    }
  }

  private activateFallback(err: unknown): void {
    this.usingFallbackState = true;
    const reason = formatFailoverReason(err);
    this.onFailoverCallback?.(reason, {
      reason,
      error: err,
      fromAdapterId: this.primary.id,
      toAdapterId: this.fallback.id,
    });
  }
}
