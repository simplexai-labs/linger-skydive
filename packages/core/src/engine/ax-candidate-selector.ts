import { createHash } from "node:crypto";

import { AXTreeDiffer } from "../display/ax-differ.js";
import {
  parseConstrainedCandidateToken,
  resolveModelCapabilities,
  type AxCandidateSelectionModelMode,
  type ModelAdapter,
  type ModelTurnUsage,
} from "../models/adapters.js";
import {
  getStrippedSecureIndices,
  sanitizeAxElements,
} from "../protocol/codec.js";
import {
  isProtectedBundleId,
  isSecureTextRole,
  type AxElementEntry,
  type AxElementsData,
  type MediaFrameMetaData,
  type SkydiveMode,
} from "../protocol/types.js";

export type AxCandidateSelectorMode = "off" | "shadow" | "active";

export const SKYFALL_ROUTE_LOGPROB_THRESHOLD = 0.8 as const;
export const SKYFALL_CANDIDATE_LOGPROB_THRESHOLD = 0.9 as const;
export const MAX_SKYFALL_AX_CANDIDATES = 51 as const;
export const SKYFALL_TWIN_MARGIN_PT = 8.0 as const;

export const SKYFALL_ROUTE_TARGETS = [
  "click",
  "press",
  "type",
  "scroll",
  "open",
  "answer",
  "decline",
  "ask",
] as const;

export type SkyfallRouteTarget = (typeof SKYFALL_ROUTE_TARGETS)[number];

const RANKING_STOP_WORDS = new Set([
  "a",
  "an",
  "and",
  "at",
  "button",
  "by",
  "click",
  "control",
  "element",
  "for",
  "from",
  "hit",
  "in",
  "into",
  "item",
  "link",
  "me",
  "of",
  "on",
  "open",
  "option",
  "please",
  "press",
  "row",
  "select",
  "tap",
  "the",
  "this",
  "to",
  "with",
]);

const CONTAINER_ONLY_ROLES = new Set([
  "AXApplication",
  "AXWindow",
  "AXScrollArea",
  "AXWebArea",
  "AXGroup",
  "AXSplitGroup",
  "AXLayoutArea",
  "AXList",
  "AXTable",
  "AXOutline",
  "AXToolbar",
]);

const ACTIONABLE_ROLES = new Set([
  "AXButton",
  "AXLink",
  "AXMenuItem",
  "AXMenuButton",
  "AXMenuBarItem",
  "AXPopUpButton",
  "AXComboBox",
  "AXCheckBox",
  "AXRadioButton",
  "AXTab",
  "AXDisclosureTriangle",
  "AXTextField",
  "AXSearchField",
  "AXTextArea",
  "AXRow",
  "AXCell",
  "AXIncrementor",
  "AXSlider",
]);

export interface AxCandidateSnapshotBinding {
  readonly windowIdentity: string;
  readonly capturePid: number;
  readonly frontmostBundleId: string;
  readonly targetBundleId: string;
  readonly displayId: number;
  readonly frameGen: number;
  readonly frameSeq: number;
  readonly tableId: string;
  readonly chainId?: string;
  readonly axFingerprint: string;
}

export interface AxCandidateItem {
  /** Local 1-based slot ID (`1..51`) valid strictly for this snapshot only. */
  readonly slot: number;
  /** Token string `"#1".."#51"`. */
  readonly token: string;
  /** Bare numeric target `"1".."51"` for single-token logprob scoring. */
  readonly bareTarget: string;
  readonly element: AxElementEntry;
  readonly normalizedLabel: string;
  readonly rowContext?: string;
  readonly cardContext?: string;
  readonly relevanceScore: number;
  readonly layoutOrder: number;
}

export interface AxCandidateTable {
  readonly binding: AxCandidateSnapshotBinding;
  readonly rawAxSnapshot: AxElementsData;
  readonly sanitizedAx: AxElementsData;
  readonly strippedSecureCount: number;
  readonly candidates: readonly AxCandidateItem[];
  readonly overflowCount: number;
  /** Allowed constrained tokens (`["#1", ..., "#K", "none"]`, length <= 52). */
  readonly allowedTokens: readonly string[];
  /** Bare logprob targets (`["1", ..., "K", "none"]`, length <= 52). */
  readonly logprobTargets: readonly string[];
  readonly hasDuplicateLabels: boolean;
}

export interface LogprobSoftmaxEvaluation {
  readonly valid: boolean;
  readonly probabilities: Readonly<Record<string, number>>;
  readonly bestTarget: string | undefined;
  readonly bestProbability: number;
  readonly secondProbability: number;
  readonly observedFiniteCount: number;
}

export interface AxCandidateBindingVerification {
  readonly valid: boolean;
  readonly reason?:
    | "missing_live_state"
    | "secure_or_protected"
    | "window_changed"
    | "display_changed"
    | "frame_advanced"
    | "list_scrolled_or_ax_mutated"
    | "target_missing";
}

export type TwinSettlementOutcome =
  | {
      readonly status: "settled";
      readonly candidate: AxCandidateItem;
      readonly twinDisambiguated: boolean;
    }
  | {
      readonly status: "ambiguous";
      readonly twinCount: number;
    };

export interface AxCandidateSelectionResult {
  readonly status:
    | "selected"
    | "none"
    | "below_threshold"
    | "ambiguous"
    | "stale_invalidated"
    | "window_changed"
    | "route_bypass"
    | "no_candidates"
    | "error";
  readonly modelMode: AxCandidateSelectionModelMode;
  readonly selectedSlot?: number;
  readonly selectedElement?: AxElementEntry;
  readonly commandLine?: string;
  readonly summary?: string;
  /** Present ONLY in Mode A (`logprob_batch`), NEVER in Mode B (`constrained_index`). */
  readonly probability?: number;
  readonly routeEvaluation?: {
    readonly route: SkyfallRouteTarget;
    readonly probability: number;
    readonly passedThreshold: boolean;
  };
  readonly orderShuffleTested: boolean;
  readonly orderShuffleConsistent?: boolean;
  readonly twinDisambiguated: boolean;
  readonly rejectedSelfReportedConfidence: boolean;
  readonly overheadMs: number;
  readonly invalidationReason?: string;
  readonly table?: AxCandidateTable;
}

export interface AxCandidateModeStats {
  evaluations: number;
  selectedCount: number;
  noneCount: number;
  belowThresholdCount: number;
  ambiguousCount: number;
  staleInvalidatedCount: number;
  windowMismatchCount: number;
  shuffleTestedCount: number;
  shuffleConsistentCount: number;
  shuffleInconsistentCount: number;
  rejectedSelfConfidenceCount: number;
  totalOverheadMs: number;
}

export interface AxCandidateShadowRecord {
  readonly modelMode: AxCandidateSelectionModelMode;
  readonly status: AxCandidateSelectionResult["status"];
  readonly selectedElementN?: number;
  readonly actualElementN?: number;
  readonly candidateHit: boolean;
  readonly overheadMs: number;
  readonly orderShuffleConsistent?: boolean;
  readonly frameSeq: number;
}

export interface AxCandidateSelectorMetricsSnapshot {
  readonly byMode: {
    readonly logprob_batch: Readonly<AxCandidateModeStats>;
    readonly constrained_index: Readonly<AxCandidateModeStats>;
  };
  readonly shadowEvaluations: number;
  readonly shadowHits: number;
  readonly recentShadowRecords: readonly AxCandidateShadowRecord[];
}

export interface AxCandidateSelectorConfig {
  readonly candidateThreshold?: number;
  readonly routeThreshold?: number;
  readonly alwaysVerifyShuffle?: boolean;
  readonly ambiguousPolicy?: "ask" | "visual_fallback";
  readonly nowMs?: () => number;
}

function createEmptyModeStats(): AxCandidateModeStats {
  return {
    evaluations: 0,
    selectedCount: 0,
    noneCount: 0,
    belowThresholdCount: 0,
    ambiguousCount: 0,
    staleInvalidatedCount: 0,
    windowMismatchCount: 0,
    shuffleTestedCount: 0,
    shuffleConsistentCount: 0,
    shuffleInconsistentCount: 0,
    rejectedSelfConfidenceCount: 0,
    totalOverheadMs: 0,
  };
}

function normalizeText(raw: string): string {
  return raw.normalize("NFKC").toLowerCase().replace(/\s+/gu, " ").trim();
}

function tokenizeTaskWords(raw: string): string[] {
  const norm = normalizeText(raw);
  if (!norm) return [];
  const out = new Set<string>();
  const latinMatches = norm.match(/[a-z0-9#]+/gu) ?? [];
  for (const w of latinMatches) {
    if (w.length >= 2 && !RANKING_STOP_WORDS.has(w)) {
      out.add(w);
    }
  }
  const hanRuns = norm.match(/\p{Script=Han}+/gu) ?? [];
  for (const run of hanRuns) {
    const chars = [...run];
    if (chars.length === 1) {
      out.add(chars[0]!);
    } else {
      for (let i = 0; i < chars.length - 1; i += 1) {
        out.add(chars[i]! + chars[i + 1]!);
      }
      if (chars.length <= 6) {
        out.add(run);
      }
    }
  }
  return [...out];
}

function isWithinActiveDisplay(
  el: AxElementEntry,
  frameMeta: MediaFrameMetaData,
): boolean {
  const [x, y, w, h] = el.bounds;
  if (
    !Number.isFinite(x) ||
    !Number.isFinite(y) ||
    !Number.isFinite(w) ||
    !Number.isFinite(h) ||
    w <= 0 ||
    h <= 0
  ) {
    return false;
  }
  const [rx, ry, rw, rh] = frameMeta.active_display_rect;
  if (rw <= 0 || rh <= 0) return true;
  const cx = x + w / 2;
  const cy = y + h / 2;
  return cx >= rx && cx <= rx + rw && cy >= ry && cy <= ry + rh;
}

function isActionableAxControl(el: AxElementEntry): boolean {
  if (el.enabled === false) return false;
  if (isSecureTextRole(el.role)) return false;
  const [x, y, w, h] = el.bounds;
  if (
    !Number.isFinite(x) ||
    !Number.isFinite(y) ||
    !Number.isFinite(w) ||
    !Number.isFinite(h) ||
    w <= 0 ||
    h <= 0
  ) {
    return false;
  }
  const hasPressOrSelect = el.actions.some(
    (a) =>
      a === "AXPress" ||
      a === "AXConfirm" ||
      a === "AXOpen" ||
      a === "AXPick" ||
      a === "AXShowMenu" ||
      a === "AXSelect",
  );
  if (el.is_selectable_row) return true;
  if (el.is_focused_editable) return true;
  if (el.role === "AXStaticText") {
    return hasPressOrSelect;
  }
  if (CONTAINER_ONLY_ROLES.has(el.role)) {
    return false;
  }
  return ACTIONABLE_ROLES.has(el.role) || hasPressOrSelect;
}

function computeWindowSurfaceIdentity(ax: AxElementsData): string {
  const surfaceNodes = ax.elements
    .filter(
      (el) =>
        el.role === "AXWindow" ||
        el.role === "AXDialog" ||
        el.role === "AXSheet" ||
        el.role === "AXPopover" ||
        el.role === "AXMenu" ||
        el.role === "AXWebArea",
    )
    .map((el) => [
      el.role,
      el.name,
      el.ax_identifier ?? "",
      el.bounds.map((v) => Math.round(v / 2) * 2),
    ]);
  return JSON.stringify({
    pid: ax.target_pid,
    bundle: ax.target_bundle_id,
    surfaces: surfaceNodes,
  });
}

export function computeAxCandidateFingerprint(ax: AxElementsData): string {
  const hash = createHash("sha256");
  hash.update(
    JSON.stringify({
      pid: ax.target_pid,
      bundle: ax.target_bundle_id,
      truncated: ax.truncated,
      selectedText: ax.selected_text ?? "",
      elements: ax.elements.map((el) => [
        el.n,
        el.role,
        el.ax_identifier ?? "",
        el.name,
        el.value ?? "",
        el.enabled !== false,
        Boolean(el.is_selectable_row),
        Boolean(el.in_dialog),
        Boolean(el.is_default),
        el.bounds.map((v) => Math.round(v / 2) * 2),
        el.actions,
      ]),
    }),
  );
  return hash.digest("hex").slice(0, 32);
}

function centerOf(bounds: readonly [number, number, number, number]): {
  readonly cx: number;
  readonly cy: number;
} {
  return {
    cx: bounds[0] + bounds[2] / 2,
    cy: bounds[1] + bounds[3] / 2,
  };
}

function extractRowContext(
  target: AxElementEntry,
  allElements: readonly AxElementEntry[],
): string | undefined {
  const [tx, ty, , th] = target.bounds;
  const tcy = ty + th / 2;
  const bandTolerance = Math.max(14, th * 0.75);
  const targetNorm = normalizeText(target.name);
  const snippets: Array<{ readonly x: number; readonly text: string }> = [];

  for (const peer of allElements) {
    if (peer.n === target.n) continue;
    if (CONTAINER_ONLY_ROLES.has(peer.role)) continue;
    if (isActionableAxControl(peer) && !peer.is_selectable_row) continue;
    const rawText = (peer.name || peer.value || "").trim();
    if (!rawText) continue;
    const peerNorm = normalizeText(rawText);
    if (!peerNorm || peerNorm === targetNorm) continue;
    const [px, py, pw, ph] = peer.bounds;
    if (pw <= 0 || ph <= 0) continue;
    // Skip huge container rows spanning most of the window height
    if (ph > Math.max(72, th * 2.5)) continue;
    const pcy = py + ph / 2;
    if (Math.abs(pcy - tcy) <= bandTolerance && Math.abs(px - tx) <= 720) {
      snippets.push({ x: px, text: rawText.slice(0, 72) });
    }
  }
  if (snippets.length === 0) return undefined;
  snippets.sort((a, b) => a.x - b.x);
  const dedup: string[] = [];
  for (const s of snippets) {
    if (!dedup.includes(s.text)) dedup.push(s.text);
    if (dedup.length >= 3) break;
  }
  return dedup.join(" | ").slice(0, 120);
}

function extractCardColumnContext(
  target: AxElementEntry,
  allElements: readonly AxElementEntry[],
): string | undefined {
  const [tx, ty, tw] = target.bounds;
  const tcx = tx + tw / 2;
  const targetNorm = normalizeText(target.name);
  let best: { readonly dy: number; readonly text: string } | undefined;

  for (const peer of allElements) {
    if (peer.n === target.n) continue;
    if (
      peer.role !== "AXStaticText" &&
      peer.role !== "AXHeading" &&
      peer.actions.length > 0
    ) {
      continue;
    }
    const rawText = (peer.name || peer.value || "").trim();
    if (!rawText) continue;
    const peerNorm = normalizeText(rawText);
    if (!peerNorm || peerNorm === targetNorm) continue;
    const [px, py, pw, ph] = peer.bounds;
    if (pw <= 0 || ph <= 0) continue;
    const pcx = px + pw / 2;
    const pBottom = py + ph;
    const xOverlap =
      Math.min(tx + tw, px + pw) - Math.max(tx, px) >= -16 ||
      Math.abs(tcx - pcx) <= Math.max(tw, pw) * 0.85 + 24;
    // Card title sits above the control within the same column
    const dy = ty - pBottom;
    if (xOverlap && dy >= -8 && dy <= 220) {
      if (!best || dy < best.dy) {
        best = { dy, text: rawText.slice(0, 72) };
      }
    }
  }
  return best?.text;
}

function scoreTextAgainstWords(
  text: string | undefined,
  taskWords: readonly string[],
  exactWeight: number,
  stemWeight: number,
): number {
  if (!text || taskWords.length === 0) return 0;
  const norm = normalizeText(text);
  if (!norm) return 0;
  const labelTokens = new Set(tokenizeTaskWords(norm));
  let score = 0;
  for (const w of taskWords) {
    if (labelTokens.has(w) || norm.includes(w)) {
      score += exactWeight;
    } else if (w.length >= 4) {
      const stem = w.slice(0, 4);
      for (const lt of labelTokens) {
        if (lt.length >= 4 && lt.startsWith(stem)) {
          score += stemWeight;
          break;
        }
      }
    }
  }
  return score;
}

function isPureNonControlSelectionPrompt(userText: string): boolean {
  const norm = normalizeText(userText);
  if (!norm) return true;
  if (/^(?:scroll|swipe)\s+(?:up|down|left|right)\b/u.test(norm)) return true;
  if (/^(?:drag|hold|release|steer)\b/u.test(norm)) return true;
  if (/^(?:wait|sleep)\b/u.test(norm)) return true;
  if (
    /^(?:type|dictate|enter\s+text)\b/u.test(norm) &&
    !/\b(?:in|into|field|box|input|search)\b/u.test(norm)
  ) {
    return true;
  }
  return false;
}

/**
 * Numerically stable softmax over candidate log-likelihoods (`Model.swift:708`).
 * If only a partial `top_logprobs` subset is returned (`1 <= finite < N`),
 * missing targets conservatively receive `minObservedLogprob` so tail truncation
 * can NEVER inflate a weak score above Skyfall's 0.9 / 0.8 threshold.
 */
export function computeLogprobSoftmax(
  logprobsByTarget: Readonly<Record<string, number>>,
  targets: readonly string[],
): LogprobSoftmaxEvaluation {
  if (targets.length === 0) {
    return {
      valid: false,
      probabilities: {},
      bestTarget: undefined,
      bestProbability: 0,
      secondProbability: 0,
      observedFiniteCount: 0,
    };
  }
  let finiteCount = 0;
  let minFinite = 0;
  let maxLogprob = Number.NEGATIVE_INFINITY;

  for (const t of targets) {
    const v = logprobsByTarget[t];
    if (typeof v === "number" && Number.isFinite(v) && v <= 1e-6) {
      const clamped = Math.min(0, v);
      finiteCount += 1;
      if (finiteCount === 1 || clamped < minFinite) minFinite = clamped;
      if (clamped > maxLogprob) maxLogprob = clamped;
    }
  }

  if (finiteCount === 0) {
    return {
      valid: false,
      probabilities: {},
      bestTarget: undefined,
      bestProbability: 0,
      secondProbability: 0,
      observedFiniteCount: 0,
    };
  }

  const effectiveLogprobs = new Map<string, number>();
  for (const t of targets) {
    const raw = logprobsByTarget[t];
    if (raw === Number.NEGATIVE_INFINITY) {
      effectiveLogprobs.set(t, Number.NEGATIVE_INFINITY);
    } else if (typeof raw === "number" && Number.isFinite(raw) && raw <= 1e-6) {
      effectiveLogprobs.set(t, Math.min(0, raw));
    } else {
      // Unobserved token in truncated top_logprobs gets conservative upper-bound floor
      effectiveLogprobs.set(t, minFinite);
    }
  }

  let denom = 0;
  const unnormalized = new Map<string, number>();
  for (const t of targets) {
    const lp = effectiveLogprobs.get(t)!;
    const w = lp === Number.NEGATIVE_INFINITY ? 0 : Math.exp(lp - maxLogprob);
    unnormalized.set(t, w);
    denom += w;
  }

  if (!(denom > 0) || !Number.isFinite(denom)) {
    return {
      valid: false,
      probabilities: {},
      bestTarget: undefined,
      bestProbability: 0,
      secondProbability: 0,
      observedFiniteCount: finiteCount,
    };
  }

  const probabilities: Record<string, number> = {};
  let bestTarget: string | undefined;
  let bestProbability = -1;
  let secondProbability = 0;

  for (const t of targets) {
    const p = (unnormalized.get(t) ?? 0) / denom;
    probabilities[t] = p;
    if (p > bestProbability) {
      if (bestProbability >= 0) secondProbability = bestProbability;
      bestProbability = p;
      bestTarget = t;
    } else if (p > secondProbability) {
      secondProbability = p;
    }
  }

  return {
    valid: true,
    probabilities,
    bestTarget,
    bestProbability: Math.max(0, bestProbability),
    secondProbability: Math.max(0, secondProbability),
    observedFiniteCount: finiteCount,
  };
}

export function scoreSkyfallRouteLogprobs(
  logprobsByTarget: Readonly<Record<string, number>>,
  threshold: number = SKYFALL_ROUTE_LOGPROB_THRESHOLD,
): {
  readonly route: SkyfallRouteTarget;
  readonly probability: number;
  readonly passedThreshold: boolean;
} {
  const evalRes = computeLogprobSoftmax(
    logprobsByTarget,
    SKYFALL_ROUTE_TARGETS,
  );
  if (!evalRes.valid || !evalRes.bestTarget) {
    return { route: "ask", probability: 0, passedThreshold: false };
  }
  const best = evalRes.bestTarget as SkyfallRouteTarget;
  const passed = evalRes.bestProbability >= threshold;
  return {
    route: passed ? best : "ask",
    probability: evalRes.bestProbability,
    passedThreshold: passed,
  };
}

/**
 * Builds a current-frame-bound, sanitized AX candidate table of at most
 * `51` ranked actionable controls + `"none"` (`<= 52` options total),
 * preserving all `AXSecureTextField` and sensitive-field stripping.
 */
export function buildAxCandidateTable(options: {
  readonly userText: string;
  readonly frameMeta: MediaFrameMetaData | undefined;
  readonly axElements: AxElementsData | undefined;
}): AxCandidateTable | undefined {
  const { userText, frameMeta, axElements } = options;
  if (!frameMeta || !axElements) return undefined;
  if (
    frameMeta.secure_input ||
    isProtectedBundleId(frameMeta.frontmost_bundle_id) ||
    isProtectedBundleId(frameMeta.capture_bundle_id) ||
    isProtectedBundleId(axElements.target_bundle_id)
  ) {
    return undefined;
  }
  const expectedBundle =
    frameMeta.capture_bundle_id ?? frameMeta.frontmost_bundle_id;
  if (
    axElements.frame_seq !== frameMeta.seq ||
    (frameMeta.capture_pid !== undefined &&
      axElements.target_pid !== frameMeta.capture_pid) ||
    (expectedBundle !== undefined &&
      axElements.target_bundle_id !== expectedBundle)
  ) {
    return undefined;
  }

  const sanitized = sanitizeAxElements(axElements, (el) =>
    isWithinActiveDisplay(el, frameMeta),
  );
  const strippedSecureCount = getStrippedSecureIndices(sanitized).size;

  const actionable = sanitized.elements.filter(
    (el) => !isSecureTextRole(el.role) && isActionableAxControl(el),
  );

  // Sort spatially top-to-bottom, left-to-right for deterministic layout tie-breaking
  const layoutSorted = [...actionable].sort((a, b) => {
    const dy = a.bounds[1] - b.bounds[1];
    if (Math.abs(dy) > 6) return dy;
    return a.bounds[0] - b.bounds[0];
  });

  const taskWords = tokenizeTaskWords(userText);
  const normPrompt = normalizeText(userText);
  const wantsTextField = /\b(?:field|input|search|box|focus)\b/u.test(
    normPrompt,
  );
  const wantsRow = /\b(?:email|mail|message|row|notice|thread|item)\b/u.test(
    normPrompt,
  );

  const preRanked = layoutSorted.map((el, layoutOrder) => {
    const rowContext = extractRowContext(el, sanitized.elements);
    const cardContext = extractCardColumnContext(el, sanitized.elements);
    let score = scoreTextAgainstWords(el.name, taskWords, 10, 3);
    score += scoreTextAgainstWords(el.value, taskWords, 6, 2);
    score += scoreTextAgainstWords(rowContext, taskWords, 6, 2);
    score += scoreTextAgainstWords(cardContext, taskWords, 6, 2);

    const isTextField =
      el.role === "AXTextField" ||
      el.role === "AXSearchField" ||
      el.role === "AXTextArea";
    if (isTextField && el.enabled !== false) {
      score += wantsTextField ? 4 : 2;
    }
    if (el.is_selectable_row && wantsRow) {
      score += 4;
    }
    if (el.in_dialog) {
      score += 2;
    }
    return {
      element: el,
      normalizedLabel: normalizeText(el.name || el.value || el.role),
      rowContext,
      cardContext,
      relevanceScore: score,
      layoutOrder,
    };
  });

  const ranked =
    preRanked.length <= MAX_SKYFALL_AX_CANDIDATES
      ? preRanked
      : [...preRanked].sort((a, b) => {
          if (b.relevanceScore !== a.relevanceScore) {
            return b.relevanceScore - a.relevanceScore;
          }
          return a.layoutOrder - b.layoutOrder;
        });

  const topSlice = ranked.slice(0, MAX_SKYFALL_AX_CANDIDATES);
  const overflowCount = Math.max(0, ranked.length - MAX_SKYFALL_AX_CANDIDATES);

  const labelCounts = new Map<string, number>();
  const candidates: AxCandidateItem[] = topSlice.map((entry, idx) => {
    const slot = idx + 1;
    const key = `${entry.element.role}|${entry.normalizedLabel}`;
    labelCounts.set(key, (labelCounts.get(key) ?? 0) + 1);
    return {
      slot,
      token: `#${slot}`,
      bareTarget: String(slot),
      element: entry.element,
      normalizedLabel: entry.normalizedLabel,
      rowContext: entry.rowContext,
      cardContext: entry.cardContext,
      relevanceScore: entry.relevanceScore,
      layoutOrder: entry.layoutOrder,
    };
  });

  let hasDuplicateLabels = false;
  for (const count of labelCounts.values()) {
    if (count > 1) {
      hasDuplicateLabels = true;
      break;
    }
  }

  const binding: AxCandidateSnapshotBinding = {
    windowIdentity: computeWindowSurfaceIdentity(sanitized),
    capturePid: axElements.target_pid,
    frontmostBundleId:
      frameMeta.frontmost_bundle_id ?? axElements.target_bundle_id,
    targetBundleId: axElements.target_bundle_id,
    displayId: frameMeta.display_id,
    frameGen: frameMeta.frame_gen,
    frameSeq: frameMeta.seq,
    tableId: axElements.table_id,
    chainId: axElements.chain_id,
    axFingerprint: computeAxCandidateFingerprint(sanitized),
  };

  return {
    binding,
    rawAxSnapshot: axElements,
    sanitizedAx: sanitized,
    strippedSecureCount,
    candidates,
    overflowCount,
    allowedTokens: [...candidates.map((c) => c.token), "none"],
    logprobTargets: [...candidates.map((c) => c.bareTarget), "none"],
    hasDuplicateLabels,
  };
}

/**
 * Skyfall `ScreenCandidates.swift:170-225` (`436f45c` `b85e838`) twin-control
 * disambiguation:
 * - Settles duplicate `(role, label)` controls using horizontal row proximity
 *   or vertical card-column proximity.
 * - Card-grid rule (`b85e838`): when a product/card title sits ABOVE its own
 *   action button, the previous card's button above the title can have slightly
 *   smaller Euclidean distance; if `near[0]` is above the anchor label and
 *   `near[below]` is below it in the same column with
 *   `near[0].distance * 2 > near[below].distance`, prefer `near[below]`.
 */
export function settleTwinCandidate(
  picked: AxCandidateItem,
  table: AxCandidateTable,
  userText: string,
): TwinSettlementOutcome {
  const twins = table.candidates.filter(
    (c) =>
      c.element.role === picked.element.role &&
      c.normalizedLabel === picked.normalizedLabel,
  );
  if (twins.length <= 1) {
    return { status: "settled", candidate: picked, twinDisambiguated: false };
  }

  const sharedWords = new Set(tokenizeTaskWords(picked.normalizedLabel));
  const cueWords = tokenizeTaskWords(userText).filter(
    (w) => !sharedWords.has(w),
  );
  if (cueWords.length === 0) {
    return { status: "ambiguous", twinCount: twins.length };
  }

  // Find anchor elements in the sanitized AX tree matching the distinguishing cue words
  const anchors = table.sanitizedAx.elements
    .filter((el) => {
      if (twins.some((t) => t.element.n === el.n)) return false;
      if (CONTAINER_ONLY_ROLES.has(el.role)) return false;
      const text = `${el.name} ${el.value ?? ""}`.trim();
      return scoreTextAgainstWords(text, cueWords, 10, 3) > 0;
    })
    .sort((a, b) => {
      const sa = scoreTextAgainstWords(
        `${a.name} ${a.value ?? ""}`,
        cueWords,
        10,
        3,
      );
      const sb = scoreTextAgainstWords(
        `${b.name} ${b.value ?? ""}`,
        cueWords,
        10,
        3,
      );
      return sb - sa;
    });

  if (anchors.length === 0) {
    // Check if one twin's own value/identifier uniquely matches cueWords
    const matchingTwins = twins.filter(
      (t) =>
        scoreTextAgainstWords(
          `${t.rowContext ?? ""} ${t.cardContext ?? ""} ${t.element.value ?? ""}`,
          cueWords,
          10,
          3,
        ) > 0,
    );
    if (matchingTwins.length === 1) {
      return {
        status: "settled",
        candidate: matchingTwins[0]!,
        twinDisambiguated: true,
      };
    }
    return { status: "ambiguous", twinCount: twins.length };
  }

  const anchor = anchors[0]!;
  const { cx: acx, cy: acy } = centerOf(anchor.bounds);
  const [, , aw, ah] = anchor.bounds;

  // 1. Horizontal row match (Mail list row / table row)
  const rowAligned = twins
    .map((twin) => {
      const { cx, cy } = centerOf(twin.element.bounds);
      const th = twin.element.bounds[3];
      const inSameRow = Math.abs(cy - acy) <= Math.max(ah, th) * 0.75 + 6;
      return {
        twin,
        inSameRow,
        distance: Math.hypot(cx - acx, cy - acy),
      };
    })
    .filter((item) => item.inSameRow)
    .sort((a, b) => a.distance - b.distance);

  if (rowAligned.length === 1) {
    return {
      status: "settled",
      candidate: rowAligned[0]!.twin,
      twinDisambiguated: true,
    };
  }
  if (
    rowAligned.length >= 2 &&
    rowAligned[1]!.distance - rowAligned[0]!.distance >= SKYFALL_TWIN_MARGIN_PT
  ) {
    return {
      status: "settled",
      candidate: rowAligned[0]!.twin,
      twinDisambiguated: true,
    };
  }

  // 2. Card-column layout with Skyfall 436f45c (b85e838) below-label rule
  const colAligned = twins
    .map((twin) => {
      const { cx, cy } = centerOf(twin.element.bounds);
      const tw = twin.element.bounds[2];
      const sameCol =
        Math.abs(cx - acx) <= Math.max(aw, tw) * 0.9 + 28 ||
        Math.min(anchor.bounds[0] + aw, twin.element.bounds[0] + tw) -
          Math.max(anchor.bounds[0], twin.element.bounds[0]) >=
          -12;
      return {
        twin,
        cy,
        sameCol,
        distance: Math.hypot(cx - acx, cy - acy),
      };
    })
    .filter((item) => item.sameCol)
    .sort((a, b) => a.distance - b.distance);

  if (colAligned.length >= 1) {
    const first = colAligned[0]!;
    if (first.cy < acy) {
      const belowIdx = colAligned.findIndex((item) => item.cy > acy);
      if (belowIdx !== -1) {
        const below = colAligned[belowIdx]!;
        if (first.distance * 2 > below.distance) {
          return {
            status: "settled",
            candidate: below.twin,
            twinDisambiguated: true,
          };
        }
      }
    }
    if (
      colAligned.length === 1 ||
      colAligned[1]!.distance - first.distance >= SKYFALL_TWIN_MARGIN_PT
    ) {
      return {
        status: "settled",
        candidate: first.twin,
        twinDisambiguated: true,
      };
    }
  }

  return { status: "ambiguous", twinCount: twins.length };
}

/**
 * Re-verifies that a candidate table's snapshot binding is STILL valid on the
 * live window and live frame right before dispatch (or speculative consumption).
 * Any window switch, display change, frame advance, or list scroll immediately
 * invalidates all candidate IDs from that table.
 */
export function verifyCandidateBinding(
  table: AxCandidateTable,
  liveFrameMeta: MediaFrameMetaData | undefined,
  liveAx: AxElementsData | undefined,
  selectedElementN?: number,
): AxCandidateBindingVerification {
  if (!liveFrameMeta || !liveAx) {
    return { valid: false, reason: "missing_live_state" };
  }
  if (
    liveFrameMeta.secure_input ||
    isProtectedBundleId(liveFrameMeta.frontmost_bundle_id) ||
    isProtectedBundleId(liveFrameMeta.capture_bundle_id) ||
    isProtectedBundleId(liveAx.target_bundle_id)
  ) {
    return { valid: false, reason: "secure_or_protected" };
  }

  const { binding } = table;
  if (
    liveFrameMeta.display_id !== binding.displayId ||
    liveFrameMeta.frame_gen !== binding.frameGen
  ) {
    return { valid: false, reason: "display_changed" };
  }

  const liveFrontBundle =
    liveFrameMeta.frontmost_bundle_id ?? liveAx.target_bundle_id;
  if (
    (liveFrameMeta.capture_pid !== undefined &&
      liveFrameMeta.capture_pid !== binding.capturePid) ||
    liveAx.target_pid !== binding.capturePid ||
    liveFrontBundle !== binding.frontmostBundleId ||
    liveAx.target_bundle_id !== binding.targetBundleId
  ) {
    return { valid: false, reason: "window_changed" };
  }

  const liveSanitized = sanitizeAxElements(liveAx, (el) =>
    isWithinActiveDisplay(el, liveFrameMeta),
  );
  if (computeWindowSurfaceIdentity(liveSanitized) !== binding.windowIdentity) {
    return { valid: false, reason: "window_changed" };
  }

  if (
    AXTreeDiffer.materiallyChanged(table.rawAxSnapshot, liveAx) ||
    computeAxCandidateFingerprint(liveSanitized) !== binding.axFingerprint
  ) {
    return { valid: false, reason: "list_scrolled_or_ax_mutated" };
  }

  if (
    liveFrameMeta.seq !== binding.frameSeq ||
    liveAx.frame_seq !== binding.frameSeq
  ) {
    return { valid: false, reason: "frame_advanced" };
  }

  if (selectedElementN !== undefined) {
    const orig = table.sanitizedAx.elements.find(
      (el) => el.n === selectedElementN,
    );
    const liveEl = liveSanitized.elements.find(
      (el) => el.n === selectedElementN,
    );
    if (
      !orig ||
      !liveEl ||
      liveEl.enabled === false ||
      liveEl.role !== orig.role ||
      liveEl.name !== orig.name ||
      liveEl.ax_identifier !== orig.ax_identifier ||
      liveEl.bounds.some((v, idx) => Math.abs(v - orig.bounds[idx]!) > 2)
    ) {
      return { valid: false, reason: "target_missing" };
    }
  }

  return { valid: true };
}

/**
 * Generates a deterministic derangement (every candidate moves to a different
 * `#slot` index when `count >= 2`) to test positional bias on ambiguous UIs.
 */
export function deterministicCandidatePermutation(
  count: number,
  seedKey: string,
): readonly number[] {
  if (count <= 1) return count === 1 ? [0] : [];
  const digest = createHash("sha256").update(seedKey).digest();
  let state =
    ((digest[0]! << 24) |
      (digest[1]! << 16) |
      (digest[2]! << 8) |
      digest[3]!) >>>
    0;
  if (state === 0) state = 0x9e3779b9;
  const nextRand = () => {
    state = (state + 0x6d2b79f5) >>> 0;
    let t = Math.imul(state ^ (state >>> 15), 1 | state);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };

  // Sattolo's algorithm produces a single-cycle derangement (no fixed points!)
  const perm = Array.from({ length: count }, (_, i) => i);
  for (let i = count - 1; i > 0; i -= 1) {
    const j = Math.floor(nextRand() * i); // strictly 0 <= j < i
    const tmp = perm[i]!;
    perm[i] = perm[j]!;
    perm[j] = tmp;
  }
  return perm;
}

export function formatCandidatePromptLines(
  candidates: readonly AxCandidateItem[],
): string {
  return candidates
    .map((c, idx) => {
      const slot = idx + 1;
      const el = c.element;
      const [x, y, w, h] = el.bounds;
      const cx = Math.round(x + w / 2);
      const cy = Math.round(y + h / 2);
      const parts = [`#${slot}`, el.role];
      if (el.name.trim().length > 0) {
        parts.push(JSON.stringify(el.name.trim().slice(0, 72)));
      }
      if (el.value && el.value.trim().length > 0) {
        parts.push(`val=${JSON.stringify(el.value.trim().slice(0, 48))}`);
      }
      if (el.is_selectable_row) {
        parts.push("(row)");
      }
      if (c.rowContext) {
        parts.push(`row=${JSON.stringify(c.rowContext.slice(0, 80))}`);
      }
      if (c.cardContext) {
        parts.push(`section=${JSON.stringify(c.cardContext.slice(0, 64))}`);
      }
      parts.push(`@${cx},${cy}`);
      return parts.join(" ");
    })
    .join("\n");
}

function buildActionLineForElement(el: AxElementEntry): {
  readonly commandLine: string;
  readonly summary: string;
} {
  const label = (el.name || el.value || el.role).trim().slice(0, 64);
  if (el.is_selectable_row && el.actions.includes("AXSelect")) {
    return {
      commandLine: `select #${el.n}`,
      summary: `Selected ${label}`,
    };
  }
  if (
    el.actions.includes("AXPress") &&
    (el.role === "AXButton" ||
      el.role === "AXLink" ||
      el.role === "AXMenuItem" ||
      el.role === "AXCheckBox" ||
      el.role === "AXRadioButton" ||
      el.role === "AXTab" ||
      el.role === "AXPopUpButton" ||
      el.role === "AXDisclosureTriangle")
  ) {
    return {
      commandLine: `press #${el.n}`,
      summary: `Clicked ${label}`,
    };
  }
  return {
    commandLine: `click #${el.n} left`,
    summary: `Clicked ${label}`,
  };
}

const LOGPROB_CANDIDATE_SYSTEM_PROMPT =
  "You select a single macOS UI accessibility control for the user's request from the numbered current-frame candidate table. Reply with ONLY the bare candidate number (1..51) or none if no listed control matches or the request is ambiguous. Output one token only, never prose or confidence.";

const CONSTRAINED_CANDIDATE_SYSTEM_PROMPT =
  "You select a single macOS UI accessibility control for the user's request from the numbered current-frame candidate table. Reply with ONLY one token: #1 through #51, or none if no listed control matches or the request is ambiguous. Never output prose, JSON, or confidence numbers.";

export class AXCandidateSelector {
  readonly #candidateThreshold: number;
  readonly #routeThreshold: number;
  readonly #alwaysVerifyShuffle: boolean;
  readonly #ambiguousPolicy: "ask" | "visual_fallback";
  readonly #nowMs: () => number;

  readonly #statsByMode: {
    readonly logprob_batch: AxCandidateModeStats;
    readonly constrained_index: AxCandidateModeStats;
  } = {
    logprob_batch: createEmptyModeStats(),
    constrained_index: createEmptyModeStats(),
  };
  #shadowEvaluations = 0;
  #shadowHits = 0;
  readonly #recentShadowRecords: AxCandidateShadowRecord[] = [];

  constructor(config: AxCandidateSelectorConfig = {}) {
    this.#candidateThreshold =
      config.candidateThreshold ?? SKYFALL_CANDIDATE_LOGPROB_THRESHOLD;
    this.#routeThreshold =
      config.routeThreshold ?? SKYFALL_ROUTE_LOGPROB_THRESHOLD;
    this.#alwaysVerifyShuffle = config.alwaysVerifyShuffle ?? false;
    this.#ambiguousPolicy = config.ambiguousPolicy ?? "visual_fallback";
    this.#nowMs = config.nowMs ?? (() => performance.now());
  }

  get ambiguousPolicy(): "ask" | "visual_fallback" {
    return this.#ambiguousPolicy;
  }

  get routeThreshold(): number {
    return this.#routeThreshold;
  }

  evaluateRouteLogprobs(
    logprobsByTarget: Readonly<Record<string, number>>,
  ): ReturnType<typeof scoreSkyfallRouteLogprobs> {
    return scoreSkyfallRouteLogprobs(logprobsByTarget, this.#routeThreshold);
  }

  getMetricsSnapshot(): AxCandidateSelectorMetricsSnapshot {
    return {
      byMode: {
        logprob_batch: { ...this.#statsByMode.logprob_batch },
        constrained_index: { ...this.#statsByMode.constrained_index },
      },
      shadowEvaluations: this.#shadowEvaluations,
      shadowHits: this.#shadowHits,
      recentShadowRecords: [...this.#recentShadowRecords],
    };
  }

  resetMetrics(): void {
    Object.assign(this.#statsByMode.logprob_batch, createEmptyModeStats());
    Object.assign(this.#statsByMode.constrained_index, createEmptyModeStats());
    this.#shadowEvaluations = 0;
    this.#shadowHits = 0;
    this.#recentShadowRecords.length = 0;
  }

  recordPreDispatchInvalidation(
    modelMode: AxCandidateSelectionModelMode,
    reason: AxCandidateBindingVerification["reason"],
  ): void {
    const bucket = this.#statsByMode[modelMode];
    if (reason === "window_changed" || reason === "display_changed") {
      bucket.windowMismatchCount += 1;
    } else {
      bucket.staleInvalidatedCount += 1;
    }
  }

  recordShadowComparison(
    result: AxCandidateSelectionResult,
    candidateHit: boolean,
    actualElementN?: number,
  ): void {
    this.#shadowEvaluations += 1;
    if (candidateHit) this.#shadowHits += 1;
    this.#recentShadowRecords.push({
      modelMode: result.modelMode,
      status: result.status,
      selectedElementN: result.selectedElement?.n,
      actualElementN,
      candidateHit,
      overheadMs: result.overheadMs,
      orderShuffleConsistent: result.orderShuffleConsistent,
      frameSeq: result.table?.binding.frameSeq ?? 0,
    });
    if (this.#recentShadowRecords.length > 128) {
      this.#recentShadowRecords.shift();
    }
  }

  resolveModelMode(adapter: ModelAdapter): AxCandidateSelectionModelMode {
    const caps = resolveModelCapabilities(adapter);
    return caps.supportsCandidateLogprobs
      ? "logprob_batch"
      : "constrained_index";
  }

  async select(options: {
    readonly userText: string;
    readonly mode: SkydiveMode;
    readonly frameMeta: MediaFrameMetaData | undefined;
    readonly axElements: AxElementsData | undefined;
    readonly adapter: ModelAdapter;
    readonly signal?: AbortSignal;
    readonly alwaysVerifyShuffle?: boolean;
    readonly onUsage?: (usage: ModelTurnUsage) => void;
  }): Promise<AxCandidateSelectionResult> {
    const startedAt = this.#nowMs();
    const modelMode = this.resolveModelMode(options.adapter);
    const stats = this.#statsByMode[modelMode];
    stats.evaluations += 1;

    const finalize = (
      partial: Omit<AxCandidateSelectionResult, "modelMode" | "overheadMs">,
    ): AxCandidateSelectionResult => {
      const overheadMs = Math.max(0, this.#nowMs() - startedAt);
      stats.totalOverheadMs += overheadMs;
      return {
        ...partial,
        modelMode,
        overheadMs,
      };
    };

    if (
      options.mode === "guide" ||
      isPureNonControlSelectionPrompt(options.userText)
    ) {
      return finalize({
        status: "route_bypass",
        orderShuffleTested: false,
        twinDisambiguated: false,
        rejectedSelfReportedConfidence: false,
      });
    }

    const table = buildAxCandidateTable({
      userText: options.userText,
      frameMeta: options.frameMeta,
      axElements: options.axElements,
    });
    if (!table || table.candidates.length === 0) {
      return finalize({
        status: "no_candidates",
        orderShuffleTested: false,
        twinDisambiguated: false,
        rejectedSelfReportedConfidence: false,
        table,
      });
    }

    try {
      if (modelMode === "logprob_batch") {
        const queryOrdered = async (
          orderedCandidates: readonly AxCandidateItem[],
        ) => {
          const targets = [
            ...orderedCandidates.map((_, i) => String(i + 1)),
            "none",
          ];
          const prompt = [
            `Frontmost bundle: ${table.binding.frontmostBundleId} (frame_seq=${table.binding.frameSeq})`,
            "Candidates:",
            formatCandidatePromptLines(orderedCandidates),
            "none (no matching control / ambiguous)",
            `Request: ${options.userText.trim()}`,
          ].join("\n");
          const scoreRes = await options.adapter.scoreCandidateLogprobs!(
            {
              systemPrompt: LOGPROB_CANDIDATE_SYSTEM_PROMPT,
              userPrompt: prompt,
              candidateTargets: targets,
              purpose: "ax_candidate",
              onUsage: options.onUsage,
            },
            options.signal,
          );
          const rejectedSelfConf = Boolean(
            scoreRes.rawTopToken &&
            /\b(?:confidence|prob|probability)\b/i.test(scoreRes.rawTopToken),
          );
          const softmax = computeLogprobSoftmax(
            scoreRes.logprobsByTarget,
            targets,
          );
          return { softmax, rejectedSelfConf };
        };

        const primary = await queryOrdered(table.candidates);
        if (primary.rejectedSelfConf) {
          stats.rejectedSelfConfidenceCount += 1;
        }
        if (!primary.softmax.valid || !primary.softmax.bestTarget) {
          stats.belowThresholdCount += 1;
          return finalize({
            status: "below_threshold",
            probability: 0,
            orderShuffleTested: false,
            twinDisambiguated: false,
            rejectedSelfReportedConfidence: primary.rejectedSelfConf,
            table,
          });
        }

        if (primary.softmax.bestTarget === "none") {
          stats.noneCount += 1;
          return finalize({
            status: "none",
            probability: primary.softmax.bestProbability,
            orderShuffleTested: false,
            twinDisambiguated: false,
            rejectedSelfReportedConfidence: primary.rejectedSelfConf,
            table,
          });
        }

        if (primary.softmax.bestProbability < this.#candidateThreshold) {
          stats.belowThresholdCount += 1;
          return finalize({
            status: "below_threshold",
            probability: primary.softmax.bestProbability,
            orderShuffleTested: false,
            twinDisambiguated: false,
            rejectedSelfReportedConfidence: primary.rejectedSelfConf,
            table,
          });
        }

        const primaryIdx = Number(primary.softmax.bestTarget) - 1;
        const primaryItem = table.candidates[primaryIdx];
        if (!primaryItem) {
          stats.belowThresholdCount += 1;
          return finalize({
            status: "below_threshold",
            probability: primary.softmax.bestProbability,
            orderShuffleTested: false,
            twinDisambiguated: false,
            rejectedSelfReportedConfidence: primary.rejectedSelfConf,
            table,
          });
        }

        const shouldTestShuffle =
          table.candidates.length >= 2 &&
          (options.alwaysVerifyShuffle === true ||
            this.#alwaysVerifyShuffle ||
            table.hasDuplicateLabels ||
            primary.softmax.secondProbability >= 0.05);

        let orderShuffleTested = false;
        let orderShuffleConsistent: boolean | undefined;
        if (shouldTestShuffle) {
          orderShuffleTested = true;
          stats.shuffleTestedCount += 1;
          const perm = deterministicCandidatePermutation(
            table.candidates.length,
            `${table.binding.axFingerprint}|${options.userText}`,
          );
          const shuffledCandidates = perm.map((idx) => table.candidates[idx]!);
          const shuffled = await queryOrdered(shuffledCandidates);
          if (
            !shuffled.softmax.valid ||
            !shuffled.softmax.bestTarget ||
            shuffled.softmax.bestTarget === "none" ||
            shuffled.softmax.bestProbability < this.#candidateThreshold
          ) {
            orderShuffleConsistent = false;
          } else {
            const shufPos = Number(shuffled.softmax.bestTarget) - 1;
            const origIdx = perm[shufPos];
            const shufItem =
              origIdx !== undefined ? table.candidates[origIdx] : undefined;
            orderShuffleConsistent =
              shufItem?.element.n === primaryItem.element.n;
          }
          if (orderShuffleConsistent) {
            stats.shuffleConsistentCount += 1;
          } else {
            stats.shuffleInconsistentCount += 1;
            stats.ambiguousCount += 1;
            return finalize({
              status: "ambiguous",
              probability: primary.softmax.bestProbability,
              orderShuffleTested: true,
              orderShuffleConsistent: false,
              twinDisambiguated: false,
              rejectedSelfReportedConfidence: primary.rejectedSelfConf,
              table,
            });
          }
        }

        const twin = settleTwinCandidate(primaryItem, table, options.userText);
        if (twin.status === "ambiguous") {
          stats.ambiguousCount += 1;
          return finalize({
            status: "ambiguous",
            probability: primary.softmax.bestProbability,
            orderShuffleTested,
            orderShuffleConsistent,
            twinDisambiguated: false,
            rejectedSelfReportedConfidence: primary.rejectedSelfConf,
            table,
          });
        }

        const chosen = twin.candidate;
        const action = buildActionLineForElement(chosen.element);
        stats.selectedCount += 1;
        return finalize({
          status: "selected",
          selectedSlot: chosen.slot,
          selectedElement: chosen.element,
          commandLine: action.commandLine,
          summary: action.summary,
          probability: primary.softmax.bestProbability,
          orderShuffleTested,
          orderShuffleConsistent,
          twinDisambiguated: twin.twinDisambiguated,
          rejectedSelfReportedConfidence: primary.rejectedSelfConf,
          table,
        });
      }

      // Mode B: constrained_index (`#1..#K` or `none`, zero prose confidence)
      const queryConstrained = async (
        orderedCandidates: readonly AxCandidateItem[],
      ) => {
        const allowedTokens = [
          ...orderedCandidates.map((_, i) => `#${i + 1}`),
          "none",
        ];
        const prompt = [
          `Frontmost bundle: ${table.binding.frontmostBundleId} (frame_seq=${table.binding.frameSeq})`,
          "Candidates:",
          formatCandidatePromptLines(orderedCandidates),
          "none (no matching control / ambiguous)",
          `Allowed reply tokens: ${allowedTokens.join(", ")}`,
          `Request: ${options.userText.trim()}`,
        ].join("\n");

        if (typeof options.adapter.selectConstrainedCandidate === "function") {
          return options.adapter.selectConstrainedCandidate(
            {
              systemPrompt: CONSTRAINED_CANDIDATE_SYSTEM_PROMPT,
              userPrompt: prompt,
              allowedTokens,
              onUsage: options.onUsage,
            },
            options.signal,
          );
        }

        let rawText = "";
        for await (const chunk of options.adapter.planStream(
          {
            turnId: `ax-cand-${table.binding.frameSeq}`,
            purpose: "voice_intent",
            userText: prompt,
            mode: "dry-run",
            coordinateSpace: "pixels",
            requiresVision: false,
            systemPrompt: CONSTRAINED_CANDIDATE_SYSTEM_PROMPT,
            maxOutputTokens: 16,
            enableThinking: false,
            onUsage: options.onUsage,
          },
          options.signal,
        )) {
          rawText += chunk;
          if (rawText.length > 64) break;
        }
        const parsed = parseConstrainedCandidateToken(rawText, allowedTokens);
        return {
          selectedToken: parsed.selectedToken,
          rawText,
          rejectedSelfReportedConfidence: parsed.rejectedSelfReportedConfidence,
        };
      };

      const primary = await queryConstrained(table.candidates);
      const rejectedSelfConf = Boolean(primary.rejectedSelfReportedConfidence);
      if (rejectedSelfConf) {
        stats.rejectedSelfConfidenceCount += 1;
      }
      if (!primary.selectedToken || primary.selectedToken === "none") {
        stats.noneCount += 1;
        return finalize({
          status: "none",
          orderShuffleTested: false,
          twinDisambiguated: false,
          rejectedSelfReportedConfidence: rejectedSelfConf,
          table,
        });
      }

      const slotNum = Number(primary.selectedToken.slice(1));
      const primaryItem = table.candidates[slotNum - 1];
      if (!primaryItem) {
        stats.noneCount += 1;
        return finalize({
          status: "none",
          orderShuffleTested: false,
          twinDisambiguated: false,
          rejectedSelfReportedConfidence: rejectedSelfConf,
          table,
        });
      }

      const shouldTestShuffle =
        table.candidates.length >= 2 &&
        (options.alwaysVerifyShuffle === true ||
          this.#alwaysVerifyShuffle ||
          table.hasDuplicateLabels);

      let orderShuffleTested = false;
      let orderShuffleConsistent: boolean | undefined;
      if (shouldTestShuffle) {
        orderShuffleTested = true;
        stats.shuffleTestedCount += 1;
        const perm = deterministicCandidatePermutation(
          table.candidates.length,
          `${table.binding.axFingerprint}|${options.userText}`,
        );
        const shuffledCandidates = perm.map((idx) => table.candidates[idx]!);
        const shuffled = await queryConstrained(shuffledCandidates);
        if (!shuffled.selectedToken || shuffled.selectedToken === "none") {
          orderShuffleConsistent = false;
        } else {
          const shufPos = Number(shuffled.selectedToken.slice(1)) - 1;
          const origIdx = perm[shufPos];
          const shufItem =
            origIdx !== undefined ? table.candidates[origIdx] : undefined;
          orderShuffleConsistent =
            shufItem?.element.n === primaryItem.element.n;
        }
        if (orderShuffleConsistent) {
          stats.shuffleConsistentCount += 1;
        } else {
          stats.shuffleInconsistentCount += 1;
          stats.ambiguousCount += 1;
          return finalize({
            status: "ambiguous",
            orderShuffleTested: true,
            orderShuffleConsistent: false,
            twinDisambiguated: false,
            rejectedSelfReportedConfidence: rejectedSelfConf,
            table,
          });
        }
      }

      const twin = settleTwinCandidate(primaryItem, table, options.userText);
      if (twin.status === "ambiguous") {
        stats.ambiguousCount += 1;
        return finalize({
          status: "ambiguous",
          orderShuffleTested,
          orderShuffleConsistent,
          twinDisambiguated: false,
          rejectedSelfReportedConfidence: rejectedSelfConf,
          table,
        });
      }

      const chosen = twin.candidate;
      const action = buildActionLineForElement(chosen.element);
      stats.selectedCount += 1;
      return finalize({
        status: "selected",
        selectedSlot: chosen.slot,
        selectedElement: chosen.element,
        commandLine: action.commandLine,
        summary: action.summary,
        orderShuffleTested,
        orderShuffleConsistent,
        twinDisambiguated: twin.twinDisambiguated,
        rejectedSelfReportedConfidence: rejectedSelfConf,
        table,
      });
    } catch {
      return finalize({
        status: "error",
        orderShuffleTested: false,
        twinDisambiguated: false,
        rejectedSelfReportedConfidence: false,
        table,
      });
    }
  }
}
