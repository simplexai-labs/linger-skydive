import {
  isInActiveImage,
  isPressTarget,
  type ResolvedCoordinateSpace,
} from "../display/composition.js";
import type {
  AxElementEntry,
  AxElementsData,
  MediaFrameMetaData,
  SkydiveMode,
} from "../protocol/types.js";
import {
  isAlwaysConfirmShortcut,
  isHighRiskActionElement,
} from "../safety/safety-gate.js";

export interface Tier0Resolution {
  readonly lines: readonly string[];
  readonly summary: string;
  readonly source: "tier0_ax" | "tier0_ocr";
  readonly singleAction: true;
}

export interface Tier0ResolveInput {
  readonly userText: string;
  readonly mode: SkydiveMode;
  readonly coordinateSpace: ResolvedCoordinateSpace;
  readonly frameMeta: MediaFrameMetaData | undefined;
  readonly axElements: AxElementsData | undefined;
  readonly isElementRiskyInMemory?: (
    el: AxElementEntry,
    bundleId?: string,
  ) => boolean;
}

const POLITE_PREFIX_RE =
  /^(?:(?:hey\s+skydive|skydive|please|can\s+you|could\s+you|would\s+you)\s+)+/i;

const MULTI_STEP_RE = /\b(?:and|then|after|before|until)\b|[\r\n;]/i;

const TIER0_ACTING_RE =
  /^(?:click|tap|press|hit|select)\s+(?:on\s+)?(?:the\s+)?(?:"([^"\r\n]+)"|'([^'\r\n]+)'|([^\r\n]+?))(?:\s+(?:button|tab|link|item))?\.?$/i;

const TIER0_GUIDE_RE =
  /^(circle|point(?:\s+at|\s+to)?|highlight|box)\s+(?:the\s+)?(?:"([^"\r\n]+)"|'([^'\r\n]+)'|([^\r\n]+?))(?:\s+(?:button|tab|link|item))?\.?$/i;

function normalizeLabel(raw: string): string {
  return raw
    .replace(/[\u200B-\u200D\uFEFF]/g, "")
    .replace(/\s+/g, " ")
    .trim()
    .toLowerCase();
}

function projectCenterToSpace(
  bounds: readonly [number, number, number, number],
  frameMeta: MediaFrameMetaData,
  space: ResolvedCoordinateSpace,
): readonly [number, number] {
  const [rx, ry, rw, rh] = frameMeta.active_display_rect;
  const safeW = Math.max(1, rw);
  const safeH = Math.max(1, rh);
  const cx = bounds[0] + bounds[2] / 2;
  const cy = bounds[1] + bounds[3] / 2;
  const nx = Math.max(0, Math.min(1, (cx - rx) / safeW));
  const ny = Math.max(0, Math.min(1, (cy - ry) / safeH));
  if (space === "norm1000") {
    return [Math.round(nx * 1000), Math.round(ny * 1000)];
  }
  return [
    Math.min(
      Math.max(0, frameMeta.width - 1),
      Math.round(nx * frameMeta.width),
    ),
    Math.min(
      Math.max(0, frameMeta.height - 1),
      Math.round(ny * frameMeta.height),
    ),
  ];
}

/**
 * Strict P0.6 structural low-risk gate for Tier-0 acting commands:
 * rejects default/cancel buttons, dialog/sheet controls, destructive shortcuts,
 * high-risk labels, and risky-label memory entries so they escalate to Tier-1
 * for full model-based structured risk scoring (critical for localized UI).
 */
export function isStructurallyLowRiskForTier0(
  el: AxElementEntry,
  bundleId?: string,
  isElementRiskyInMemory?: (el: AxElementEntry, bundleId?: string) => boolean,
): boolean {
  if (el.enabled === false) return false;
  if (el.role.trim().toLowerCase() === "axsecuretextfield") return false;
  if (el.is_default === true) return false;
  if (el.is_cancel === true) return false;
  if (el.in_dialog === true) return false;
  if (el.shortcut && isAlwaysConfirmShortcut(el.shortcut)) return false;
  if (isHighRiskActionElement(el) !== undefined) return false;
  if (isElementRiskyInMemory?.(el, bundleId)) return false;
  return true;
}

/**
 * Tier-0 on-device ExactLabel + Vision OCR resolver (~0 LLM tokens).
 * Only fires on unambiguous, unique visible targets and strictly enforces
 * P0.6 structural low-risk gating before any acting command.
 */
export function resolveTier0Command(
  input: Tier0ResolveInput,
): Tier0Resolution | undefined {
  const { frameMeta, axElements } = input;
  if (!frameMeta) return undefined;

  const trimmed = input.userText.trim();
  if (trimmed.length === 0 || trimmed.length > 160) return undefined;
  if (MULTI_STEP_RE.test(trimmed)) return undefined;

  const stripped = trimmed.replace(POLITE_PREFIX_RE, "").trim();
  if (stripped.length === 0) return undefined;

  const guideMatch = TIER0_GUIDE_RE.exec(stripped);
  if (guideMatch) {
    const rawVerb = guideMatch[1]!.toLowerCase();
    const rawTarget = (
      guideMatch[2] ??
      guideMatch[3] ??
      guideMatch[4] ??
      ""
    ).trim();
    const targetNorm = normalizeLabel(rawTarget);
    if (!targetNorm) return undefined;

    const guideVerb = rawVerb.startsWith("point")
      ? "point"
      : rawVerb === "box" || rawVerb === "highlight"
        ? "highlight"
        : "circle";

    if (axElements && axElements.elements.length > 0) {
      const matches = axElements.elements.filter(
        (el) =>
          el.enabled !== false &&
          isInActiveImage(el, frameMeta) &&
          normalizeLabel(el.name) === targetNorm,
      );
      if (matches.length === 1) {
        const target = matches[0]!;
        const labelJson = JSON.stringify(target.name || rawTarget);
        const line =
          guideVerb === "point"
            ? `point #${target.n} ${labelJson}`
            : guideVerb === "highlight"
              ? `box #${target.n} ${labelJson}`
              : `circle #${target.n} ${labelJson}`;
        return {
          lines: [line, `done ${JSON.stringify(`Highlighted ${rawTarget}`)}`],
          summary: `Highlighted ${rawTarget}`,
          source: "tier0_ax",
          singleAction: true,
        };
      }
    }

    const ocrMatches = (frameMeta.visual_labels ?? []).filter(
      (label) => normalizeLabel(label.text) === targetNorm,
    );
    if (ocrMatches.length === 1) {
      const hit = ocrMatches[0]!;
      const [sx, sy] = projectCenterToSpace(
        hit.bounds,
        frameMeta,
        input.coordinateSpace,
      );
      const labelJson = JSON.stringify(hit.text);
      const line =
        guideVerb === "point"
          ? `point ${sx} ${sy} ${labelJson}`
          : `circle ${sx} ${sy} 28 ${labelJson}`;
      return {
        lines: [line, `done ${JSON.stringify(`Highlighted ${hit.text}`)}`],
        summary: `Highlighted ${hit.text}`,
        source: "tier0_ocr",
        singleAction: true,
      };
    }
    return undefined;
  }

  if (input.mode === "guide") return undefined;

  const actMatch = TIER0_ACTING_RE.exec(stripped);
  if (!actMatch) return undefined;

  const rawTarget = (actMatch[1] ?? actMatch[2] ?? actMatch[3] ?? "").trim();
  const targetNorm = normalizeLabel(rawTarget);
  if (!targetNorm) return undefined;

  const bundleId =
    axElements?.target_bundle_id ?? frameMeta.frontmost_bundle_id;

  // 1. Exact unique AX control match (preferred).
  if (axElements && axElements.elements.length > 0) {
    const matches = axElements.elements.filter(
      (el) =>
        el.enabled !== false &&
        isPressTarget(el) &&
        isInActiveImage(el, frameMeta) &&
        normalizeLabel(el.name) === targetNorm,
    );
    if (matches.length === 1) {
      const target = matches[0]!;
      if (
        !isStructurallyLowRiskForTier0(
          target,
          bundleId,
          input.isElementRiskyInMemory,
        )
      ) {
        // Escalate to Tier-1 for full structured model risk check (P0.6).
        return undefined;
      }
      const line = target.actions.includes("AXPress")
        ? `press #${target.n}`
        : `click #${target.n} left`;
      return {
        lines: [line, `done ${JSON.stringify(`Clicked ${target.name}`)}`],
        summary: `Clicked ${target.name}`,
        source: "tier0_ax",
        singleAction: true,
      };
    }
    if (matches.length > 1) {
      // Ambiguous target: escalate to Tier-1 VLM.
      return undefined;
    }
  }

  // 2. Vision OCR match ONLY when Swift pre-verified `ax_actionable === true`
  // (hit-tested inside target PID and masked against our own overlays per P0.1/P0.6).
  const ocrMatches = (frameMeta.visual_labels ?? []).filter(
    (label) =>
      label.ax_actionable === true && normalizeLabel(label.text) === targetNorm,
  );
  if (ocrMatches.length === 1) {
    const hit = ocrMatches[0]!;
    const cx = hit.bounds[0] + hit.bounds[2] / 2;
    const cy = hit.bounds[1] + hit.bounds[3] / 2;
    // Also reject if any overlapping AX element fails the structural low-risk check.
    if (axElements) {
      for (const el of axElements.elements) {
        const [ex, ey, ew, eh] = el.bounds;
        if (cx >= ex && cx <= ex + ew && cy >= ey && cy <= ey + eh) {
          if (
            !isStructurallyLowRiskForTier0(
              el,
              bundleId,
              input.isElementRiskyInMemory,
            )
          ) {
            return undefined;
          }
        }
      }
    }
    // Reject English high-risk wording on OCR-only hits as well.
    if (
      isHighRiskActionElement({
        n: 0,
        role: "AXButton",
        name: hit.text,
        bounds: hit.bounds,
        actions: ["AXPress"],
      }) !== undefined
    ) {
      return undefined;
    }
    const [sx, sy] = projectCenterToSpace(
      hit.bounds,
      frameMeta,
      input.coordinateSpace,
    );
    return {
      lines: [
        `click ${sx} ${sy} left`,
        `done ${JSON.stringify(`Clicked ${hit.text}`)}`,
      ],
      summary: `Clicked ${hit.text}`,
      source: "tier0_ocr",
      singleAction: true,
    };
  }

  return undefined;
}
