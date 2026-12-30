/**
 * Append-only conversation memory shared by the Fast and Slow gears (spec §4).
 *
 * Message 0 is the session system prompt and never changes. Turns alternate
 * user / assistant. The wire form of every committed turn is cached so the
 * prefix sent to the server stays byte-identical between evictions, which is
 * what lets the server reuse its prefix/KV cache.
 */
import {
  downscaleJpegWithDimensionsAsync,
  readJpegDimensions,
} from "./frames.js";
import { LIVE_PARAMS, type LiveParams } from "./params.js";
import { formatLocalClock } from "./prompts.js";
import type { VisionShmDescriptor } from "../protocol/types.js";
import type {
  ChatContentPart,
  ChatMessage,
  LiveClock,
  Usage,
} from "./types.js";

export interface LedgerImage {
  readonly seq: number;
  readonly ts: number;
  readonly width: number;
  readonly height: number;
  readonly dataUrl: string;
  /** Optional loopback zero-copy shared-memory descriptor (stripped for non-SHM endpoints). */
  readonly visionShm?: VisionShmDescriptor;
}

export interface LedgerAppendOptions {
  readonly pinned?: boolean;
  readonly tag?: string;
  readonly ts?: number;
  /** A Vault result or any transient message that may echo it. */
  readonly timelineExpiry?: {
    readonly at: number;
    readonly textWithoutRecall?: string;
  };
}

export interface LedgerTurnView {
  readonly role: "user" | "assistant";
  readonly text: string;
  readonly images: readonly LedgerImage[];
  readonly ts: number;
  readonly tag?: string;
  readonly pinned: boolean;
}

export interface LiveLedgerStats {
  readonly messages: number;
  readonly tokensEstimate: number;
  readonly inputBudget: number;
  readonly attachedImages: number;
  readonly evictions: number;
  readonly prefixEpoch: number;
  readonly needsPrefill: boolean;
  readonly promptTokensTotal: number;
  readonly cachedTokensTotal: number;
  readonly cacheHitRatio: number;
}

export interface LiveLedgerOptions {
  readonly systemPrompt: string;
  readonly params?: LiveParams;
  /** Tokens reserved for the reply; defaults to the slow gear max output. */
  readonly reserveOutputTokens?: number;
  /** Keep initial Turn-0 pinned across `0.85` idle context rollovers (defaults to `false`). */
  readonly keepInitialFrame?: boolean;
  readonly clock?: LiveClock;
}

interface Turn {
  readonly role: "user" | "assistant";
  text: string;
  images: LedgerImage[];
  readonly ts: number;
  readonly tag?: string;
  pinned: boolean;
  wire?: ChatMessage;
  timelineExpiry?: LedgerAppendOptions["timelineExpiry"];
}

interface PendingEphemeral {
  readonly text: string;
  readonly images: readonly LedgerImage[];
  readonly ts: number;
  readonly tag?: string;
}

export const AOT_COMPACT_MAX_WIDTH = 640;
export const AOT_COMPACT_MAX_HEIGHT = 352;
export const AOT_DEFAULT_WATERMARK_RATIO = 0.75;
export const AOT_DEFAULT_SLICE_BUDGET_MS = 20;

export interface AotFrameCompactionOptions {
  readonly keepRecentTurns?: number;
  readonly maxWidth?: number;
  readonly maxHeight?: number;
  readonly quality?: number;
  readonly minWatermarkRatio?: number;
  readonly force?: boolean;
  readonly includePinned?: boolean;
  readonly sliceBudgetMs?: number;
  readonly maxFramesPerRun?: number;
  readonly signal?: AbortSignal;
  readonly downscale?: (
    jpeg: Uint8Array,
    maxEdge: number,
    quality: number,
    fallbackDims?: { readonly width: number; readonly height: number },
  ) => Promise<{
    readonly jpeg: Uint8Array;
    readonly width: number;
    readonly height: number;
  }>;
}

export interface AotFrameCompactionResult {
  readonly compactedImages: number;
  readonly compactedTurns: number;
  readonly tokensBefore: number;
  readonly tokensAfter: number;
  readonly aborted: boolean;
  readonly needsPrefill: boolean;
}

export const LEDGER_SUMMARY_TAG = "ledger_summary";
export const LEDGER_SUMMARY_ACK_TAG = "ledger_summary_ack";
const SUMMARY_HEADER = "Compacted earlier timeline (screenshots omitted):";
const SUMMARY_ACK_TEXT = "# earlier timeline noted";
const SYNTHETIC_ASSISTANT_TEXT = "# no reply (interrupted)";
const SYNTHETIC_USER_TEXT = "# (no new input)";
const EXPIRED_RECALL = "[Timeline recall expired]";
const MAX_SUMMARY_CHARS = 6000;
const MAX_SUMMARY_LINES_PER_TURN = 12;

// A retry can outlive the ledger snapshot. Keep local expiry information off the
// wire, including when an adapter copies the array to append a rescue prompt.
const timelineExpiry = new WeakMap<
  ChatMessage,
  {
    at: number;
    clock: LiveClock;
    replace: () => ChatMessage;
  }
>();

export function refreshTimelineMessages(
  messages: readonly ChatMessage[],
  signal: AbortSignal,
): readonly ChatMessage[] {
  signal.throwIfAborted();
  let updated: ChatMessage[] | undefined;
  for (const [index, message] of messages.entries()) {
    const expiry = timelineExpiry.get(message);
    if (!expiry || expiry.clock() < expiry.at) continue;
    updated ??= messages.slice();
    updated[index] = expiry.replace();
    // Refreshing the system prompt can synchronously cancel a background prefill.
    signal.throwIfAborted();
  }
  return updated ?? messages;
}

/** A derived prompt cannot outlive the earliest Vault source in its input. */
export function firstTimelineExpiry(
  source: readonly ChatMessage[],
): { readonly at: number; readonly clock: LiveClock } | undefined {
  let first: { at: number; clock: LiveClock } | undefined;
  for (const part of source) {
    const expiry = timelineExpiry.get(part);
    if (expiry && expiry.at < (first?.at ?? Infinity)) {
      first = { at: expiry.at, clock: expiry.clock };
    }
  }
  return first;
}

export function expireWithTimeline(
  message: ChatMessage,
  source: readonly ChatMessage[],
  fallback: ChatMessage,
): void {
  const expiry = firstTimelineExpiry(source);
  if (expiry)
    timelineExpiry.set(message, { ...expiry, replace: () => fallback });
}

const CJK_RE =
  /[\u3000-\u303F\u3040-\u30FF\u3400-\u4DBF\u4E00-\u9FFF\uAC00-\uD7AF\uF900-\uFAFF\uFF00-\uFFEF]/u;

/** Text token estimate: CJK char = 1.2 tokens, everything else chars / 3.5. */
export function estimateLiveTextTokens(text: string): number {
  let cjk = 0;
  let other = 0;
  for (const ch of text) {
    if (CJK_RE.test(ch)) cjk += 1;
    else other += 1;
  }
  return Math.ceil(cjk * 1.2 + other / 3.5);
}

/**
 * Resolution-aware vision token estimate: scales with `width * height` in
 * `[512, 1600]` when positive dimensions are available, falling back to `fallbackTokens` (900).
 */
export function estimateLiveImageTokens(
  image: Pick<LedgerImage, "width" | "height">,
  fallbackTokens: number = LIVE_PARAMS.imageTokenEstimate,
): number {
  if (
    typeof image.width === "number" &&
    Number.isFinite(image.width) &&
    image.width > 0 &&
    typeof image.height === "number" &&
    Number.isFinite(image.height) &&
    image.height > 0
  ) {
    return Math.max(
      512,
      Math.min(1600, Math.floor((image.width * image.height) / 600)),
    );
  }
  return fallbackTokens;
}

export interface SlowViewProjection {
  readonly messages: ChatMessage[];
  readonly omittedImages: number;
  readonly compactedTextTurns: number;
  readonly estimatedTokens: number;
}

const SLOW_VIEW_BOILERPLATE_PREFIXES = [
  "[GEAR:",
  "[MODE:",
  "Active surface mode:",
  "Screen:",
  "Check the red crosshair on the newest frame first:",
  "Compare the previous pointer target with the control on the newest frame.",
  "[AX hints, verify visually]",
  "Emit EXACTLY ONE",
  "Emit exactly",
  "Emit at most ONE",
  "Output raw DSL lines only",
] as const;

function compactHistoricalFastTurnTextForSlowView(text: string): string {
  const kept: string[] = [];
  for (const line of text.split("\n")) {
    const trimmed = line.trim();
    if (!trimmed) continue;
    if (
      trimmed.startsWith("Goal:") &&
      !trimmed.includes("Live user updates:")
    ) {
      continue;
    }
    if (
      SLOW_VIEW_BOILERPLATE_PREFIXES.some((prefix) =>
        trimmed.startsWith(prefix),
      )
    ) {
      continue;
    }
    kept.push(line);
  }
  return kept.length > 0 ? kept.join("\n") : text;
}

const WAIT_ONLY_ASSISTANT_LINE_RE =
  /^(?:wait|sleep)\s+\d+(?:\.\d+)?\s*(?:ms|s)?(?:\s*#.*)?$/i;

function isWaitOnlyAssistantText(text: string): boolean {
  let sawWait = false;
  for (const rawLine of text.split(/\r?\n/u)) {
    const trimmed = rawLine.trim();
    if (!trimmed || trimmed.startsWith("#")) continue;
    if (WAIT_ONLY_ASSISTANT_LINE_RE.test(trimmed)) {
      sawWait = true;
      continue;
    }
    return false;
  }
  return sawWait;
}

function isCleanWaitAssistantTurn(turn: Turn | undefined): boolean {
  return (
    turn !== undefined &&
    turn.role === "assistant" &&
    turn.tag !== "interrupted" &&
    turn.tag !== "synthetic" &&
    isWaitOnlyAssistantText(turn.text)
  );
}

function toWire(
  role: "user" | "assistant",
  text: string,
  images: readonly LedgerImage[],
): ChatMessage {
  if (images.length === 0) return { role, content: text };
  const parts: ChatContentPart[] = [];
  if (text.length > 0) parts.push({ type: "text", text });
  for (const image of images) {
    parts.push({
      type: "image_url",
      image_url: {
        url: image.dataUrl,
        ...(image.visionShm !== undefined
          ? { vision_shm: image.visionShm }
          : {}),
      },
    });
  }
  return { role, content: parts };
}

export class LiveLedger {
  #systemPrompt: string;
  #systemWire: ChatMessage;
  #systemPromptExpiry?: { at: number; refresh: () => void };
  #nextTimelineExpiry = Infinity;
  readonly #params: LiveParams;
  readonly #reserve: number;
  readonly #keepInitialFrame: boolean;
  readonly #clock: LiveClock;

  #turns: Turn[] = [];
  #pending: PendingEphemeral | undefined;
  #maxModelLen: number | undefined;
  #evictions = 0;
  #prefixEpoch = 0;
  #needsPrefill = false;
  #promptTotal = 0;
  #cachedTotal = 0;
  #lastUsage: Usage | undefined;
  #calEpoch = -1;
  #calSentEstimate = 0;
  #calActualTokens = 0;

  constructor(options: LiveLedgerOptions) {
    this.#systemPrompt = options.systemPrompt;
    this.#systemWire = { role: "system", content: options.systemPrompt };
    this.#params = options.params ?? LIVE_PARAMS;
    this.#reserve = Math.max(
      0,
      options.reserveOutputTokens ?? this.#params.slowMaxTokens,
    );
    this.#keepInitialFrame = options.keepInitialFrame === true;
    this.#clock = options.clock ?? Date.now;
  }

  get systemPrompt(): string {
    this.#refreshExpiredTimeline();
    return this.#systemPrompt;
  }

  /** Refresh even if a timer has not fired yet, e.g. immediately after wake. */
  setSystemPromptExpiry(expiry?: { at: number; refresh: () => void }): void {
    this.#systemPromptExpiry = expiry;
  }

  #refreshExpiredTimeline(): void {
    if (!this.#systemPromptExpiry && this.#nextTimelineExpiry === Infinity)
      return;
    const now = this.#clock();
    const expiry = this.#systemPromptExpiry;
    if (expiry && expiry.at <= now) {
      this.#systemPromptExpiry = undefined;
      expiry.refresh();
    }
    if (now < this.#nextTimelineExpiry) return;
    this.#nextTimelineExpiry = Infinity;
    let changed = false;
    for (const turn of this.#turns) {
      const source = turn.timelineExpiry;
      if (!source) continue;
      if (source.at > now) {
        this.#nextTimelineExpiry = Math.min(
          this.#nextTimelineExpiry,
          source.at,
        );
        continue;
      }
      turn.text = source.textWithoutRecall ?? EXPIRED_RECALL;
      if (source.textWithoutRecall === undefined) turn.images = [];
      delete turn.timelineExpiry;
      delete turn.wire;
      changed = true;
    }
    if (changed) {
      this.#prefixEpoch += 1;
      this.#clearCalibration();
      this.#needsPrefill = true;
    }
  }

  /**
   * Updates Message 0 only when the system prompt actually changes (e.g. target OS hot-switch).
   * Returns `false` and preserves `prefixEpoch` / KV cache when identical.
   */
  setSystemPrompt(nextPrompt: string): boolean {
    if (nextPrompt === this.#systemPrompt) {
      return false;
    }
    this.#systemPrompt = nextPrompt;
    this.#systemWire = { role: "system", content: nextPrompt };
    this.#prefixEpoch += 1;
    this.#clearCalibration();
    if (this.#turns.length > 0) {
      this.#needsPrefill = true;
    }
    if (this.#lastUsage?.cachedTokens !== undefined) {
      this.#lastUsage = {
        promptTokens: this.#lastUsage.promptTokens,
        completionTokens: this.#lastUsage.completionTokens,
      };
    }
    return true;
  }

  get turns(): readonly LedgerTurnView[] {
    this.#refreshExpiredTimeline();
    return this.#turns;
  }

  get prefixEpoch(): number {
    return this.#prefixEpoch;
  }

  get evictions(): number {
    return this.#evictions;
  }

  /** A prefix rewrite has queued a background attempt. This is not a cache-hit signal. */
  get needsPrefill(): boolean {
    return this.#needsPrefill;
  }

  /** Claim the current rewrite once, before dispatch. Only a new rewrite can queue another. */
  takePrefillRequest(): number | undefined {
    if (!this.#needsPrefill) return undefined;
    this.#needsPrefill = false;
    return this.#prefixEpoch;
  }

  get lastUsage(): Usage | undefined {
    return this.#lastUsage;
  }

  get hasPendingEphemeral(): boolean {
    return this.#pending !== undefined;
  }

  get lastRole(): "user" | "assistant" | undefined {
    return this.#turns[this.#turns.length - 1]?.role;
  }

  /** Clamp the context window to the server's advertised `max_model_len`. */
  setMaxModelLen(value: number | undefined): void {
    if (typeof value === "number" && Number.isFinite(value) && value > 0) {
      this.#maxModelLen = Math.floor(value);
    }
  }

  get contextWindow(): number {
    const configured = this.#params.contextWindowTokens;
    return this.#maxModelLen !== undefined
      ? Math.min(configured, this.#maxModelLen)
      : configured;
  }

  get inputBudget(): number {
    const window = this.contextWindow;
    return window > this.#reserve * 2
      ? window - this.#reserve
      : Math.max(256, Math.floor(window / 2));
  }

  appendUser(
    text: string,
    images: readonly LedgerImage[] = [],
    options: LedgerAppendOptions = {},
  ): void {
    this.#pending = undefined;
    const ts = options.ts ?? this.#clock();
    if (this.lastRole === "user") {
      this.#push(
        "assistant",
        SYNTHETIC_ASSISTANT_TEXT,
        [],
        ts,
        false,
        "synthetic",
      );
    }
    const pinned = options.pinned === true && this.#allPinned();
    this.#push(
      "user",
      text,
      [...images],
      ts,
      pinned,
      options.tag,
      options.timelineExpiry,
    );
  }

  appendAssistant(text: string, options: LedgerAppendOptions = {}): void {
    const ts = options.ts ?? this.#clock();
    const last = this.#turns[this.#turns.length - 1];
    if (!last || last.role === "assistant") {
      this.#push("user", SYNTHETIC_USER_TEXT, [], ts, false, "synthetic");
    }
    const previous = this.#turns[this.#turns.length - 1];
    const pinned =
      (options.pinned === true || previous?.pinned === true) &&
      this.#allPinned();
    this.#push(
      "assistant",
      text,
      [],
      ts,
      pinned,
      options.tag,
      options.timelineExpiry,
    );
  }

  /** Full committed conversation, system prompt first. */
  messages(): ChatMessage[] {
    this.#refreshExpiredTimeline();
    const out: ChatMessage[] = [this.#currentSystemWire()];
    for (const turn of this.#turns) out.push(this.#wireOf(turn));
    return out;
  }

  /**
   * Read-only, non-mutating visual projection for Slow Gear reflection.
   * Preserves the system message, 100% of text turns, any explicitly `pinned`
   * frames (for lower-level callers), all frames from `preserveFromTurnIndex..end`,
   * and up to `maxRecentImages` newest unpinned historical images. Under
   * `LiveLoop` (where turns are unpinned per PR #60), older screenshots —
   * including Turn 0 once more than `maxRecentImages` newer frames exist — are
   * omitted from the wire copy ONLY, leaving `this.#turns`, `turn.wire`, and
   * Fast Gear's KV prefix cache (`prefixEpoch`) completely untouched.
   */
  messagesForSlowView(options?: {
    readonly maxRecentImages?: number;
    readonly preserveFromTurnIndex?: number;
  }): SlowViewProjection {
    this.#refreshExpiredTimeline();
    const maxRecentImages = Math.max(
      0,
      Math.floor(options?.maxRecentImages ?? this.#params.slowMaxRecentImages),
    );
    if (maxRecentImages <= 0) {
      return {
        messages: this.messages(),
        omittedImages: 0,
        compactedTextTurns: 0,
        estimatedTokens: this.estimateTokens(),
      };
    }

    // Freeze the historical projection boundary before the active Slow
    // reflection turn (`preserveFromTurnIndex`) so every active `postFrame`
    // and tool-round image (`roi_zoom` / `recall_history`) stays attached AND
    // the Slow historical prefix stays byte-identical across multi-round tool loops.
    const preserveFrom =
      options?.preserveFromTurnIndex !== undefined &&
      Number.isFinite(options.preserveFromTurnIndex)
        ? Math.min(
            this.#turns.length,
            Math.max(0, Math.floor(options.preserveFromTurnIndex)),
          )
        : this.#turns.length;

    const keepMask: boolean[][] = this.#turns.map((t) =>
      new Array<boolean>(t.images.length).fill(false),
    );
    for (let i = preserveFrom; i < this.#turns.length; i += 1) {
      keepMask[i]?.fill(true);
    }

    let keptUnpinned = 0;
    for (let i = preserveFrom - 1; i >= 0; i -= 1) {
      const turn = this.#turns[i];
      const mask = keepMask[i];
      if (!turn || !mask || turn.images.length === 0) continue;
      if (turn.pinned) {
        mask.fill(true);
        continue;
      }
      for (let j = turn.images.length - 1; j >= 0; j -= 1) {
        if (keptUnpinned < maxRecentImages) {
          mask[j] = true;
          keptUnpinned += 1;
        }
      }
    }

    // Only compact repeated historical Fast boilerplate text when the Slow view
    // is already projecting past `maxRecentImages` (i.e. at least one older
    // unpinned image is omitted). Short tasks (<= maxRecentImages) keep a 100%
    // byte-identical Fast->Slow wire prefix (spec §16.1 case 2).
    let hasOmittedHistoryImages = false;
    for (let i = 0; i < preserveFrom; i += 1) {
      const turn = this.#turns[i];
      const mask = keepMask[i];
      if (turn && mask && turn.images.length > 0 && !mask.every(Boolean)) {
        hasOmittedHistoryImages = true;
        break;
      }
    }

    const out: ChatMessage[] = [this.#currentSystemWire()];
    let omittedImages = 0;
    let compactedTextTurns = 0;
    let estimatedTokens = estimateLiveTextTokens(this.#systemPrompt);

    for (let i = 0; i < this.#turns.length; i += 1) {
      const turn = this.#turns[i];
      const mask = keepMask[i];
      if (!turn || !mask) continue;
      const shouldCompactBoilerplate =
        hasOmittedHistoryImages &&
        i > 0 &&
        i < preserveFrom &&
        turn.role === "user" &&
        !turn.pinned &&
        (turn.tag === "fast_continuation" || turn.tag === "after_slow");
      const baseText = shouldCompactBoilerplate
        ? compactHistoricalFastTurnTextForSlowView(turn.text)
        : turn.text;
      const textCompacted = baseText !== turn.text;
      if (textCompacted) {
        compactedTextTurns += 1;
      }

      if (!textCompacted && (turn.images.length === 0 || mask.every(Boolean))) {
        out.push(this.#wireOf(turn));
        estimatedTokens += this.#turnTokens(turn);
        continue;
      }
      const keptImgs: LedgerImage[] = [];
      const omittedSeqs: string[] = [];
      for (let j = 0; j < turn.images.length; j += 1) {
        const img = turn.images[j];
        if (!img) continue;
        if (mask[j]) {
          keptImgs.push(img);
        } else {
          omittedSeqs.push(String(img.seq));
          omittedImages += 1;
        }
      }
      const omittedNote =
        omittedSeqs.length > 0
          ? `${baseText}\n[screenshot seq=${omittedSeqs.join(",")} omitted; use recall_history if needed]`
          : baseText;
      out.push(this.#turnWire(turn, omittedNote, keptImgs));
      estimatedTokens += estimateLiveTextTokens(omittedNote);
      for (const img of keptImgs) {
        estimatedTokens += this.#estimateImageTokens(img);
      }
    }

    return {
      messages: out,
      omittedImages,
      compactedTextTurns,
      estimatedTokens,
    };
  }

  /**
   * Returns the wire messages for the active call, re-incorporating any pending
   * ephemeral user turn (`#pending`) if one is currently open.
   */
  currentRequestMessages(): ChatMessage[] {
    const out = this.messages();
    if (!this.#pending) return out;
    if (this.lastRole === "user") {
      out.push({ role: "assistant", content: SYNTHETIC_ASSISTANT_TEXT });
    }
    out.push(toWire("user", this.#pending.text, this.#pending.images));
    return out;
  }

  /**
   * Committed conversation plus an extra user turn that is NOT committed.
   * Call `commitEphemeral()` to keep it, `discardEphemeral()` to drop it.
   */
  messagesWithEphemeralUser(
    text: string,
    images: readonly LedgerImage[] = [],
    tag?: string,
  ): ChatMessage[] {
    const ts = this.#clock();
    this.#pending = { text, images: [...images], ts, ...(tag ? { tag } : {}) };
    const out = this.messages();
    if (this.lastRole === "user") {
      out.push({ role: "assistant", content: SYNTHETIC_ASSISTANT_TEXT });
    }
    out.push(toWire("user", text, images));
    return out;
  }

  commitEphemeral(): boolean {
    const pending = this.#pending;
    if (!pending) return false;
    this.appendUser(pending.text, pending.images, {
      ts: pending.ts,
      ...(pending.tag ? { tag: pending.tag } : {}),
    });
    return true;
  }

  discardEphemeral(): void {
    this.#pending = undefined;
  }

  /** User cancel notice + short acknowledgement (spec §4). */
  appendCancelNotice(reason: string): void {
    this.appendUser(
      `# notice: the previous task was explicitly cancelled by the user (${reason}). Do not resume or repeat it unless asked again.`,
      [],
      { tag: "cancel_notice" },
    );
    this.appendAssistant("# understood, the cancelled task stays stopped", {
      tag: "cancel_ack",
    });
  }

  estimateTokens(): number {
    this.#refreshExpiredTimeline();
    let total = estimateLiveTextTokens(this.#systemPrompt);
    for (const turn of this.#turns) total += this.#turnTokens(turn);
    return total;
  }

  #clearCalibration(): void {
    this.#calEpoch = -1;
    this.#calSentEstimate = 0;
    this.#calActualTokens = 0;
  }

  /**
   * Records a server-reported `promptTokens` measurement for the exact
   * committed ledger snapshot sent on `sentEpoch`, allowing budget guards to
   * avoid false mid-run pruning/eviction when a vision tokenizer (e.g. Qwen4
   * 32x32 patch merging) uses fewer tokens than the conservative heuristic.
   */
  recordPromptCalibration(
    sentEstimate: number,
    sentEpoch: number,
    actualPromptTokens: number | undefined,
  ): void {
    if (sentEpoch !== this.#prefixEpoch) return;
    if (
      typeof actualPromptTokens !== "number" ||
      !Number.isFinite(actualPromptTokens) ||
      actualPromptTokens <= 0
    ) {
      return;
    }
    if (
      typeof sentEstimate !== "number" ||
      !Number.isFinite(sentEstimate) ||
      sentEstimate < 1000
    ) {
      return;
    }
    if (
      actualPromptTokens < sentEstimate * 0.2 ||
      actualPromptTokens > sentEstimate * 2.5
    ) {
      return;
    }
    this.#calEpoch = sentEpoch;
    this.#calSentEstimate = sentEstimate;
    this.#calActualTokens = Math.floor(actualPromptTokens);
  }

  get hasPromptCalibration(): boolean {
    return (
      this.#calEpoch === this.#prefixEpoch &&
      this.#calActualTokens > 0 &&
      this.#calSentEstimate >= 1000
    );
  }

  get promptCalibrationScale(): number {
    return this.hasPromptCalibration
      ? this.#calActualTokens / this.#calSentEstimate
      : 1;
  }

  /**
   * Projected prompt token count for the current ledger plus `extraTokens`.
   * Uses server-calibrated append-only deltas when available on the current
   * `prefixEpoch`, otherwise falls back to `estimateTokens()`.
   */
  projectedTokens(extraTokens = 0): number {
    const extra = Math.max(0, extraTokens);
    const est = this.estimateTokens();
    if (this.hasPromptCalibration) {
      return (
        this.#calActualTokens + Math.max(0, est - this.#calSentEstimate) + extra
      );
    }
    return est + extra;
  }

  /** Before a model call: compact once usage reaches the high watermark. */
  evictIfNeeded(extraTokens = 0): boolean {
    const projected = this.projectedTokens(extraTokens);
    if (projected < this.#params.evictHighRatio * this.inputBudget) {
      return false;
    }
    return this.#compact(true, Math.max(0, extraTokens));
  }

  /** After a task: compact once usage reaches the idle watermark or prune excess local images. */
  rolloverIfIdle({ pruneLocalImages = true } = {}): boolean {
    if (
      this.projectedTokens() >=
      this.#params.rolloverIdleRatio * this.inputBudget
    ) {
      if (!this.#keepInitialFrame) {
        for (const turn of this.#turns) {
          if (turn.pinned) {
            turn.pinned = false;
          }
        }
      }
      return this.#compact(false, 0);
    }
    if (
      pruneLocalImages &&
      this.#params.localImageStripThreshold > 0 &&
      this.#attachedImages() > this.#params.localImageStripThreshold
    ) {
      return (
        this.pruneOldImages(
          this.#params.localImageStripThreshold,
          this.#params.localImageKeepTurns,
        ) > 0
      );
    }
    return false;
  }

  /**
   * Hysteresis batch pruner for low-value redundant screenshots in active local
   * Fast turns: targets ONLY (1) intermediate frames of older multi-frame
   * motion bursts (`images.slice(0, -1)`), and (2) all frames of older pure
   * `wait`-only turns — leaving pinned Turn 0, single-frame post-action
   * milestone turns, and the `keepRecentTurns` newest image-bearing turns
   * completely intact. Fires in one clean batch only when eligible redundant
   * images exceed `threshold`, preserving KV prefix cache stability between
   * batch prunes while keeping real-time / long-horizon context compact.
   */
  pruneRedundantMotionAndWaitImages(
    threshold = this.#params.fastRedundantImageStripThreshold,
    keepRecentTurns = this.#params.fastRedundantImageKeepTurns,
  ): number {
    if (threshold <= 0) return 0;
    const protectedTurns = new Set<number>();
    let keptRecent = 0;
    for (let i = this.#turns.length - 1; i >= 0; i -= 1) {
      const turn = this.#turns[i];
      if (!turn || turn.images.length === 0) continue;
      if (turn.pinned) {
        protectedTurns.add(i);
        continue;
      }
      if (keptRecent < keepRecentTurns) {
        protectedTurns.add(i);
        keptRecent += 1;
      }
    }

    let eligibleRedundant = 0;
    const plan: Array<{
      readonly index: number;
      readonly dropAll: boolean;
    }> = [];
    for (let i = 0; i < this.#turns.length; i += 1) {
      if (protectedTurns.has(i)) continue;
      const turn = this.#turns[i];
      if (!turn || turn.role !== "user" || turn.images.length === 0) continue;
      const prev = this.#turns[i - 1];
      const next = this.#turns[i + 1];
      const isTaskOpening =
        turn.tag === "first_task" || turn.tag === "new_task";
      const isIntermediatePollingWait =
        !isTaskOpening &&
        isCleanWaitAssistantTurn(prev) &&
        isCleanWaitAssistantTurn(next);
      if (isIntermediatePollingWait) {
        eligibleRedundant += turn.images.length;
        plan.push({ index: i, dropAll: true });
      } else if (
        next?.role === "assistant" &&
        turn.tag !== "slow_tool_recall" &&
        turn.images.length > 1
      ) {
        eligibleRedundant += turn.images.length - 1;
        plan.push({ index: i, dropAll: false });
      }
    }

    if (eligibleRedundant <= threshold) return 0;

    let stripped = 0;
    for (const item of plan) {
      const turn = this.#turns[item.index];
      if (!turn || turn.images.length === 0) continue;
      if (item.dropAll) {
        const seqs = turn.images.map((img) => String(img.seq)).join(",");
        turn.text = `${turn.text}\n[wait screenshot seq=${seqs} archived]`;
        stripped += turn.images.length;
        turn.images = [];
        turn.wire = undefined;
      } else if (turn.images.length > 1) {
        const dropped = turn.images.slice(0, -1);
        const keptLast = turn.images[turn.images.length - 1]!;
        const seqs = dropped.map((img) => String(img.seq)).join(",");
        turn.text = `${turn.text}\n[intermediate motion seq=${seqs} archived]`;
        stripped += dropped.length;
        turn.images = [keptLast];
        turn.wire = undefined;
      }
    }

    if (stripped > 0) {
      this.#prefixEpoch += 1;
      this.#clearCalibration();
      this.#needsPrefill = true;
    }
    return stripped;
  }

  /**
   * Local/multimodal endpoints: when more than `threshold` images are attached,
   * archive images from older unpinned turns while keeping `keepTurns` most
   * recent unpinned image-bearing turns intact (preserving pinned prefix + KV cache
   * between batch prunes).
   */
  pruneOldImages(
    threshold = this.#params.localImageStripThreshold,
    keepTurns = this.#params.localImageKeepTurns,
  ): number {
    return this.#pruneImages(threshold, keepTurns, true, true);
  }

  /**
   * Remote endpoints: when more than `threshold` images are attached, keep
   * images only in the `keepTurns` most recent unpinned image-bearing turns
   * (preserving pinned Turn 0 by default and avoiding redundant WAN prefills).
   */
  stripImagesForRemote(
    threshold = this.#params.remoteImageStripThreshold,
    keepTurns = this.#params.remoteImageKeepTurns,
    preservePinned = true,
  ): number {
    return this.#pruneImages(threshold, keepTurns, preservePinned, false);
  }

  /**
   * Emergency compaction invoked on HTTP 400 context-overflow errors.
   * Aggressively strips older screenshots (keeping at most 1 latest image
   * when no pending ephemeral turn already carries images) and collapses all
   * older turn pairs before the immediate tail into the summary pair.
   */
  compactForContextOverflow(): boolean {
    let changed = false;

    if (this.#pending && this.#pending.images.length > 1) {
      const latestImg = this.#pending.images[this.#pending.images.length - 1]!;
      this.#pending = {
        ...this.#pending,
        images: [latestImg],
      };
      changed = true;
    }

    let keepLatestImageBudget =
      this.#pending && this.#pending.images.length > 0 ? 0 : 1;
    for (let i = this.#turns.length - 1; i >= 0; i -= 1) {
      const turn = this.#turns[i];
      if (!turn || turn.images.length === 0) continue;
      if (keepLatestImageBudget > 0) {
        if (turn.images.length > 1) {
          const lastImg = turn.images[turn.images.length - 1]!;
          const archivedSeqs = turn.images
            .slice(0, -1)
            .map((img) => String(img.seq))
            .join(",");
          turn.text = `${turn.text}\n[screenshot seq=${archivedSeqs} archived]`;
          turn.images = [lastImg];
          turn.wire = undefined;
          changed = true;
        }
        keepLatestImageBudget = 0;
        continue;
      }
      const seqs = turn.images.map((img) => String(img.seq)).join(",");
      turn.text = `${turn.text}\n[screenshot seq=${seqs} archived]`;
      turn.images = [];
      turn.wire = undefined;
      changed = true;
    }

    for (const turn of this.#turns) {
      if (turn.pinned) {
        turn.pinned = false;
      }
    }

    const pinnedEnd = this.#pinnedEnd();
    let start = pinnedEnd;
    const existingSummary =
      this.#turns[pinnedEnd]?.tag === LEDGER_SUMMARY_TAG
        ? this.#turns[pinnedEnd]
        : undefined;
    const existingSummaryAck =
      existingSummary &&
      this.#turns[pinnedEnd + 1]?.tag === LEDGER_SUMMARY_ACK_TAG
        ? this.#turns[pinnedEnd + 1]
        : undefined;
    if (existingSummary) start += existingSummaryAck ? 2 : 1;

    let end = this.#turns.length;
    if (this.#pending === undefined && this.#turns[end - 1]?.role === "user") {
      end -= 1;
    } else if (
      end - start > 2 &&
      this.#turns[end - 2]?.role === "user" &&
      this.#turns[end - 1]?.role === "assistant"
    ) {
      end -= 2;
    }

    const evicted: Turn[] = [];
    let cursor = start;
    while (cursor + 1 < end) {
      const user = this.#turns[cursor];
      const assistant = this.#turns[cursor + 1];
      if (user?.role !== "user" || assistant?.role !== "assistant") break;
      evicted.push(user, assistant);
      cursor += 2;
    }

    if (evicted.length > 0) {
      const summaryText = this.#buildSummary(existingSummary?.text, evicted);
      const summaryTs = evicted[0] ? evicted[0].ts : this.#clock();
      const summaryUser: Turn = {
        role: "user",
        text: summaryText,
        images: [],
        ts: summaryTs,
        pinned: false,
        tag: LEDGER_SUMMARY_TAG,
      };
      const summaryAck: Turn = {
        role: "assistant",
        text: SUMMARY_ACK_TEXT,
        images: [],
        ts: summaryTs,
        pinned: false,
        tag: LEDGER_SUMMARY_ACK_TAG,
      };
      this.#turns = [
        ...this.#turns.slice(0, pinnedEnd),
        summaryUser,
        summaryAck,
        ...this.#turns.slice(cursor),
      ];
      this.#evictions += 1;
      changed = true;
    } else if (!changed && existingSummary && this.#turns.length > start) {
      // Nothing left to fold except an existing summary pair — drop it to
      // shrink context below the server's hard token ceiling.
      this.#turns = this.#turns.slice(start);
      this.#evictions += 1;
      changed = true;
    }

    if (changed) {
      this.#prefixEpoch += 1;
      this.#clearCalibration();
      this.#needsPrefill = true;
    }
    return changed;
  }

  #pruneImages(
    threshold: number,
    keepTurns: number,
    preservePinned: boolean,
    markNeedsPrefill = true,
  ): number {
    if (threshold <= 0 || this.#attachedImages() <= threshold) return 0;
    // Cap both kept turns AND kept unpinned image count (<= half of threshold)
    // so multi-frame motion turns (up to 5 frames/turn) always drop well below
    // `threshold` in one batch prune and never thrash prefix cache every step.
    const maxKeptUnpinnedImages = Math.max(
      1,
      Math.min(threshold - 1, Math.max(keepTurns, Math.floor(threshold / 2))),
    );
    let kept = 0;
    let keptImages = 0;
    let stripped = 0;
    for (let i = this.#turns.length - 1; i >= 0; i -= 1) {
      const turn = this.#turns[i];
      if (!turn || turn.images.length === 0) continue;
      if (preservePinned && turn.pinned) continue;
      if (
        kept < keepTurns &&
        (kept === 0 || keptImages + turn.images.length <= maxKeptUnpinnedImages)
      ) {
        kept += 1;
        keptImages += turn.images.length;
        continue;
      }
      const seqs = turn.images.map((img) => String(img.seq)).join(",");
      turn.text = `${turn.text}\n[screenshot seq=${seqs} archived]`;
      stripped += turn.images.length;
      turn.images = [];
      turn.wire = undefined;
    }
    if (stripped > 0) {
      this.#prefixEpoch += 1;
      this.#clearCalibration();
      if (markNeedsPrefill) {
        this.#needsPrefill = true;
      }
    }
    return stripped;
  }

  /**
   * Returns `true` when at least one older unpinned (or eligible) image exceeds
   * the `640×352` AOT compaction envelope.
   */
  hasCompactableFrames(options?: {
    readonly keepRecentTurns?: number;
    readonly maxWidth?: number;
    readonly maxHeight?: number;
    readonly includePinned?: boolean;
  }): boolean {
    const keepRecentTurns = Math.max(0, options?.keepRecentTurns ?? 1);
    const maxWidth = Math.max(1, options?.maxWidth ?? AOT_COMPACT_MAX_WIDTH);
    const maxHeight = Math.max(1, options?.maxHeight ?? AOT_COMPACT_MAX_HEIGHT);
    const includePinned = options?.includePinned === true;

    let skippedRecent = 0;
    for (let i = this.#turns.length - 1; i >= 0; i -= 1) {
      const turn = this.#turns[i];
      if (!turn || turn.images.length === 0) continue;
      if (!includePinned && turn.pinned) continue;
      if (skippedRecent < keepRecentTurns) {
        skippedRecent += 1;
        continue;
      }
      for (const img of turn.images) {
        if (
          (img.width > maxWidth ||
            img.height > maxHeight ||
            img.width <= 0 ||
            img.height <= 0) &&
          /^data:image\/[a-zA-Z0-9.+-]+;base64,/i.test(img.dataUrl)
        ) {
          return true;
        }
      }
    }
    return false;
  }

  /**
   * Phase 2 AOT Idle-Slice Frame Compaction:
   * When context usage reaches `>= 75%` of `inputBudget` (or `force: true`),
   * asynchronously downscales older attached screenshots down to `<= 640×352`
   * via `frames-worker` (`downscaleJpegWithDimensionsAsync`) in ~20 ms idle
   * slices without blocking active foreground turns, and marks `needsPrefill`
   * so spare branch/prefix prefill can run seamlessly.
   */
  async compactOlderFramesAot(
    options: AotFrameCompactionOptions = {},
  ): Promise<AotFrameCompactionResult> {
    const tokensBefore = this.estimateTokens();
    const watermarkTokens = this.projectedTokens();
    const minWatermarkRatio =
      options.minWatermarkRatio ?? AOT_DEFAULT_WATERMARK_RATIO;
    if (
      !options.force &&
      watermarkTokens < minWatermarkRatio * this.inputBudget
    ) {
      return {
        compactedImages: 0,
        compactedTurns: 0,
        tokensBefore,
        tokensAfter: tokensBefore,
        aborted: options.signal?.aborted === true,
        needsPrefill: this.#needsPrefill,
      };
    }

    const keepRecentTurns = Math.max(0, options.keepRecentTurns ?? 1);
    const maxWidth = Math.max(1, options.maxWidth ?? AOT_COMPACT_MAX_WIDTH);
    const maxHeight = Math.max(1, options.maxHeight ?? AOT_COMPACT_MAX_HEIGHT);
    const quality = Math.min(
      100,
      Math.max(
        1,
        Math.round(options.quality ?? this.#params.motionFrameJpegQuality),
      ),
    );
    const includePinned = options.includePinned === true;
    const sliceBudgetMs = options.sliceBudgetMs ?? AOT_DEFAULT_SLICE_BUDGET_MS;
    const maxFramesPerRun =
      options.maxFramesPerRun !== undefined && options.maxFramesPerRun > 0
        ? Math.floor(options.maxFramesPerRun)
        : Infinity;
    const downscaleFn = options.downscale ?? downscaleJpegWithDimensionsAsync;

    // Identify older eligible turns (oldest-first) while leaving recent turns
    // and pinned Turn-0 intact.
    const candidateTurns: Turn[] = [];
    let skippedRecent = 0;
    for (let i = this.#turns.length - 1; i >= 0; i -= 1) {
      const turn = this.#turns[i];
      if (!turn || turn.images.length === 0) continue;
      if (!includePinned && turn.pinned) continue;
      if (skippedRecent < keepRecentTurns) {
        skippedRecent += 1;
        continue;
      }
      candidateTurns.push(turn);
    }
    candidateTurns.reverse();

    let compactedImages = 0;
    const compactedTurnSet = new Set<Turn>();
    let processedCount = 0;
    let sliceStart = performance.now();
    let aborted = options.signal?.aborted === true;

    for (const turn of candidateTurns) {
      if (aborted || processedCount >= maxFramesPerRun) break;
      if (!this.#turns.includes(turn)) continue;

      for (let imgIdx = 0; imgIdx < turn.images.length; imgIdx += 1) {
        if (options.signal?.aborted) {
          aborted = true;
          break;
        }
        if (processedCount >= maxFramesPerRun) break;

        const img = turn.images[imgIdx];
        if (!img) continue;
        if (
          img.width > 0 &&
          img.height > 0 &&
          img.width <= maxWidth &&
          img.height <= maxHeight
        ) {
          continue;
        }

        const match = /^data:(image\/[a-zA-Z0-9.+-]+);base64,(.+)$/s.exec(
          img.dataUrl,
        );
        if (!match?.[2]) continue;

        const rawBytes = new Uint8Array(Buffer.from(match[2], "base64"));
        const sofDims =
          img.width > 0 && img.height > 0
            ? { width: img.width, height: img.height }
            : readJpegDimensions(rawBytes);
        const srcW = sofDims?.width ?? img.width;
        const srcH = sofDims?.height ?? img.height;

        if (srcW > 0 && srcH > 0 && srcW <= maxWidth && srcH <= maxHeight) {
          continue;
        }

        let targetMaxEdge = maxWidth;
        if (srcW > 0 && srcH > 0) {
          const scale = Math.min(maxWidth / srcW, maxHeight / srcH, 1);
          targetMaxEdge = Math.max(1, Math.floor(Math.max(srcW, srcH) * scale));
        }

        const resized = await downscaleFn(rawBytes, targetMaxEdge, quality, {
          width: srcW,
          height: srcH,
        });
        processedCount += 1;

        if (options.signal?.aborted) {
          aborted = true;
          break;
        }
        if (!this.#turns.includes(turn) || turn.images[imgIdx] !== img) {
          continue;
        }

        const resizedDims =
          resized.width > 0 && resized.height > 0
            ? { width: resized.width, height: resized.height }
            : { width: srcW, height: srcH };
        const changed =
          (resizedDims.width > 0 &&
            resizedDims.height > 0 &&
            (resizedDims.width !== img.width ||
              resizedDims.height !== img.height)) ||
          resized.jpeg.byteLength < rawBytes.byteLength;

        if (changed) {
          const nextDataUrl = `data:image/jpeg;base64,${Buffer.from(
            resized.jpeg.buffer,
            resized.jpeg.byteOffset,
            resized.jpeg.byteLength,
          ).toString("base64")}`;
          const { visionShm: _dropStaleShm, ...imgWithoutShm } = img;
          void _dropStaleShm;
          turn.images[imgIdx] = {
            ...imgWithoutShm,
            width: resizedDims.width,
            height: resizedDims.height,
            dataUrl: nextDataUrl,
          };
          turn.wire = undefined;
          compactedImages += 1;
          compactedTurnSet.add(turn);
        }

        if (
          sliceBudgetMs <= 0 ||
          performance.now() - sliceStart >= sliceBudgetMs
        ) {
          await new Promise<void>((resolve) => {
            setImmediate(resolve);
          });
          sliceStart = performance.now();
          if (options.signal?.aborted) {
            aborted = true;
            break;
          }
        }
      }
    }

    if (compactedImages > 0) {
      this.#prefixEpoch += 1;
      this.#clearCalibration();
      this.#needsPrefill = true;
    }

    return {
      compactedImages,
      compactedTurns: compactedTurnSet.size,
      tokensBefore,
      tokensAfter: this.estimateTokens(),
      aborted,
      needsPrefill: this.#needsPrefill,
    };
  }

  markPrefilled(): void {
    this.#needsPrefill = false;
  }

  recordUsage(usage: Usage | undefined): void {
    if (!usage) return;
    this.#lastUsage = usage;
    const prompt = Math.max(0, Math.floor(usage.promptTokens || 0));
    const cached = Math.min(
      prompt,
      Math.max(0, Math.floor(usage.cachedTokens ?? 0)),
    );
    this.#promptTotal += prompt;
    this.#cachedTotal += cached;
  }

  get cacheHitRatio(): number {
    return this.#promptTotal > 0 ? this.#cachedTotal / this.#promptTotal : 0;
  }

  /** Estimated tokens consumed by currently attached images across all turns. */
  attachedImageTokens(): number {
    let total = 0;
    for (const turn of this.#turns) {
      for (const img of turn.images) {
        total += this.#estimateImageTokens(img);
      }
    }
    return total;
  }

  stats(): LiveLedgerStats {
    return {
      messages: this.#turns.length + 1,
      tokensEstimate: this.estimateTokens(),
      inputBudget: this.inputBudget,
      attachedImages: this.#attachedImages(),
      evictions: this.#evictions,
      prefixEpoch: this.#prefixEpoch,
      needsPrefill: this.#needsPrefill,
      promptTokensTotal: this.#promptTotal,
      cachedTokensTotal: this.#cachedTotal,
      cacheHitRatio: this.cacheHitRatio,
    };
  }

  /** Drops every turn (memory clear); the system prompt stays. */
  reset(): void {
    this.#turns = [];
    this.#nextTimelineExpiry = Infinity;
    this.#pending = undefined;
    this.#prefixEpoch += 1;
    this.#clearCalibration();
    this.#needsPrefill = false;
  }

  // -------------------------------------------------------------------------

  #push(
    role: "user" | "assistant",
    text: string,
    images: LedgerImage[],
    ts: number,
    pinned: boolean,
    tag: string | undefined,
    timelineExpiry?: LedgerAppendOptions["timelineExpiry"],
  ): void {
    if (timelineExpiry)
      this.#nextTimelineExpiry = Math.min(
        this.#nextTimelineExpiry,
        timelineExpiry.at,
      );
    this.#turns.push({
      role,
      text,
      images,
      ts,
      pinned,
      ...(tag !== undefined ? { tag } : {}),
      ...(timelineExpiry ? { timelineExpiry } : {}),
    });
  }

  #allPinned(): boolean {
    return this.#turns.every((t) => t.pinned);
  }

  #wireOf(turn: Turn): ChatMessage {
    if (!turn.wire) turn.wire = this.#turnWire(turn, turn.text, turn.images);
    return turn.wire;
  }

  #currentSystemWire(): ChatMessage {
    if (this.#systemPromptExpiry && !timelineExpiry.has(this.#systemWire)) {
      timelineExpiry.set(this.#systemWire, {
        at: this.#systemPromptExpiry.at,
        clock: this.#clock,
        replace: () => {
          this.#refreshExpiredTimeline();
          return this.#currentSystemWire();
        },
      });
    }
    return this.#systemWire;
  }

  #turnWire(
    turn: Turn,
    text: string,
    images: readonly LedgerImage[],
  ): ChatMessage {
    const wire = toWire(turn.role, text, images);
    if (turn.timelineExpiry) {
      const { at, textWithoutRecall } = turn.timelineExpiry;
      timelineExpiry.set(wire, {
        at,
        clock: this.#clock,
        replace: () =>
          toWire(
            turn.role,
            textWithoutRecall ?? EXPIRED_RECALL,
            textWithoutRecall === undefined ? [] : images,
          ),
      });
    }
    return wire;
  }

  #estimateImageTokens(image: LedgerImage): number {
    return estimateLiveImageTokens(image, this.#params.imageTokenEstimate);
  }

  #turnTokens(turn: Turn): number {
    let imgTokens = 0;
    for (const img of turn.images) {
      imgTokens += this.#estimateImageTokens(img);
    }
    return estimateLiveTextTokens(turn.text) + imgTokens;
  }

  #attachedImages(): number {
    let count = 0;
    for (const turn of this.#turns) count += turn.images.length;
    return count;
  }

  #pinnedEnd(): number {
    let idx = 0;
    while (idx < this.#turns.length && this.#turns[idx]?.pinned) idx += 1;
    return idx;
  }

  #compact(beforeCall: boolean, extraTokens: number): boolean {
    const target = Math.floor(this.#params.evictTargetRatio * this.inputBudget);
    const pinnedEnd = this.#pinnedEnd();
    let start = pinnedEnd;
    const existingSummary =
      this.#turns[pinnedEnd]?.tag === LEDGER_SUMMARY_TAG
        ? this.#turns[pinnedEnd]
        : undefined;
    const existingSummaryAck =
      existingSummary &&
      this.#turns[pinnedEnd + 1]?.tag === LEDGER_SUMMARY_ACK_TAG
        ? this.#turns[pinnedEnd + 1]
        : undefined;
    if (existingSummary) start += existingSummaryAck ? 2 : 1;

    // Protect the tail: the pending user turn (before a call) and the most
    // recent complete pair so the model keeps its immediate context.
    let end = this.#turns.length;
    if (beforeCall && this.#turns[end - 1]?.role === "user") end -= 1;
    if (
      end - start > 2 &&
      this.#turns[end - 2]?.role === "user" &&
      this.#turns[end - 1]?.role === "assistant"
    ) {
      end -= 2;
    }

    const scale = this.promptCalibrationScale;
    let baseEstimate = this.projectedTokens(extraTokens);
    if (existingSummary) {
      baseEstimate -= Math.floor(this.#turnTokens(existingSummary) * scale);
    }
    if (existingSummaryAck) {
      baseEstimate -= Math.floor(this.#turnTokens(existingSummaryAck) * scale);
    }

    const ackTokens = estimateLiveTextTokens(SUMMARY_ACK_TEXT);
    const summaryScale = Math.max(1, scale);
    const evicted: Turn[] = [];
    let cursor = start;
    let summaryText = "";

    while (cursor + 1 < end) {
      const summaryOverhead =
        evicted.length > 0
          ? Math.ceil(
              (estimateLiveTextTokens(summaryText) + ackTokens) * summaryScale,
            )
          : 0;
      if (evicted.length > 0 && baseEstimate + summaryOverhead <= target) {
        break;
      }
      const user = this.#turns[cursor];
      const assistant = this.#turns[cursor + 1];
      if (user?.role !== "user" || assistant?.role !== "assistant") break;
      evicted.push(user, assistant);
      baseEstimate -= Math.floor(
        (this.#turnTokens(user) + this.#turnTokens(assistant)) * scale,
      );
      cursor += 2;
      summaryText = this.#buildSummary(existingSummary?.text, evicted);
    }
    if (evicted.length === 0) return false;

    const first = evicted[0];
    const summaryTs = first ? first.ts : this.#clock();
    const summaryUser: Turn = {
      role: "user",
      text: summaryText,
      images: [],
      ts: summaryTs,
      pinned: false,
      tag: LEDGER_SUMMARY_TAG,
    };
    const summaryAck: Turn = {
      role: "assistant",
      text: SUMMARY_ACK_TEXT,
      images: [],
      ts: summaryTs,
      pinned: false,
      tag: LEDGER_SUMMARY_ACK_TAG,
    };
    this.#turns = [
      ...this.#turns.slice(0, pinnedEnd),
      summaryUser,
      summaryAck,
      ...this.#turns.slice(cursor),
    ];
    this.#evictions += 1;
    this.#prefixEpoch += 1;
    this.#clearCalibration();
    this.#needsPrefill = true;
    return true;
  }

  #buildSummary(
    previous: string | undefined,
    evicted: readonly Turn[],
  ): string {
    const lines: string[] = [];
    if (previous) {
      for (const line of previous.split("\n").slice(1)) {
        if (line.trim()) lines.push(line);
      }
    }
    for (const turn of evicted) {
      if (turn.tag === "synthetic") continue;
      // Compaction must not turn expiring Vault data into permanent history.
      if (
        turn.timelineExpiry &&
        turn.timelineExpiry.textWithoutRecall === undefined
      )
        continue;
      const clock = formatLocalClock(turn.ts);
      if (turn.role === "user") {
        const imgTag =
          turn.images.length > 1
            ? ` [img seq=${String(turn.images[0]!.seq)}..${String(turn.images[turn.images.length - 1]!.seq)}]`
            : turn.images.length === 1
              ? ` [img seq=${String(turn.images[0]!.seq)}]`
              : "";
        const kept = (turn.timelineExpiry?.textWithoutRecall ?? turn.text)
          .split("\n")
          .map((l) => l.trim())
          .filter(
            (l) =>
              l.length > 0 &&
              !l.startsWith("[MODE:") &&
              !l.startsWith("[GEAR:") &&
              !l.startsWith("Timestamp:") &&
              !l.startsWith("Active surface mode:") &&
              !l.startsWith("Screen:") &&
              !l.startsWith("Other connected displays") &&
              !l.startsWith("Initial frame seq:") &&
              !l.startsWith("Step:") &&
              !l.startsWith("Post-action frame") &&
              !l.startsWith("History available:") &&
              !l.startsWith("Timeline window available:") &&
              !l.startsWith("Tools:") &&
              !l.startsWith("Arbiter probes:") &&
              !l.startsWith("Emit exactly") &&
              !l.startsWith("Emit EXACTLY ONE") &&
              !l.startsWith("Emit at most ONE") &&
              !l.startsWith("Check the red crosshair") &&
              !l.startsWith("Reply with") &&
              !l.startsWith("Inspect the latest") &&
              !l.startsWith("Critically verify") &&
              !l.startsWith("Audit the newest screenshot"),
          );
        const snippet = kept.join(" | ").slice(0, 220);
        if (snippet || imgTag) {
          lines.push(`${clock} user${imgTag}: ${snippet}`);
        }
        continue;
      }
      const actions = turn.text
        .split("\n")
        .map((l) => l.trim())
        .filter((l) => l.length > 0)
        .slice(0, MAX_SUMMARY_LINES_PER_TURN);
      for (const action of actions) {
        lines.push(`${clock} ${action.slice(0, 200)}`);
      }
    }
    let body = lines.join("\n");
    if (body.length > MAX_SUMMARY_CHARS) {
      body = body.slice(body.length - MAX_SUMMARY_CHARS);
      const nl = body.indexOf("\n");
      if (nl >= 0) body = body.slice(nl + 1);
    }
    return `${SUMMARY_HEADER}\n${body}`;
  }
}
