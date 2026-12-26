export interface LedgerFrameRef {
  readonly seq: number;
  readonly dataUrl: string;
  readonly width: number;
  readonly height: number;
  readonly timestampMs: number;
  readonly mimeType?: string;
  readonly archived?: boolean;
}

export interface LedgerTurn {
  readonly role: "user" | "assistant";
  readonly text: string;
  readonly frames: readonly LedgerFrameRef[];
  readonly timestampMs: number;
  readonly tag?: string;
  readonly pinned?: boolean;
}

export interface PrefixLedgerOptions {
  readonly maxTokens?: number;
  readonly reserveOutputTokens?: number;
  readonly hardWatermarkRatio?: number;
  readonly idleWatermarkRatio?: number;
  readonly targetRatio?: number;
  readonly pinPrefixTokens?: number;
  readonly keepInitialFrame?: boolean;
  readonly compactEvictedSummary?: boolean;
  readonly maxSummaryChars?: number;
  readonly imageTokenEstimate?: number;
  readonly vaultLabel?: string;
  readonly nowMs?: () => number;
}

export interface AppendUserOptions {
  readonly frames?: readonly LedgerFrameRef[];
  readonly timestampMs?: number;
  readonly tag?: string;
  readonly pinned?: boolean;
}

export interface AppendAssistantOptions {
  readonly timestampMs?: number;
  readonly tag?: string;
  readonly pinned?: boolean;
}

export interface ChatWireTextPart {
  readonly type: "text";
  readonly text: string;
}

export interface ChatWireImageUrl {
  readonly url: string;
  readonly detail?: "auto" | "low" | "high";
  readonly blob_key?: string;
  readonly vision_shm?: unknown;
}

export interface ChatWireImagePart {
  readonly type: "image_url";
  readonly image_url: ChatWireImageUrl;
}

export type ChatWireContentPart = ChatWireTextPart | ChatWireImagePart;

export interface ChatWireMessage {
  readonly role: "system" | "user" | "assistant";
  readonly content: string | readonly ChatWireContentPart[];
}

export interface PrefixUsageRecord {
  readonly promptTokens?: number;
  readonly cachedTokens?: number;
  readonly inputTokens?: number;
  readonly cachedInputTokens?: number;
  readonly prompt_tokens?: number;
  readonly prompt_cache_hit_tokens?: number;
  readonly prompt_tokens_details?: {
    readonly cached_tokens?: number;
  };
}

export interface PrefixLedgerStats {
  readonly effectiveMaxTokens: number;
  readonly inputBudget: number;
  readonly estimatedTokens: number;
  readonly keptTurns: number;
  readonly attachedImages: number;
  readonly evictedTurns: number;
  readonly evictionEvents: number;
  readonly prefixEpoch: number;
  readonly needsPrefill: boolean;
  readonly prefillCount: number;
  readonly lastPrefillMs: number;
  readonly lastPromptTokens: number;
  readonly lastCachedTokens: number;
  readonly cacheHitRatio: number;
}

const DEFAULT_MAX_TOKENS = 131_072;
const DEFAULT_RESERVE_OUTPUT_TOKENS = 4096;
const DEFAULT_HARD_WATERMARK_RATIO = 0.9;
const DEFAULT_IDLE_WATERMARK_RATIO = 0.85;
const DEFAULT_TARGET_RATIO = 0.5;
const DEFAULT_PIN_PREFIX_TOKENS = 0;
const DEFAULT_MAX_SUMMARY_CHARS = 3200;
const DEFAULT_IMAGE_TOKEN_ESTIMATE = 900;
const MIN_SERVER_MAX_MODEL_LEN = 4096;
const MESSAGE_OVERHEAD_TOKENS = 4;
const DEFAULT_VAULT_LABEL = "local encrypted timeline vault";

const INTERRUPTED_REPLY_TEXT = "(interrupted before reply)";
const EVICTED_SUMMARY_TAG = "evicted_summary";
const EVICTED_SUMMARY_ACK_TAG = "evicted_summary_ack";
const EVICTED_SUMMARY_ACK_TEXT = "Acknowledged compacted timeline summary.";

const CJK_CHAR_RE =
  /[\u3000-\u303F\u3040-\u30FF\u3400-\u4DBF\u4E00-\u9FFF\uAC00-\uD7AF\uF900-\uFAFF\uFF00-\uFFEF]/u;

interface MutableFrameRef {
  readonly seq: number;
  dataUrl: string;
  readonly width: number;
  readonly height: number;
  readonly timestampMs: number;
  readonly mimeType?: string;
  archived?: boolean;
}

interface MutableTurn {
  readonly role: "user" | "assistant";
  text: string;
  frames: MutableFrameRef[];
  readonly timestampMs: number;
  readonly tag?: string;
  readonly pinned?: boolean;
}

/**
 * Deterministic token estimator accounting for CJK (~1.2 tok/char),
 * other non-ASCII (~0.75 tok/char), ASCII (~0.25 tok/char), and framing overhead.
 */
export function estimateTextTokens(text: string): number {
  if (text.length === 0) return 0;
  let cjkCount = 0;
  let asciiCount = 0;
  let otherCount = 0;

  for (const ch of text) {
    const code = ch.codePointAt(0) ?? 0;
    if (code <= 0x7f) {
      asciiCount += 1;
    } else if (CJK_CHAR_RE.test(ch)) {
      cjkCount += 1;
    } else {
      otherCount += 1;
    }
  }

  return Math.ceil(cjkCount * 1.2 + otherCount * 0.75 + asciiCount * 0.25) + 2;
}

function validNonNegativeNumber(value: unknown): number | undefined {
  if (typeof value === "number" && Number.isFinite(value) && value >= 0) {
    return value;
  }
  return undefined;
}

function clampRatio(value: number | undefined, fallback: number): number {
  if (typeof value !== "number" || !Number.isFinite(value)) return fallback;
  return Math.min(0.99, Math.max(0.05, value));
}

function cloneFrame(frame: LedgerFrameRef): MutableFrameRef {
  return {
    seq: frame.seq,
    dataUrl: frame.dataUrl,
    width: frame.width,
    height: frame.height,
    timestampMs: frame.timestampMs,
    ...(frame.mimeType !== undefined ? { mimeType: frame.mimeType } : {}),
    ...(frame.archived !== undefined ? { archived: frame.archived } : {}),
  };
}

function turnToWireMessage(turn: {
  readonly role: "user" | "assistant";
  readonly text: string;
  readonly frames: readonly LedgerFrameRef[];
}): ChatWireMessage {
  const activeFrames = turn.frames.filter(
    (frame) => !frame.archived && frame.dataUrl.length > 0,
  );
  if (activeFrames.length === 0) {
    return {
      role: turn.role,
      content: turn.text,
    };
  }

  const parts: ChatWireContentPart[] = [];
  if (turn.text.length > 0) {
    parts.push({ type: "text", text: turn.text });
  }
  for (const frame of activeFrames) {
    parts.push({
      type: "image_url",
      image_url: { url: frame.dataUrl },
    });
  }
  return {
    role: turn.role,
    content: parts,
  };
}

function formatSnippet(text: string, maxLen: number): string {
  const singleLine = text.replace(/\s+/g, " ").trim();
  if (singleLine.length <= maxLen) return singleLine;
  return `${singleLine.slice(0, Math.max(1, maxLen - 3))}...`;
}

/**
 * Strictly append-only multimodal conversation prefix shared across fast and slow
 * model calls, with hysteresis block eviction, idle rollover, and KV-cache telemetry.
 */
export class PrefixLedger {
  private readonly systemPromptText: string;
  private readonly configuredMaxTokens: number;
  private readonly reserveOutputTokens: number;
  private readonly hardWatermarkRatio: number;
  private readonly idleWatermarkRatio: number;
  private readonly targetRatio: number;
  private readonly pinPrefixTokens: number;
  private readonly keepInitialFrame: boolean;
  private readonly compactEvictedSummary: boolean;
  private readonly maxSummaryChars: number;
  private readonly imageTokenEstimate: number;
  private readonly vaultLabel: string;
  private readonly nowMs: () => number;

  private effectiveMaxTokensValue: number;
  private turnsList: MutableTurn[] = [];
  private evictedTurnsCount = 0;
  private evictionEventsCount = 0;
  private prefixEpochValue = 0;
  private needsPrefillValue = false;
  private prefillCountValue = 0;
  private lastPrefillMsValue = 0;
  private lastPromptTokensValue = 0;
  private lastCachedTokensValue = 0;
  private cacheHitRatioValue = 0;

  constructor(systemPrompt: string, options: PrefixLedgerOptions = {}) {
    this.systemPromptText = systemPrompt;
    this.configuredMaxTokens = Math.max(
      MIN_SERVER_MAX_MODEL_LEN,
      Math.floor(options.maxTokens ?? DEFAULT_MAX_TOKENS),
    );
    this.reserveOutputTokens = Math.max(
      0,
      Math.floor(options.reserveOutputTokens ?? DEFAULT_RESERVE_OUTPUT_TOKENS),
    );
    this.hardWatermarkRatio = clampRatio(
      options.hardWatermarkRatio,
      DEFAULT_HARD_WATERMARK_RATIO,
    );
    this.idleWatermarkRatio = clampRatio(
      options.idleWatermarkRatio,
      DEFAULT_IDLE_WATERMARK_RATIO,
    );
    this.targetRatio = Math.min(
      this.idleWatermarkRatio,
      clampRatio(options.targetRatio, DEFAULT_TARGET_RATIO),
    );
    this.pinPrefixTokens = Math.max(
      0,
      Math.floor(options.pinPrefixTokens ?? DEFAULT_PIN_PREFIX_TOKENS),
    );
    this.keepInitialFrame = options.keepInitialFrame ?? false;
    this.compactEvictedSummary = options.compactEvictedSummary ?? true;
    this.maxSummaryChars = Math.max(
      128,
      Math.floor(options.maxSummaryChars ?? DEFAULT_MAX_SUMMARY_CHARS),
    );
    this.imageTokenEstimate = Math.max(
      1,
      Math.floor(options.imageTokenEstimate ?? DEFAULT_IMAGE_TOKEN_ESTIMATE),
    );
    this.vaultLabel = options.vaultLabel ?? DEFAULT_VAULT_LABEL;
    this.nowMs = options.nowMs ?? (() => Date.now());
    this.effectiveMaxTokensValue = this.configuredMaxTokens;
  }

  get systemPrompt(): string {
    return this.systemPromptText;
  }

  get prefixEpoch(): number {
    return this.prefixEpochValue;
  }

  get needsPrefill(): boolean {
    return this.needsPrefillValue;
  }

  get turns(): readonly LedgerTurn[] {
    return this.turnsList;
  }

  get inputBudget(): number {
    if (this.effectiveMaxTokensValue > this.reserveOutputTokens) {
      return this.effectiveMaxTokensValue - this.reserveOutputTokens;
    }
    return Math.max(256, Math.floor(this.effectiveMaxTokensValue * 0.5));
  }

  /**
   * Clamps effective context window to min(configured, serverMaxLen) when serverMaxLen >= 4096.
   */
  clampMaxModelLen(serverMaxLen: number | null | undefined): number {
    if (
      typeof serverMaxLen === "number" &&
      Number.isFinite(serverMaxLen) &&
      serverMaxLen >= MIN_SERVER_MAX_MODEL_LEN
    ) {
      this.effectiveMaxTokensValue = Math.min(
        this.configuredMaxTokens,
        Math.floor(serverMaxLen),
      );
    }
    return this.effectiveMaxTokensValue;
  }

  /**
   * Appends a user turn while enforcing strict user/assistant alternation.
   * Triggers hysteresis block eviction ONLY if total estimated tokens exceed
   * hardWatermarkRatio * inputBudget.
   * Returns true iff eviction occurred.
   */
  appendUser(text: string, opts: AppendUserOptions = {}): boolean {
    const ts = opts.timestampMs ?? this.nowMs();
    const lastTurn = this.turnsList[this.turnsList.length - 1];
    if (lastTurn && lastTurn.role === "user") {
      this.turnsList.push({
        role: "assistant",
        text: INTERRUPTED_REPLY_TEXT,
        frames: [],
        timestampMs: ts,
        tag: "synthetic_interrupted",
      });
    }

    this.turnsList.push({
      role: "user",
      text,
      frames: (opts.frames ?? []).map(cloneFrame),
      timestampMs: ts,
      ...(opts.tag !== undefined ? { tag: opts.tag } : {}),
      ...(opts.pinned !== undefined ? { pinned: opts.pinned } : {}),
    });

    const hardLimit = this.hardWatermarkRatio * this.inputBudget;
    if (this.estimateTotalTokens() > hardLimit) {
      return this.evictToTarget(true);
    }
    return false;
  }

  /**
   * Pure append of an assistant reply with zero prefix mutation.
   */
  appendAssistant(text: string, opts: AppendAssistantOptions = {}): void {
    const ts = opts.timestampMs ?? this.nowMs();
    this.turnsList.push({
      role: "assistant",
      text,
      frames: [],
      timestampMs: ts,
      ...(opts.tag !== undefined ? { tag: opts.tag } : {}),
      ...(opts.pinned !== undefined ? { pinned: opts.pinned } : {}),
    });
  }

  /**
   * Returns true when output has finished (last turn is assistant), estimated usage
   * is at or above idleWatermarkRatio * inputBudget, and evictable pairs exist.
   */
  shouldIdleRollover(): boolean {
    const lastTurn = this.turnsList[this.turnsList.length - 1];
    if (!lastTurn || lastTurn.role !== "assistant") {
      return false;
    }
    if (
      this.estimateTotalTokens() <
      this.idleWatermarkRatio * this.inputBudget
    ) {
      return false;
    }
    const { evictStart, evictEnd } = this.computeEvictionWindow(false);
    return this.countEvictablePairs(evictStart, evictEnd) > 0;
  }

  /**
   * Proactively compacts down to targetRatio once output finishes and usage >= idleWatermarkRatio.
   */
  rolloverIfIdle(): boolean {
    if (!this.shouldIdleRollover()) {
      return false;
    }
    return this.evictToTarget(false);
  }

  /**
   * Builds the exact OpenAI-compatible multimodal message array.
   * Prefix messages remain byte-identical across appends while prefixEpoch is unchanged.
   */
  buildMessages(): ChatWireMessage[] {
    const messages: ChatWireMessage[] = [
      { role: "system", content: this.systemPromptText },
    ];
    for (const turn of this.turnsList) {
      messages.push(turnToWireMessage(turn));
    }
    return messages;
  }

  /**
   * Returns a ChatWireMessage[] with a trailing ephemeral user turn WITHOUT mutating
   * ledger turns or prefixEpoch.
   */
  buildEphemeralView(
    text: string,
    frames: readonly LedgerFrameRef[] = [],
  ): ChatWireMessage[] {
    const messages = this.buildMessages();
    const lastMessage = messages[messages.length - 1];
    if (lastMessage && lastMessage.role === "user") {
      messages.push({
        role: "assistant",
        content: INTERRUPTED_REPLY_TEXT,
      });
    }
    messages.push(
      turnToWireMessage({
        role: "user",
        text,
        frames,
      }),
    );
    return messages;
  }

  /**
   * Strips inline image data URLs from turns older than the most recent keepRecentFrames,
   * appending [archived frame seq=...] text references and incrementing prefixEpoch if any pruned.
   */
  pruneOlderImages(keepRecentFrames = 3): number {
    const keepBudget = Math.max(0, Math.floor(keepRecentFrames));
    const protectedTurnIndex = this.findInitialFrameTurnIndex();

    const activeRefs: Array<{
      turn: MutableTurn;
      frame: MutableFrameRef;
      turnIdx: number;
    }> = [];
    for (let turnIdx = 0; turnIdx < this.turnsList.length; turnIdx += 1) {
      const turn = this.turnsList[turnIdx];
      if (!turn) continue;
      for (const frame of turn.frames) {
        if (!frame.archived && frame.dataUrl.length > 0) {
          activeRefs.push({ turn, frame, turnIdx });
        }
      }
    }

    const keepSet = new Set<MutableFrameRef>();
    if (keepBudget > 0) {
      for (
        let i = Math.max(0, activeRefs.length - keepBudget);
        i < activeRefs.length;
        i += 1
      ) {
        const entry = activeRefs[i];
        if (entry) {
          keepSet.add(entry.frame);
        }
      }
    }

    let pruned = 0;
    for (const { turn, frame, turnIdx } of activeRefs) {
      if (keepSet.has(frame)) continue;
      if (this.keepInitialFrame && turnIdx === protectedTurnIndex) continue;

      frame.dataUrl = "";
      frame.archived = true;
      const marker = `[archived frame seq=${String(frame.seq)}]`;
      if (!turn.text.includes(marker)) {
        turn.text = turn.text.length > 0 ? `${turn.text}\n${marker}` : marker;
      }
      pruned += 1;
    }

    if (pruned > 0) {
      this.prefixEpochValue += 1;
      this.needsPrefillValue = true;
    }
    return pruned;
  }

  /**
   * Records prompt token & KV-cache hit telemetry from model usage payloads.
   */
  recordUsage(usage: PrefixUsageRecord): void {
    const promptTokens =
      validNonNegativeNumber(usage.promptTokens) ??
      validNonNegativeNumber(usage.inputTokens) ??
      validNonNegativeNumber(usage.prompt_tokens);

    const rawCachedTokens =
      validNonNegativeNumber(usage.cachedTokens) ??
      validNonNegativeNumber(usage.cachedInputTokens) ??
      validNonNegativeNumber(usage.prompt_tokens_details?.cached_tokens) ??
      validNonNegativeNumber(usage.prompt_cache_hit_tokens);

    if (promptTokens !== undefined) {
      this.lastPromptTokensValue = Math.floor(promptTokens);
      const boundedCached =
        rawCachedTokens !== undefined
          ? Math.min(this.lastPromptTokensValue, Math.floor(rawCachedTokens))
          : 0;
      this.lastCachedTokensValue = boundedCached;
      this.cacheHitRatioValue =
        this.lastPromptTokensValue > 0
          ? boundedCached / this.lastPromptTokensValue
          : 0;
    } else if (rawCachedTokens !== undefined) {
      this.lastCachedTokensValue = Math.floor(rawCachedTokens);
      this.cacheHitRatioValue =
        this.lastPromptTokensValue > 0
          ? Math.min(1, this.lastCachedTokensValue / this.lastPromptTokensValue)
          : 0;
    }
  }

  /**
   * Invokes an async prefill callback when needsPrefill is true,
   * recording prefillCount and lastPrefillMs, and clearing needsPrefill.
   */
  async warmPrefill(
    runner: (messages: ChatWireMessage[]) => Promise<void>,
  ): Promise<boolean> {
    if (!this.needsPrefillValue) {
      return false;
    }
    const epochBefore = this.prefixEpochValue;
    const startMs = this.nowMs();
    await runner(this.buildMessages());
    const elapsedMs = Math.max(0, this.nowMs() - startMs);
    this.prefillCountValue += 1;
    this.lastPrefillMsValue = elapsedMs;
    if (this.prefixEpochValue === epochBefore) {
      this.needsPrefillValue = false;
    }
    return true;
  }

  /**
   * Returns a complete telemetry snapshot of the ledger state.
   */
  stats(): PrefixLedgerStats {
    let attachedImages = 0;
    for (const turn of this.turnsList) {
      for (const frame of turn.frames) {
        if (!frame.archived && frame.dataUrl.length > 0) {
          attachedImages += 1;
        }
      }
    }

    return {
      effectiveMaxTokens: this.effectiveMaxTokensValue,
      inputBudget: this.inputBudget,
      estimatedTokens: this.estimateTotalTokens(),
      keptTurns: this.turnsList.length,
      attachedImages,
      evictedTurns: this.evictedTurnsCount,
      evictionEvents: this.evictionEventsCount,
      prefixEpoch: this.prefixEpochValue,
      needsPrefill: this.needsPrefillValue,
      prefillCount: this.prefillCountValue,
      lastPrefillMs: this.lastPrefillMsValue,
      lastPromptTokens: this.lastPromptTokensValue,
      lastCachedTokens: this.lastCachedTokensValue,
      cacheHitRatio: this.cacheHitRatioValue,
    };
  }

  private estimateTurnTokens(turn: {
    readonly text: string;
    readonly frames: readonly LedgerFrameRef[];
  }): number {
    let activeImages = 0;
    for (const frame of turn.frames) {
      if (!frame.archived && frame.dataUrl.length > 0) {
        activeImages += 1;
      }
    }
    return (
      MESSAGE_OVERHEAD_TOKENS +
      estimateTextTokens(turn.text) +
      activeImages * this.imageTokenEstimate
    );
  }

  private estimateTotalTokens(): number {
    let total =
      MESSAGE_OVERHEAD_TOKENS + estimateTextTokens(this.systemPromptText);
    for (const turn of this.turnsList) {
      total += this.estimateTurnTokens(turn);
    }
    return total;
  }

  private findInitialFrameTurnIndex(): number {
    for (let i = 0; i < this.turnsList.length; i += 1) {
      const turn = this.turnsList[i];
      if (turn && turn.frames.length > 0) {
        return i;
      }
    }
    return -1;
  }

  private computePinnedEndIndex(): number {
    let idx = 0;
    let pinnedTokens = 0;
    const initialFrameIdx = this.keepInitialFrame
      ? this.findInitialFrameTurnIndex()
      : -1;

    while (idx < this.turnsList.length) {
      const turn = this.turnsList[idx];
      if (!turn) break;
      if (turn.tag === EVICTED_SUMMARY_TAG) {
        break;
      }

      const nextTurn = this.turnsList[idx + 1];
      const isPair = turn.role === "user" && nextTurn?.role === "assistant";
      const pairEnd = isPair ? idx + 2 : idx + 1;
      const pairTokens =
        this.estimateTurnTokens(turn) +
        (isPair && nextTurn ? this.estimateTurnTokens(nextTurn) : 0);

      const explicitPinned =
        Boolean(turn.pinned) || Boolean(isPair && nextTurn?.pinned);
      const tokenZonePinned =
        this.pinPrefixTokens > 0 && pinnedTokens < this.pinPrefixTokens;
      const initialFramePinned =
        initialFrameIdx >= idx && initialFrameIdx < pairEnd;

      if (!explicitPinned && !tokenZonePinned && !initialFramePinned) {
        break;
      }

      pinnedTokens += pairTokens;
      idx = pairEnd;
    }

    return idx;
  }

  private computeEvictionWindow(protectTrailingUser: boolean): {
    readonly pinnedEnd: number;
    readonly existingSummaryEnd: number;
    readonly evictStart: number;
    readonly evictEnd: number;
  } {
    const pinnedEnd = this.computePinnedEndIndex();
    let existingSummaryEnd = pinnedEnd;
    const maybeSummaryUser = this.turnsList[pinnedEnd];
    const maybeSummaryAck = this.turnsList[pinnedEnd + 1];
    if (
      maybeSummaryUser?.role === "user" &&
      maybeSummaryUser.tag === EVICTED_SUMMARY_TAG &&
      maybeSummaryAck?.role === "assistant" &&
      maybeSummaryAck.tag === EVICTED_SUMMARY_ACK_TAG
    ) {
      existingSummaryEnd = pinnedEnd + 2;
    }

    const evictStart = existingSummaryEnd;
    let evictEnd = this.turnsList.length;
    if (protectTrailingUser) {
      const last = this.turnsList[evictEnd - 1];
      if (last?.role === "user") {
        evictEnd -= 1;
      }
    } else {
      // During idle rollover, preserve the most recent (user, assistant) pair if more than 1 pair exists.
      if (
        evictEnd - evictStart > 2 &&
        this.turnsList[evictEnd - 2]?.role === "user" &&
        this.turnsList[evictEnd - 1]?.role === "assistant"
      ) {
        evictEnd -= 2;
      }
    }

    return { pinnedEnd, existingSummaryEnd, evictStart, evictEnd };
  }

  private countEvictablePairs(evictStart: number, evictEnd: number): number {
    let count = 0;
    let cursor = evictStart;
    while (cursor + 1 < evictEnd) {
      const u = this.turnsList[cursor];
      const a = this.turnsList[cursor + 1];
      if (u?.role === "user" && a?.role === "assistant") {
        count += 1;
        cursor += 2;
      } else {
        cursor += 1;
      }
    }
    return count;
  }

  private evictToTarget(protectTrailingUser: boolean): boolean {
    const targetTokens = Math.floor(this.targetRatio * this.inputBudget);
    const { pinnedEnd, existingSummaryEnd, evictStart, evictEnd } =
      this.computeEvictionWindow(protectTrailingUser);

    const existingSummaryTurn =
      existingSummaryEnd > pinnedEnd ? this.turnsList[pinnedEnd] : undefined;

    let currentTokens = this.estimateTotalTokens();
    // Reserve modest token headroom for the compact summary pair if we don't have one yet.
    const estimatedSummaryOverhead =
      this.compactEvictedSummary && !existingSummaryTurn
        ? Math.min(240, Math.ceil(this.maxSummaryChars * 0.25) + 16)
        : 0;

    const evicted: MutableTurn[] = [];
    let cursor = evictStart;

    while (
      cursor + 1 < evictEnd &&
      currentTokens + estimatedSummaryOverhead > targetTokens
    ) {
      const userTurn = this.turnsList[cursor];
      const assistantTurn = this.turnsList[cursor + 1];
      if (userTurn?.role === "user" && assistantTurn?.role === "assistant") {
        const pairTokens =
          this.estimateTurnTokens(userTurn) +
          this.estimateTurnTokens(assistantTurn);
        evicted.push(userTurn, assistantTurn);
        currentTokens -= pairTokens;
        cursor += 2;
      } else {
        break;
      }
    }

    if (evicted.length === 0) {
      return false;
    }

    const pinnedPrefix = this.turnsList.slice(0, pinnedEnd);
    const remainingTail = this.turnsList.slice(cursor);

    const nextTurns: MutableTurn[] = [...pinnedPrefix];
    if (this.compactEvictedSummary) {
      const summaryPair = this.buildCompactSummaryPair(
        existingSummaryTurn?.text,
        evicted,
      );
      nextTurns.push(summaryPair[0], summaryPair[1]);
    }
    nextTurns.push(...remainingTail);

    this.turnsList = nextTurns;
    this.evictedTurnsCount += evicted.length;
    this.evictionEventsCount += 1;
    this.prefixEpochValue += 1;
    this.needsPrefillValue = true;
    return true;
  }

  private buildCompactSummaryPair(
    priorSummaryText: string | undefined,
    evictedTurns: readonly MutableTurn[],
  ): readonly [MutableTurn, MutableTurn] {
    const firstTs = evictedTurns[0]?.timestampMs ?? this.nowMs();
    const lastTs =
      evictedTurns[evictedTurns.length - 1]?.timestampMs ?? firstTs;
    const totalEvicted = this.evictedTurnsCount + evictedTurns.length;

    const frameSeqs: number[] = [];
    const entryLines: string[] = [];
    for (const turn of evictedTurns) {
      for (const frame of turn.frames) {
        frameSeqs.push(frame.seq);
      }
      const snippet = formatSnippet(turn.text, 140);
      if (snippet.length > 0) {
        const roleLabel = turn.role === "user" ? "U" : "A";
        entryLines.push(
          `[${new Date(turn.timestampMs).toISOString()}] ${roleLabel}: ${snippet}`,
        );
      }
    }

    const headerLines: string[] = [
      `[Compacted timeline summary: ${String(totalEvicted)} evicted turns | ${new Date(firstTs).toISOString()}..${new Date(lastTs).toISOString()}]`,
      `Full lossless history and frames are preserved in the ${this.vaultLabel}.`,
    ];
    if (frameSeqs.length > 0) {
      headerLines.push(
        `Evicted frame refs: ${frameSeqs.slice(0, 16).map(String).join(", ")}${frameSeqs.length > 16 ? ", ..." : ""}`,
      );
    }

    const bodyParts: string[] = [...headerLines];
    if (priorSummaryText && priorSummaryText.length > 0) {
      const priorLines = priorSummaryText
        .split("\n")
        .filter(
          (line) =>
            !line.startsWith("[Compacted timeline summary:") &&
            !line.includes(this.vaultLabel),
        );
      if (priorLines.length > 0) {
        bodyParts.push(...priorLines);
      }
    }
    bodyParts.push(...entryLines);

    let summaryText = bodyParts.join("\n");
    if (summaryText.length > this.maxSummaryChars) {
      const header = headerLines.join("\n");
      const remainingBudget = Math.max(
        32,
        this.maxSummaryChars - header.length - 16,
      );
      const tailBody = bodyParts.slice(headerLines.length).join("\n");
      const truncatedTail = tailBody.slice(-remainingBudget);
      summaryText = `${header}\n...\n${truncatedTail}`.slice(
        0,
        this.maxSummaryChars,
      );
    }

    const summaryUser: MutableTurn = {
      role: "user",
      text: summaryText,
      frames: [],
      timestampMs: lastTs,
      tag: EVICTED_SUMMARY_TAG,
    };
    const summaryAck: MutableTurn = {
      role: "assistant",
      text: EVICTED_SUMMARY_ACK_TEXT,
      frames: [],
      timestampMs: lastTs,
      tag: EVICTED_SUMMARY_ACK_TAG,
    };

    return [summaryUser, summaryAck];
  }
}
