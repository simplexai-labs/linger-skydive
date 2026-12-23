import { createHash } from "node:crypto";
import {
  PrefixLedger,
  estimateTextTokens,
  type ChatWireMessage,
  type LedgerFrameRef,
  type PrefixLedgerOptions,
  type PrefixLedgerStats,
} from "../context/prefix-ledger.js";
import type { SkydiveModelProvider } from "../models/adapters.js";
import {
  TokenBudgetGuard,
  resolveProviderProfile,
  type ProviderCapabilityProfile,
  type ProviderProfileKey,
  type TokenBudgetGuardOptions,
  type TokenBudgetStatus,
} from "../models/provider-matrix.js";
import {
  ThinkMotionRecorder,
  captureMonotonicFreshFrame,
  sampleMotionTrajectory,
  type CapturedFrame,
  type MonotonicFreshFrameResult,
  type SampledMotionTrajectory,
  type ThinkMotionRecorderOptions,
} from "../perception/temporal-frame-pipeline.js";
import {
  EpisodicTimelineVault,
  isProtectedDesktopTarget,
  type DesktopPrivacyContext,
  type EpisodicTimelineVaultOptions,
  type RecordedFrameResult,
  type TimelineVaultStats,
} from "../storage/episodic-timeline.js";
import {
  OnsetFrameAnchorTracker,
  attachOnsetAnchorToUtterance,
  type LockedOnsetAnchor,
  type OnsetFrameAnchorOptions,
} from "../voice/onset-frame-anchor.js";
import {
  ProactiveWatchController,
  type ProactiveWatchEvaluationResult,
  type WatchPatch as ProactiveWatchPatch,
  type WatchProbeCommand,
  type WatchProbeFrame,
  type WatchProbeResult,
} from "../voice/proactive-watch.js";
import {
  SpeculativePartialController,
  type SpeculativeAction,
  type SpeculativePartialOutcome,
} from "../voice/speculative-preact.js";
import {
  parseWatchCleanupEnvelope,
  type ArbiterEnvelope,
  type ReadOnlyProbe,
  type WatchPatch as ArbiterWatchPatch,
} from "./arbiter-types.js";
import {
  DualGearCoordinator,
  ReflexLineParser,
  type ActionExecutionResult,
  type DualGearActionExecutor,
  type DualGearEventSink,
  type DualGearImageBlock,
  type DualGearLedger,
  type DualGearLedgerMessage,
  type DualGearModelDriver,
  type DualGearTaskResult,
  type HeldInputState,
  type ReflexCommand,
  type ScreenObservation,
} from "./dual-gear-coordinator.js";
import {
  buildSharedDualGearSystemPrompt,
  type DualGearCoordSpace,
  type TargetDesktopOS,
} from "./prompt-composer.js";
import {
  ReadOnlyProbeExecutor,
  type ProbeExecutionResult,
  type ProbeImageAttachment,
  type ReadOnlyProbeExecutorOptions,
} from "./readonly-probes.js";
import {
  createFullDuplexTuning,
  type FullDuplexRuntimeTuning,
  type ReflectMode,
} from "./full-duplex-tuning.js";

const DEFAULT_KEEP_RECENT_IMAGES_AFTER_PRUNE = 2;
const DEFAULT_MAX_MOTION_TRAJECTORY_FRAMES = 4;
const ESTIMATED_IMAGE_TOKENS_PER_FRAME = 900;

class TokenBudgetExceededError extends Error {
  readonly reason: "task_budget_exceeded" | "daily_budget_exceeded";
  readonly status: TokenBudgetStatus;

  constructor(status: TokenBudgetStatus) {
    const reason = status.reason ?? "task_budget_exceeded";
    super(`Token budget exceeded: ${reason}`);
    this.name = "TokenBudgetExceededError";
    this.reason = reason;
    this.status = status;
  }
}

function bytesToBase64(bytes: Uint8Array): string {
  return Buffer.from(bytes.buffer, bytes.byteOffset, bytes.byteLength).toString(
    "base64",
  );
}

function frameToDataUrl(frame: CapturedFrame): string {
  return `data:${frame.mimeType};base64,${bytesToBase64(frame.bytes)}`;
}

function frameToImageBlock(
  frame: CapturedFrame,
  label?: string,
): DualGearImageBlock {
  return {
    mimeType: frame.mimeType,
    base64Data: bytesToBase64(frame.bytes),
    ...(label !== undefined ? { label } : {}),
  };
}

function frameToLedgerRef(frame: CapturedFrame): LedgerFrameRef {
  return {
    seq: frame.seq,
    dataUrl: frameToDataUrl(frame),
    width: frame.width,
    height: frame.height,
    timestampMs: frame.timestampMs,
    mimeType: frame.mimeType,
  };
}

function parseDataUrl(
  url: string,
): { readonly mimeType: string; readonly base64Data: string } | undefined {
  const match = /^data:([^;,]+);base64,([\s\S]*)$/i.exec(url);
  if (!match?.[1] || match[2] === undefined) return undefined;
  return {
    mimeType: match[1],
    base64Data: match[2],
  };
}

function wireMessagesToDualGearMessages(
  wireMessages: readonly ChatWireMessage[],
): DualGearLedgerMessage[] {
  return wireMessages.map((msg) => {
    if (typeof msg.content === "string") {
      return { role: msg.role, text: msg.content };
    }
    const textParts: string[] = [];
    const images: DualGearImageBlock[] = [];
    for (const part of msg.content) {
      if (part.type === "text") {
        textParts.push(part.text);
      } else {
        const parsed = parseDataUrl(part.image_url.url);
        if (parsed) {
          images.push(parsed);
        } else {
          images.push({
            mimeType: "image/jpeg",
            base64Data: part.image_url.url,
          });
        }
      }
    }
    const text = textParts.join("\n");
    return images.length > 0
      ? { role: msg.role, text, images }
      : { role: msg.role, text };
  });
}

function estimateWireMessagesTokens(
  messages: readonly DualGearLedgerMessage[],
): number {
  let total = 0;
  for (const msg of messages) {
    total += 4 + estimateTextTokens(msg.text);
    if (msg.images) {
      total += msg.images.length * ESTIMATED_IMAGE_TOKENS_PER_FRAME;
    }
  }
  return total;
}

function buildReflexCommandFromSpeculativeAction(
  action: SpeculativeAction,
): ReflexCommand | undefined {
  const parser = new ReflexLineParser();
  const verb = action.verb.trim().toLowerCase();
  const target = action.target ?? action.args?.[0];

  let line: string | undefined;
  if (verb === "clear" || verb === "noop") {
    line = verb;
  } else if (
    (verb === "open_app" || verb === "open_url" || verb === "say") &&
    target
  ) {
    line = `${verb} ${JSON.stringify(target)}`;
  } else if (action.raw && action.raw.trim().length > 0) {
    line = action.raw.trim();
  } else if (action.args && action.args.length > 0) {
    line = `${verb} ${action.args.join(" ")}`;
  }

  if (!line) return undefined;
  const parsed = parser.parseLine(line);
  return parsed.ok ? parsed.command : undefined;
}

/**
 * Structural bridge exposing a `PrefixLedger` through the `DualGearLedger`
 * interface so `DualGearCoordinator` writes directly into the append-only
 * KV-prefix-preserving ledger.
 */
class PrefixLedgerDualGearAdapter implements DualGearLedger {
  readonly #ledger: PrefixLedger;
  readonly #nowMs: () => number;
  readonly #getLatestFrame: () => CapturedFrame | null;
  #syntheticFrameSeq = 1_000_000;
  #suppressNextAssistantInterrupt = false;

  constructor(
    ledger: PrefixLedger,
    nowMs: () => number,
    getLatestFrame: () => CapturedFrame | null,
  ) {
    this.#ledger = ledger;
    this.#nowMs = nowMs;
    this.#getLatestFrame = getLatestFrame;
  }

  suppressNextInterruptedAssistant(): void {
    this.#suppressNextAssistantInterrupt = true;
  }

  clearSuppressNextInterruptedAssistant(): void {
    this.#suppressNextAssistantInterrupt = false;
  }

  getMessages(): readonly DualGearLedgerMessage[] {
    return wireMessagesToDualGearMessages(this.#ledger.buildMessages());
  }

  appendUser(text: string, images?: readonly DualGearImageBlock[]): void {
    this.#suppressNextAssistantInterrupt = false;
    const now = this.#nowMs();
    const latest = this.#getLatestFrame();
    const frames: LedgerFrameRef[] = (images ?? []).map((img) => {
      const seqMatch = /seq[=#]?(\d+)/i.exec(img.label ?? "");
      const seq = seqMatch?.[1]
        ? Number(seqMatch[1])
        : (this.#syntheticFrameSeq += 1);
      return {
        seq,
        dataUrl: `data:${img.mimeType};base64,${img.base64Data}`,
        width: latest?.width ?? 1280,
        height: latest?.height ?? 720,
        timestampMs: now,
        mimeType: img.mimeType,
      };
    });

    this.#ledger.appendUser(text, {
      frames,
      timestampMs: now,
    });
  }

  appendAssistant(text: string): void {
    if (
      this.#suppressNextAssistantInterrupt &&
      text.includes("# interrupted")
    ) {
      this.#suppressNextAssistantInterrupt = false;
      return;
    }
    this.#suppressNextAssistantInterrupt = false;
    this.#ledger.appendAssistant(text, {
      timestampMs: this.#nowMs(),
    });
  }
}

export interface FullDuplexOrchestratorOptions {
  readonly targetOs?: TargetDesktopOS;
  readonly coordSpace?: DualGearCoordSpace;
  readonly provider?: SkydiveModelProvider | ProviderProfileKey | (string & {});
  readonly baseUrl?: string;
  readonly driver: DualGearModelDriver;
  readonly executor: DualGearActionExecutor;
  readonly ledgerOptions?: PrefixLedgerOptions;
  readonly vault?: EpisodicTimelineVault;
  readonly vaultOptions?: EpisodicTimelineVaultOptions;
  readonly closeVaultOnClose?: boolean;
  readonly restoreDigestOnStart?: boolean;
  readonly startupDigestMaxTurns?: number;
  readonly startupDigestMaxChars?: number;
  readonly probeOptions?: ReadOnlyProbeExecutorOptions;
  readonly tokenBudgetGuard?: TokenBudgetGuard;
  readonly tokenBudgetOverrides?: Partial<TokenBudgetGuardOptions>;
  readonly motionRecorderOptions?: ThinkMotionRecorderOptions;
  readonly maxMotionTrajectoryFrames?: number;
  readonly compactIntermediateFrame?: (frame: CapturedFrame) => CapturedFrame;
  readonly pullFreshFrame?: () =>
    | Promise<CapturedFrame | null | undefined>
    | CapturedFrame
    | null
    | undefined;
  readonly useFreshFrameFence?: boolean;
  readonly freshFrameTimeoutMs?: number;
  readonly freshFramePollIntervalMs?: number;
  readonly onsetOptions?: OnsetFrameAnchorOptions;
  readonly minPartialChars?: number;
  readonly runSpeculativeProbe?: (
    partialText: string,
    signal: AbortSignal,
  ) => Promise<readonly SpeculativeAction[]>;
  readonly onSpeculativeAction?: (
    action: SpeculativeAction,
    source: "tier0" | "probe",
  ) => Promise<void> | void;
  readonly onDeferredSpeculativeActions?: (
    deferred: readonly SpeculativeAction[],
    partialText: string,
  ) => void;
  readonly allowProactiveWatch?: boolean;
  readonly watchPostActionCooldownMs?: number;
  readonly watchMinIntervalMs?: number;
  readonly watchMinChangeRatio?: number;
  readonly runWatchProbe?: (
    frame: WatchProbeFrame,
    activeWatches: readonly string[],
    ephemeralMessages: readonly ChatWireMessage[],
    signal: AbortSignal,
  ) => Promise<WatchProbeResult>;
  readonly cleanupWatchState?: (
    spokenSummary: string,
    activeWatches: readonly string[],
  ) => Promise<ProactiveWatchPatch> | ProactiveWatchPatch;
  readonly keepRecentImagesAfterPrune?: number;
  readonly prefillRunner?: (messages: ChatWireMessage[]) => Promise<void>;
  readonly sink?: DualGearEventSink;
  readonly fastBurstMaxSteps?: number;
  readonly maxStepsPerTask?: number;
  readonly maxProbeRounds?: number;
  readonly maxMotionWaits?: number;
  readonly reflectMode?: ReflectMode;
  readonly tuning?: Partial<FullDuplexRuntimeTuning>;
  readonly nowMs?: () => number;
}

export interface SubmitGoalOptions {
  readonly signal?: AbortSignal;
  readonly initialObservation?: ScreenObservation;
  readonly source?: string;
  readonly resetTaskBudget?: boolean;
  readonly keepRecentImages?: number;
}

export interface FullDuplexGoalResult extends DualGearTaskResult {
  readonly anchoredGoal: string;
  readonly onsetAnchor?: LockedOnsetAnchor;
  readonly prunedImages: number;
  readonly rolledOver: boolean;
  readonly prefilled: boolean;
  readonly motionTrajectory?: SampledMotionTrajectory;
  readonly budgetStatus: TokenBudgetStatus;
}

export interface IngestFrameResult {
  readonly recorded?: RecordedFrameResult;
  readonly deduped: boolean;
  readonly motionRecorded: boolean;
}

export interface FullDuplexOrchestratorStats {
  readonly targetOs: TargetDesktopOS;
  readonly coordSpace: DualGearCoordSpace;
  readonly providerProfile: ProviderCapabilityProfile;
  readonly ledger: PrefixLedgerStats;
  readonly vault: TimelineVaultStats;
  readonly budget: TokenBudgetStatus;
  readonly activeWatches: readonly string[];
  readonly proactiveWatchEnabled: boolean;
  readonly onsetAnchor: LockedOnsetAnchor | undefined;
  readonly speculativeSoftPaused: boolean;
  readonly motionRecorderRunning: boolean;
  readonly isGoalActive: boolean;
  readonly restoredStartupDigest: string;
  readonly closed: boolean;
}

/**
 * High-level full-duplex desktop session orchestrator composing:
 * - Append-only KV-prefix `PrefixLedger` with shared Dual-Gear system prompt
 * - Provider capability profile + `TokenBudgetGuard`
 * - AES-256-GCM encrypted `EpisodicTimelineVault` with cold-start restoration
 *   and pre-persist macOS/Windows privacy redaction
 * - `DualGearCoordinator` + `ReadOnlyProbeExecutor` (with `timeline` probe
 *   automatically wired to `EpisodicTimelineVault.recallWindow`)
 * - Monotonic fresh-frame confirmation & think-time `ThinkMotionRecorder`
 * - `SpeculativePartialController`, `ProactiveWatchController` (ephemeral
 *   non-mutating probes), and `OnsetFrameAnchorTracker`.
 */
export class FullDuplexSessionOrchestrator {
  readonly targetOs: TargetDesktopOS;
  readonly coordSpace: DualGearCoordSpace;
  readonly tuning: FullDuplexRuntimeTuning;
  readonly providerProfile: ProviderCapabilityProfile;
  readonly ledger: PrefixLedger;
  readonly vault: EpisodicTimelineVault;
  readonly tokenBudgetGuard: TokenBudgetGuard;
  readonly probeExecutor: ReadOnlyProbeExecutor;
  readonly coordinator: DualGearCoordinator;
  readonly motionRecorder: ThinkMotionRecorder;
  readonly speculative: SpeculativePartialController;
  readonly proactiveWatch: ProactiveWatchController;
  readonly onsetTracker: OnsetFrameAnchorTracker;
  readonly restoredStartupDigest: string;

  readonly #nowMs: () => number;
  readonly #closeVaultOnClose: boolean;
  readonly #keepRecentImagesAfterPrune: number;
  readonly #maxMotionTrajectoryFrames: number;
  readonly #compactIntermediateFrame?: (frame: CapturedFrame) => CapturedFrame;
  readonly #prefillRunner?: (messages: ChatWireMessage[]) => Promise<void>;
  readonly #driver: DualGearModelDriver;
  readonly #executor: DualGearActionExecutor;
  readonly #sink?: DualGearEventSink;
  readonly #ledgerAdapter: PrefixLedgerDualGearAdapter;
  readonly #pullFreshFrame?: FullDuplexOrchestratorOptions["pullFreshFrame"];
  readonly #useFreshFrameFence: boolean;
  readonly #freshFrameTimeoutMs?: number;
  readonly #freshFramePollIntervalMs?: number;

  #latestFrame: CapturedFrame | null = null;
  #lastIngestedFrameHash: string | undefined;
  #lastActionCompletedAtMs = Number.NEGATIVE_INFINITY;
  #needsFreshFrameConfirmation = false;
  #lastMotionTrajectory: SampledMotionTrajectory | undefined;
  #activeGoal = false;
  #activeGoalAbort: AbortController | undefined;
  #stepCounter = 0;
  #closed = false;

  constructor(options: FullDuplexOrchestratorOptions) {
    this.#nowMs = options.nowMs ?? (() => Date.now());
    this.tuning = createFullDuplexTuning(options.tuning);
    this.targetOs =
      options.targetOs ?? (process.platform === "win32" ? "windows" : "macos");
    this.coordSpace = options.coordSpace ?? "pixel";
    this.providerProfile = resolveProviderProfile(
      options.provider ?? "local-vllm",
      options.baseUrl,
    );
    this.#driver = options.driver;
    this.#executor = options.executor;
    this.#sink = options.sink;
    this.#prefillRunner = options.prefillRunner;
    this.#closeVaultOnClose = options.closeVaultOnClose ?? true;
    this.#keepRecentImagesAfterPrune = Math.max(
      0,
      Math.floor(
        options.keepRecentImagesAfterPrune ??
          Math.min(
            DEFAULT_KEEP_RECENT_IMAGES_AFTER_PRUNE,
            this.providerProfile.maxInlineFrames,
          ),
      ),
    );
    this.#maxMotionTrajectoryFrames = Math.max(
      1,
      Math.floor(
        options.maxMotionTrajectoryFrames ??
          DEFAULT_MAX_MOTION_TRAJECTORY_FRAMES,
      ),
    );
    this.#compactIntermediateFrame = options.compactIntermediateFrame;
    this.#pullFreshFrame = options.pullFreshFrame;
    this.#useFreshFrameFence =
      options.useFreshFrameFence ?? Boolean(options.pullFreshFrame);
    this.#freshFrameTimeoutMs =
      options.freshFrameTimeoutMs ?? this.tuning.postActionFreshTimeoutMs;
    this.#freshFramePollIntervalMs = options.freshFramePollIntervalMs;

    const systemPrompt = buildSharedDualGearSystemPrompt({
      targetOs: this.targetOs,
      coordSpace: this.coordSpace,
    });

    this.ledger = new PrefixLedger(systemPrompt, {
      hardWatermarkRatio: this.tuning.evictHighRatio,
      idleWatermarkRatio: this.tuning.rolloverIdleRatio,
      targetRatio: this.tuning.evictTargetRatio,
      imageTokenEstimate: this.tuning.imageTokenEstimate,
      ...options.ledgerOptions,
      nowMs: this.#nowMs,
    });

    this.tokenBudgetGuard =
      options.tokenBudgetGuard ??
      TokenBudgetGuard.fromProfile(this.providerProfile, {
        ...options.tokenBudgetOverrides,
        nowMs: this.#nowMs,
      });

    this.vault =
      options.vault ??
      new EpisodicTimelineVault({
        ...options.vaultOptions,
        now: this.#nowMs,
      });

    if (options.restoreDigestOnStart !== false) {
      const digest = this.vault.buildStartupDigest({
        maxTurns: options.startupDigestMaxTurns,
        maxChars: options.startupDigestMaxChars,
      });
      this.restoredStartupDigest = digest;
      if (digest.length > 0) {
        const ts = this.#nowMs();
        this.ledger.appendUser(
          `[Prior encrypted session timeline digest]\n${digest}`,
          { tag: "startup_digest", pinned: true, timestampMs: ts },
        );
        this.ledger.appendAssistant(
          "Acknowledged prior session timeline digest.",
          { tag: "startup_digest_ack", pinned: true, timestampMs: ts },
        );
      }
    } else {
      this.restoredStartupDigest = "";
    }

    this.onsetTracker = new OnsetFrameAnchorTracker(options.onsetOptions);
    this.motionRecorder = new ThinkMotionRecorder({
      intervalMs: this.tuning.thinkFrameIntervalMs,
      minChangeRatio: this.tuning.activeStreamMinChangeRatio,
      ...options.motionRecorderOptions,
    });

    this.probeExecutor = new ReadOnlyProbeExecutor({
      allowShellProbe: this.tuning.allowSlowShell,
      shellTimeoutMs: this.tuning.slowShellTimeoutMs,
      ...options.probeOptions,
      timelineRecall:
        options.probeOptions?.timelineRecall ??
        (async (probe) => {
          const recalled = this.vault.recallWindow({
            start: probe.start,
            end: probe.end,
            lastSeconds: probe.lastSeconds,
            seqRange: probe.seqRange,
            entryRange: probe.entryRange,
            keyword: probe.query,
            maxImages: probe.maxImages,
            nowMs: this.#nowMs(),
          });
          const images: ProbeImageAttachment[] = recalled.frames.map((f) => ({
            mimeType: f.mimeType,
            base64Data: bytesToBase64(f.bytes),
            label: `seq#${String(f.seq)} ${f.label}`.trim(),
            frameSeq: f.seq,
          }));
          return {
            summary: recalled.formatText(),
            entries: recalled.entries.map((entry) => ({
              id: entry.id,
              timestampMs: entry.timestampMs,
              kind: entry.kind,
              summary: entry.summary,
              ...(entry.seq !== undefined ? { seq: entry.seq } : {}),
              ...(entry.redacted !== undefined
                ? { redacted: entry.redacted }
                : {}),
            })),
            images,
          };
        }),
    });

    this.speculative = new SpeculativePartialController({
      platform: this.targetOs,
      enabled: this.tuning.earlyActionOnPartial,
      minChars: options.minPartialChars ?? this.tuning.earlyActionMinChars,
      maxPerUtterance: this.tuning.earlyActionMaxPerUtterance,
      runSpeculativeProbe: options.runSpeculativeProbe,
      onDeferredActions: options.onDeferredSpeculativeActions,
      dispatchAction: async (action, source) => {
        if (this.#closed) return;
        if (options.onSpeculativeAction) {
          await options.onSpeculativeAction(action, source);
        } else {
          const cmd = buildReflexCommandFromSpeculativeAction(action);
          if (cmd) {
            const ac = new AbortController();
            await this.#executor.execute(cmd, ac.signal);
          }
        }
        this.proactiveWatch.recordAction(this.#nowMs());
      },
    });

    const proactiveWatchEnabled =
      options.allowProactiveWatch ??
      (options.tuning?.proactiveScreenWatch !== undefined
        ? options.tuning.proactiveScreenWatch
        : this.providerProfile.allowProactiveWatchByDefault &&
          this.tuning.proactiveScreenWatch);

    this.proactiveWatch = new ProactiveWatchController({
      enabled: proactiveWatchEnabled,
      postActionCooldownMs:
        options.watchPostActionCooldownMs ??
        this.tuning.watchPostActionCooldownMs,
      minIntervalMs:
        options.watchMinIntervalMs ?? this.tuning.watchMinIntervalMs,
      minChangeRatio:
        options.watchMinChangeRatio ?? this.tuning.watchMinChangeRatio,
      now: this.#nowMs,
      isIdle: () => !this.#activeGoal && !this.#closed,
      runWatchProbe: async (watchFrame, activeWatches, signal) => {
        const watchPrompt = [
          "<gear:reflex>",
          "Proactive watch check (ephemeral — emit `noop` if nothing requires alerting the user).",
          activeWatches.length > 0
            ? `Active watches:\n${activeWatches.map((w) => `- ${w}`).join("\n")}`
            : "Active watches: (general anomaly watch)",
          `Observed visual diff ratio: ${watchFrame.visualDiffRatio.toFixed(4)}`,
        ].join("\n");

        const frameRefs: LedgerFrameRef[] =
          watchFrame.jpeg && watchFrame.jpeg.byteLength > 0
            ? [
                {
                  seq: watchFrame.seq,
                  dataUrl: `data:image/jpeg;base64,${bytesToBase64(watchFrame.jpeg)}`,
                  width: this.#latestFrame?.width ?? 1280,
                  height: this.#latestFrame?.height ?? 720,
                  timestampMs: watchFrame.capturedAtMs,
                  mimeType: "image/jpeg",
                },
              ]
            : [];

        // Build strictly ephemeral view so `noop` NEVER mutates PrefixLedger.
        const ephemeralMessages = this.ledger.buildEphemeralView(
          watchPrompt,
          frameRefs,
        );

        if (options.runWatchProbe) {
          return options.runWatchProbe(
            watchFrame,
            activeWatches,
            ephemeralMessages,
            signal,
          );
        }

        const parser = new ReflexLineParser();
        const commands: WatchProbeCommand[] = [];
        for await (const chunk of this.#driver.streamReflex(
          wireMessagesToDualGearMessages(ephemeralMessages),
          signal,
        )) {
          for (const outcome of parser.push(chunk)) {
            if (outcome.ok) {
              commands.push({
                verb: outcome.command.verb,
                ...(outcome.command.text !== undefined
                  ? { text: outcome.command.text }
                  : {}),
                args: outcome.command.args.map(String),
              });
            }
          }
        }
        for (const outcome of parser.flush()) {
          if (outcome.ok) {
            commands.push({
              verb: outcome.command.verb,
              ...(outcome.command.text !== undefined
                ? { text: outcome.command.text }
                : {}),
              args: outcome.command.args.map(String),
            });
          }
        }
        return { commands };
      },
      commitToMemory: async (entry) => {
        const ts = this.#nowMs();
        const frameRefs: LedgerFrameRef[] =
          entry.frame.jpeg && entry.frame.jpeg.byteLength > 0
            ? [
                {
                  seq: entry.frame.seq,
                  dataUrl: `data:image/jpeg;base64,${bytesToBase64(entry.frame.jpeg)}`,
                  width: this.#latestFrame?.width ?? 1280,
                  height: this.#latestFrame?.height ?? 720,
                  timestampMs: entry.frame.capturedAtMs,
                  mimeType: "image/jpeg",
                },
              ]
            : [];
        const replyText =
          entry.spokenSummary ??
          entry.commands.map((c) => c.verb).join(", ") ??
          "alert";
        this.ledger.appendUser(
          `[Proactive watch alert frame seq=${String(entry.frame.seq)}]`,
          { frames: frameRefs, timestampMs: ts, tag: "proactive_watch_alert" },
        );
        this.ledger.appendAssistant(replyText, {
          timestampMs: ts,
          tag: "proactive_watch_reply",
        });
        this.vault.recordAssistantReply(replyText, ts);

        if (entry.spokenSummary) {
          this.#sink?.onAssistantReply?.(entry.spokenSummary);
        }
      },
      cleanupWatchState:
        options.cleanupWatchState ??
        (async (spokenSummary, activeWatches) => {
          const cleanupPrompt = [
            "<gear:arbiter>",
            "Proactive watch cleanup: return JSON { resolved: string[], active: string[], keepWatching: boolean }.",
            `Alert delivered: ${spokenSummary}`,
            `Active watches before alert:\n${activeWatches.map((w) => `- ${w}`).join("\n")}`,
          ].join("\n");
          const ephemeral = this.ledger.buildEphemeralView(cleanupPrompt);
          const ac = new AbortController();
          const resp = await this.#driver.evaluateArbiter(
            wireMessagesToDualGearMessages(ephemeral),
            ac.signal,
          );
          const envelope = parseWatchCleanupEnvelope(resp.content);
          return {
            resolved: envelope.resolved,
            active: envelope.active,
            keepWatching: envelope.keepWatching,
          };
        }),
    });

    this.#ledgerAdapter = new PrefixLedgerDualGearAdapter(
      this.ledger,
      this.#nowMs,
      () => this.#latestFrame,
    );

    const wrappedDriver: DualGearModelDriver = {
      streamReflex: async function* (
        this: FullDuplexSessionOrchestrator,
        messages: readonly DualGearLedgerMessage[],
        signal: AbortSignal,
      ): AsyncIterable<string> {
        const promptEstimate = estimateWireMessagesTokens(messages);
        const budget = this.tokenBudgetGuard.checkBudget(promptEstimate);
        if (!budget.allowed) {
          throw new TokenBudgetExceededError(budget);
        }
        let outputText = "";
        for await (const chunk of this.#driver.streamReflex(messages, signal)) {
          outputText += chunk;
          yield chunk;
        }
        const completionTokens = estimateTextTokens(outputText);
        this.tokenBudgetGuard.recordTokens(promptEstimate + completionTokens);
        this.ledger.recordUsage({ promptTokens: promptEstimate });
      }.bind(this),

      evaluateArbiter: async (messages, signal) => {
        const promptEstimate = estimateWireMessagesTokens(messages);
        const budget = this.tokenBudgetGuard.checkBudget(promptEstimate);
        if (!budget.allowed) {
          throw new TokenBudgetExceededError(budget);
        }
        this.motionRecorder.start(this.#latestFrame);
        try {
          const response = await this.#driver.evaluateArbiter(messages, signal);
          const completionTokens =
            estimateTextTokens(response.content) +
            (response.reasoning ? estimateTextTokens(response.reasoning) : 0);
          this.tokenBudgetGuard.recordTokens(promptEstimate + completionTokens);
          this.ledger.recordUsage({ promptTokens: promptEstimate });
          return response;
        } finally {
          const recorded = this.motionRecorder.stop();
          if (recorded.length > 0) {
            this.#lastMotionTrajectory = sampleMotionTrajectory(
              recorded,
              this.#maxMotionTrajectoryFrames,
              this.#compactIntermediateFrame,
            );
          }
        }
      },

      ...(this.#driver.rescueArbiterJson
        ? {
            rescueArbiterJson: (
              messages: readonly DualGearLedgerMessage[],
              reasoning: string,
              signal: AbortSignal,
            ) => this.#driver.rescueArbiterJson!(messages, reasoning, signal),
          }
        : {}),
    };

    const wrappedExecutor: DualGearActionExecutor = {
      execute: async (command: ReflexCommand, signal: AbortSignal) => {
        const result = await this.#executor.execute(command, signal);
        const now = this.#nowMs();
        this.#lastActionCompletedAtMs = now;
        this.proactiveWatch.recordAction(now);
        if (command.kind === "gui" || command.kind === "overlay") {
          this.#needsFreshFrameConfirmation = true;
          this.#stepCounter += 1;
          this.vault.recordActions(
            this.#stepCounter,
            [command.rawLine],
            result.ok
              ? `ok (${command.verb})`
              : `error (${command.verb}): ${result.error ?? "failed"}`,
            now,
          );
        }
        return result;
      },

      releaseHeldInputs: (state: HeldInputState) =>
        this.#executor.releaseHeldInputs(state),

      observe: async (signal: AbortSignal): Promise<ScreenObservation> => {
        let freshResult: MonotonicFreshFrameResult | undefined;
        if (this.#needsFreshFrameConfirmation && this.#useFreshFrameFence) {
          this.#needsFreshFrameConfirmation = false;
          freshResult = await captureMonotonicFreshFrame({
            freshAfterMs: this.#lastActionCompletedAtMs,
            pullFresh: this.#pullFreshFrame,
            pollLatest: () => this.#latestFrame,
            timeoutMs: this.#freshFrameTimeoutMs,
            pollIntervalMs: this.#freshFramePollIntervalMs,
            signal,
            now: this.#nowMs,
          });
          if (freshResult.frame) {
            this.#latestFrame = freshResult.frame;
          }
        } else {
          this.#needsFreshFrameConfirmation = false;
        }

        const baseObs = await this.#executor.observe(signal);
        const extraImages: DualGearImageBlock[] = [];

        if (this.#lastMotionTrajectory) {
          for (const extraFrame of this.#lastMotionTrajectory.extras) {
            extraImages.push(
              frameToImageBlock(
                extraFrame,
                `motion seq#${String(extraFrame.seq)}`,
              ),
            );
          }
          this.#lastMotionTrajectory = undefined;
        }

        if (
          freshResult?.frame &&
          (!baseObs.images || baseObs.images.length === 0)
        ) {
          extraImages.push(
            frameToImageBlock(
              freshResult.frame,
              `seq#${String(freshResult.frame.seq)}`,
            ),
          );
        }

        const mergedImages =
          baseObs.images || extraImages.length > 0
            ? [...extraImages, ...(baseObs.images ?? [])]
            : undefined;
        const mergedText = freshResult?.staleWarning
          ? `${baseObs.text}\n${freshResult.staleWarning}`
          : baseObs.text;

        return {
          text: mergedText,
          ...(mergedImages ? { images: mergedImages } : {}),
          ...(baseObs.hasActiveMotion !== undefined
            ? { hasActiveMotion: baseObs.hasActiveMotion }
            : {}),
        };
      },
    };

    const wrappedSink: DualGearEventSink = {
      onAssistantReply: (text: string) => {
        this.vault.recordAssistantReply(text, this.#nowMs());
        this.#sink?.onAssistantReply?.(text);
      },
      onCommandDispatched: (command: ReflexCommand) => {
        this.#sink?.onCommandDispatched?.(command);
      },
      onCommandCompleted: (
        command: ReflexCommand,
        result: ActionExecutionResult,
      ) => {
        this.#sink?.onCommandCompleted?.(command, result);
      },
      onArbiterVerdict: (envelope: ArbiterEnvelope) => {
        this.#stepCounter += 1;
        this.vault.recordArbiterDecision(
          this.#stepCounter,
          envelope.verdict,
          envelope.utterance ??
            envelope.milestones.join("; ") ??
            envelope.verdict,
          this.#nowMs(),
        );
        this.#sink?.onArbiterVerdict?.(envelope);
      },
      onProbeExecuted: (probe: ReadOnlyProbe, result: ProbeExecutionResult) => {
        this.vault.recordProbe(probe.kind, result.summary, this.#nowMs());
        this.#sink?.onProbeExecuted?.(probe, result);
      },
      onIdleAfterTask: () => this.#sink?.onIdleAfterTask?.(),
    };

    this.coordinator = new DualGearCoordinator({
      ledger: this.#ledgerAdapter,
      driver: wrappedDriver,
      executor: wrappedExecutor,
      probeExecutor: this.probeExecutor,
      sink: wrappedSink,
      fastBurstMaxSteps:
        options.fastBurstMaxSteps ?? this.tuning.fastBurstMaxSteps,
      maxStepsPerTask: options.maxStepsPerTask ?? this.tuning.maxStepsPerTask,
      maxProbeRounds: options.maxProbeRounds ?? this.tuning.slowMaxToolRounds,
      maxMotionWaits: options.maxMotionWaits,
      reflectMode: options.reflectMode ?? this.tuning.reflectMode,
    });
  }

  get isClosed(): boolean {
    return this.#closed;
  }

  /**
   * Ingests a captured desktop frame with content-addressed deduplication,
   * encrypted episodic timeline persistence (with macOS/Windows privacy
   * redaction), speech-onset checkpoint tracking, and think-time motion
   * trajectory sampling.
   */
  ingestFrame(
    frame: CapturedFrame,
    privacyContext?: DesktopPrivacyContext,
    label = "screen",
  ): IngestFrameResult {
    this.#assertOpen();
    const isProtected = isProtectedDesktopTarget(privacyContext);
    if (!isProtected && frame.bytes.byteLength > 0) {
      const hash = createHash("sha256")
        .update(frame.bytes)
        .digest("hex")
        .slice(0, 24);
      if (hash === this.#lastIngestedFrameHash) {
        this.#latestFrame = frame;
        this.onsetTracker.recordFrame(frame.seq, frame.timestampMs);
        return { deduped: true, motionRecorded: false };
      }
      this.#lastIngestedFrameHash = hash;
    } else if (isProtected) {
      this.#lastIngestedFrameHash = undefined;
    }

    const record = this.vault.recordFrame(frame, label, privacyContext);
    let motionRecorded = false;
    if (!record.redacted && !isProtected) {
      this.#latestFrame = frame;
      this.onsetTracker.recordFrame(frame.seq, frame.timestampMs);
      if (this.motionRecorder.isRunning) {
        motionRecorded = this.motionRecorder.pushLiveFrame(frame);
      }
    }
    return {
      recorded: record,
      deduped: false,
      motionRecorded,
    };
  }

  /**
   * Starts thinking-phase motion trajectory recording anchored to the latest
   * ingested frame.
   */
  beginThinkingMotion(): void {
    this.#assertOpen();
    if (!this.motionRecorder.isRunning) {
      this.motionRecorder.start(this.#latestFrame);
    }
  }

  /**
   * Ends thinking-phase motion trajectory recording and returns the sampled
   * trajectory when frames changed during thinking.
   */
  endThinkingMotion(): SampledMotionTrajectory | undefined {
    if (this.#closed || !this.motionRecorder.isRunning) {
      return undefined;
    }
    const recorded = this.motionRecorder.stop();
    if (recorded.length === 0) {
      return undefined;
    }
    const trajectory = sampleMotionTrajectory(
      recorded,
      this.#maxMotionTrajectoryFrames,
      this.#compactIntermediateFrame,
    );
    this.#lastMotionTrajectory = trajectory;
    return trajectory;
  }

  /**
   * Commits an externally executed planner turn (user prompt + assistant
   * summary) into both `PrefixLedger` and `EpisodicTimelineVault`.
   */
  recordExternalTurn(
    userText: string,
    assistantSummary: string | undefined,
    source = "typed",
  ): void {
    this.#assertOpen();
    const trimmedUser = userText.trim();
    if (!trimmedUser) return;
    const ts = this.#nowMs();
    const reply = assistantSummary?.trim() || "Done.";
    const lastTurn = this.ledger.turns[this.ledger.turns.length - 1];
    if (lastTurn?.role === "user") {
      this.ledger.appendAssistant("Acknowledged.", { timestampMs: ts });
    }
    this.ledger.appendUser(trimmedUser, { timestampMs: ts });
    this.ledger.appendAssistant(reply, { timestampMs: ts });
    this.vault.recordUserInput(trimmedUser, source, ts);
    this.vault.recordAssistantReply(reply, ts);
  }

  /**
   * Records a captured desktop frame in the encrypted `EpisodicTimelineVault`
   * (applying macOS/Windows pre-persist privacy redaction), updates the
   * speech-onset anchor tracker, and feeds the think-time motion recorder when
   * Arbiter is actively thinking.
   */
  onFrameCaptured(
    frame: CapturedFrame,
    privacyContext?: DesktopPrivacyContext,
    label = "screen",
  ): RecordedFrameResult {
    this.#assertOpen();
    const record = this.vault.recordFrame(frame, label, privacyContext);

    // Never leak protected/redacted screen pixels into in-memory trackers.
    if (!record.redacted && !isProtectedDesktopTarget(privacyContext)) {
      this.#latestFrame = frame;
      this.onsetTracker.recordFrame(frame.seq, frame.timestampMs);
      if (this.motionRecorder.isRunning) {
        this.motionRecorder.pushLiveFrame(frame);
      }
    }

    return record;
  }

  /**
   * Locks the exact visual frame active at speech onset and soft-pauses
   * speculative dispatch while the human is actively speaking.
   */
  onSpeechOnset(onsetMs: number): LockedOnsetAnchor | undefined {
    this.#assertOpen();
    this.proactiveWatch.setInSpeech(true);
    this.speculative.setSoftPaused(true);
    return this.onsetTracker.markSpeechOnset(onsetMs);
  }

  /**
   * Releases soft-pause on speculative dispatch (for example after brief
   * barge-in settles).
   */
  resumeSpeculative(): void {
    if (this.#closed) return;
    this.speculative.setSoftPaused(false);
    this.proactiveWatch.setInSpeech(false);
  }

  /**
   * Handles mid-utterance partial ASR transcripts via
   * `SpeculativePartialController`.
   */
  async onPartialSpeech(
    partialText: string,
  ): Promise<SpeculativePartialOutcome> {
    this.#assertOpen();
    return this.speculative.onPartial(partialText);
  }

  /**
   * Alias for `onPartialSpeech` matching engine voice partial hooks.
   */
  async onPartialTranscript(
    partialText: string,
  ): Promise<SpeculativePartialOutcome> {
    return this.onPartialSpeech(partialText);
  }

  /**
   * Evaluates an idle visual screen change through `ProactiveWatchController`
   * using `PrefixLedger.buildEphemeralView()` so `noop` probes never mutate
   * `PrefixLedger`.
   */
  async onProactiveScreenChange(
    frame: CapturedFrame,
    diffRatio: number,
  ): Promise<ProactiveWatchEvaluationResult> {
    this.#assertOpen();
    if (!this.proactiveWatch.enabled) {
      return {
        triggered: false,
        skipReason: "disabled",
        acted: false,
        committedToMemory: false,
      };
    }

    const watchFrame: WatchProbeFrame = {
      seq: frame.seq,
      capturedAtMs: frame.timestampMs,
      visualDiffRatio: diffRatio,
      jpeg: frame.bytes,
    };
    return this.proactiveWatch.onVisualFrame(watchFrame);
  }

  /**
   * Alias for `onProactiveScreenChange` accepting an observation object.
   */
  async evaluateProactiveWatch(observation: {
    readonly frame: CapturedFrame;
    readonly diffRatio: number;
  }): Promise<ProactiveWatchEvaluationResult> {
    return this.onProactiveScreenChange(
      observation.frame,
      observation.diffRatio,
    );
  }

  /**
   * Alias for `submitGoal` matching `DualGearCoordinator.runTask` ergonomics.
   */
  async runTask(
    goal: string,
    options: SubmitGoalOptions = {},
  ): Promise<FullDuplexGoalResult> {
    return this.submitGoal(goal, options);
  }

  addWatch(watchRequest: string): void {
    this.#assertOpen();
    this.proactiveWatch.addWatch(watchRequest);
  }

  removeWatch(watchRequest: string): boolean {
    this.#assertOpen();
    return this.proactiveWatch.removeWatch(watchRequest);
  }

  setProactiveWatchEnabled(enabled: boolean): void {
    this.#assertOpen();
    this.proactiveWatch.setEnabled(enabled);
  }

  /**
   * Runs a full user goal end-to-end:
   * 1. Enforces `TokenBudgetGuard`
   * 2. Attaches any locked speech-onset frame anchor (`[speech_onset_frame=seq#N]`)
   * 3. Executes `DualGearCoordinator` with fresh-frame shutter fence & think-time
   *    motion trajectory capture
   * 4. Persists turns to `EpisodicTimelineVault`
   * 5. Applies cloud WAN image pruning (`pruneOlderImages`), idle rollover
   *    (`rolloverIfIdle`), and background prefill (`warmPrefill`).
   */
  async submitGoal(
    goal: string,
    options: SubmitGoalOptions = {},
  ): Promise<FullDuplexGoalResult> {
    this.#assertOpen();

    if (options.resetTaskBudget === true) {
      this.tokenBudgetGuard.resetTask();
    }

    const preBudget = this.tokenBudgetGuard.checkBudget(
      estimateTextTokens(goal),
    );
    if (!preBudget.allowed) {
      return {
        status: "blocked",
        totalSteps: 0,
        arbiterCalls: 0,
        probeRounds: 0,
        milestones: [],
        executedActions: [],
        error: preBudget.reason ?? "task_budget_exceeded",
        anchoredGoal: goal.trim(),
        prunedImages: 0,
        rolledOver: false,
        prefilled: false,
        budgetStatus: preBudget,
      };
    }

    // Finalize speech state and consume any locked speech-onset frame anchor.
    this.speculative.onFinalSpeech(goal);
    this.speculative.setSoftPaused(false);
    this.proactiveWatch.setInSpeech(false);

    const onsetAnchor = this.onsetTracker.consumeCurrentAnchor();
    const anchoredGoal = attachOnsetAnchorToUtterance(goal, onsetAnchor);

    this.vault.recordUserInput(
      anchoredGoal,
      options.source ?? "voice",
      this.#nowMs(),
    );

    const goalAbort = new AbortController();
    const externalSignal = options.signal;
    const onExternalAbort = (): void => {
      goalAbort.abort();
    };
    if (externalSignal) {
      if (externalSignal.aborted) {
        goalAbort.abort();
      } else {
        externalSignal.addEventListener("abort", onExternalAbort, {
          once: true,
        });
      }
    }

    this.#activeGoal = true;
    this.#activeGoalAbort = goalAbort;
    this.#needsFreshFrameConfirmation = false;
    this.#lastMotionTrajectory = undefined;
    this.#ledgerAdapter.clearSuppressNextInterruptedAssistant();

    let taskResult: DualGearTaskResult;
    try {
      taskResult = await this.coordinator.runTask(anchoredGoal, {
        signal: goalAbort.signal,
        initialObservation: options.initialObservation,
        isProactiveWatchTurn: false,
      });
    } catch (error) {
      if (error instanceof TokenBudgetExceededError) {
        return {
          status: "blocked",
          totalSteps: 0,
          arbiterCalls: 0,
          probeRounds: 0,
          milestones: [],
          executedActions: [],
          error: error.reason,
          anchoredGoal,
          ...(onsetAnchor ? { onsetAnchor } : {}),
          prunedImages: 0,
          rolledOver: false,
          prefilled: false,
          budgetStatus: error.status,
        };
      }
      throw error;
    } finally {
      this.#activeGoal = false;
      if (this.#activeGoalAbort === goalAbort) {
        this.#activeGoalAbort = undefined;
      }
      externalSignal?.removeEventListener("abort", onExternalAbort);
      this.motionRecorder.cancel();
    }

    let prunedImages = 0;
    let rolledOver = false;
    let prefilled = false;
    const capturedTrajectory = this.#lastMotionTrajectory;
    this.#lastMotionTrajectory = undefined;

    if (taskResult.status !== "aborted" && !this.#closed) {
      if (taskResult.watchPatch) {
        this.#applyArbiterWatchPatch(taskResult.watchPatch);
      }

      if (this.providerProfile.pruneImagesAfterTask) {
        const keepRecent =
          options.keepRecentImages ?? this.#keepRecentImagesAfterPrune;
        prunedImages = this.ledger.pruneOlderImages(keepRecent);
      }

      rolledOver = this.ledger.rolloverIfIdle();

      if (
        this.tuning.prefillOnRollover &&
        this.ledger.needsPrefill &&
        this.#prefillRunner
      ) {
        prefilled = await this.ledger.warmPrefill(this.#prefillRunner);
      }
    }

    return {
      ...taskResult,
      anchoredGoal,
      ...(onsetAnchor ? { onsetAnchor } : {}),
      prunedImages,
      rolledOver,
      prefilled,
      ...(capturedTrajectory ? { motionTrajectory: capturedTrajectory } : {}),
      budgetStatus: this.tokenBudgetGuard.checkBudget(),
    };
  }

  /**
   * Cancels any active turn, clears proactive watches on user stop/esc, and
   * records a strict-alternating cancellation fence in `PrefixLedger`.
   */
  cancel(reason = "user_stop"): void {
    if (this.#closed) return;

    const wasGoalActive = this.#activeGoal;
    if (wasGoalActive) {
      this.#ledgerAdapter.suppressNextInterruptedAssistant();
    }
    this.#activeGoalAbort?.abort();
    this.#activeGoalAbort = undefined;
    this.motionRecorder.cancel();
    this.speculative.cancel();
    this.speculative.setSoftPaused(false);
    this.onsetTracker.clearCurrentAnchor();
    this.proactiveWatch.setInSpeech(false);

    if (this.#shouldClearWatchesForReason(reason)) {
      this.proactiveWatch.clearAllWatches();
    }

    const ts = this.#nowMs();
    const lastTurn = this.ledger.turns[this.ledger.turns.length - 1];
    if (lastTurn?.role === "user") {
      this.ledger.appendAssistant(`[cancelled: ${reason}]`, {
        timestampMs: ts,
        tag: "cancellation_fence",
      });
    } else {
      this.ledger.appendUser(`[cancelled: ${reason}]`, {
        timestampMs: ts,
        tag: "cancellation_fence",
      });
      this.ledger.appendAssistant("Acknowledged cancellation.", {
        timestampMs: ts,
        tag: "cancellation_fence_ack",
      });
    }
  }

  /**
   * Helper for explicit post-action monotonic frame confirmation.
   */
  async confirmFreshFrame(
    freshAfterMs: number,
    signal?: AbortSignal,
  ): Promise<MonotonicFreshFrameResult> {
    this.#assertOpen();
    return captureMonotonicFreshFrame({
      freshAfterMs,
      pullFresh: this.#pullFreshFrame,
      pollLatest: () => this.#latestFrame,
      timeoutMs: this.#freshFrameTimeoutMs,
      pollIntervalMs: this.#freshFramePollIntervalMs,
      signal,
      now: this.#nowMs,
    });
  }

  stats(): FullDuplexOrchestratorStats {
    return {
      targetOs: this.targetOs,
      coordSpace: this.coordSpace,
      providerProfile: this.providerProfile,
      ledger: this.ledger.stats(),
      vault: this.#closed
        ? { entryCount: 0, blobCount: 0, totalBlobBytes: 0 }
        : this.vault.getStats(),
      budget: this.tokenBudgetGuard.checkBudget(),
      activeWatches: this.proactiveWatch.activeWatches,
      proactiveWatchEnabled: this.proactiveWatch.enabled,
      onsetAnchor: this.onsetTracker.peekCurrentAnchor(),
      speculativeSoftPaused: this.speculative.isSoftPaused,
      motionRecorderRunning: this.motionRecorder.isRunning,
      isGoalActive: this.#activeGoal,
      restoredStartupDigest: this.restoredStartupDigest,
      closed: this.#closed,
    };
  }

  close(): void {
    if (this.#closed) return;
    this.#closed = true;
    this.#activeGoalAbort?.abort();
    this.#activeGoalAbort = undefined;
    this.#activeGoal = false;
    this.motionRecorder.cancel();
    this.speculative.cancel();
    this.proactiveWatch.clearAllWatches();
    this.onsetTracker.reset();
    if (this.#closeVaultOnClose) {
      this.vault.close();
    }
  }

  #applyArbiterWatchPatch(patch: ArbiterWatchPatch): void {
    if (patch.add) {
      for (const item of patch.add) {
        this.proactiveWatch.addWatch(item);
      }
    }
    if (patch.remove) {
      for (const item of patch.remove) {
        this.proactiveWatch.removeWatch(item);
      }
    }
    if (patch.resolve) {
      for (const item of patch.resolve) {
        this.proactiveWatch.removeWatch(item);
      }
    }
    if (patch.keepWatching === false) {
      this.proactiveWatch.setEnabled(false);
    } else if (patch.keepWatching === true) {
      this.proactiveWatch.setEnabled(true);
    }
  }

  #shouldClearWatchesForReason(reason: string): boolean {
    const normalized = reason.trim().toLowerCase();
    return (
      normalized.includes("stop") ||
      normalized.includes("esc") ||
      normalized.includes("cancel") ||
      normalized.includes("user")
    );
  }

  #assertOpen(): void {
    if (this.#closed) {
      throw new Error("FULL_DUPLEX_ORCHESTRATOR_CLOSED");
    }
  }
}

export { frameToLedgerRef };
