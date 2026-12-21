import {
  projectActivePoint,
  isInActiveImage,
  isPressTarget,
  type ResolvedCoordinateSpace,
} from "../display/composition.js";
import {
  isSecureTextRole,
  type AxElementEntry,
  type AxElementsData,
  type MediaFrameMetaData,
  type SkydiveMode,
} from "../protocol/types.js";
import {
  isAlwaysConfirmShortcut,
  isHighRiskActionElement,
  isSensitiveOperation,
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

// Parse the command envelope, never a count inside the named control. A
// second clause may only reiterate the one-click limit, not add a task.
const ZH_CLICK =
  /^(?:\u8bf7\s*)?(?:\u5e2e\u6211\s*)?(?:\u53ea|\u4ec5)?\s*(\u5355\u51fb|\u70b9\u51fb|\u70b9|\u6309)\s*/u;
const ZH_ONCE_BEFORE = /^[1\u4e00]\s*[\u6b21\u4e0b]\s*/u;
// Do not split the last digit off a multi-digit click count.
const ZH_ONCE_AFTER =
  /(?<![\d\u96f6\u4e00\u4e8c\u4e24\u4e09\u56db\u4e94\u516d\u4e03\u516b\u4e5d\u5341\u767e\u5343])(?:\u53ea|\u4ec5)?\s*[1\u4e00]\s*[\u6b21\u4e0b](?:\u5373\u53ef)?$/u;
const ZH_REMINDER =
  /^(?:\u8bf7\s*)?(?:(?:\u53ea|\u4ec5|\u5c31)?\s*(?:\u70b9\u51fb?|\u5355\u51fb|\u6309)?\s*[1\u4e00]\s*[\u6b21\u4e0b](?:\u5373\u53ef)?|(?:\u4e0d\u8981|\u522b)(?:\u91cd\u590d(?:\u70b9\u51fb?|\u64cd\u4f5c)?|\u518d\u6b21?\u70b9\u51fb?))$/u;
const ZH_QUOTED =
  /^(?:\u201c([^\u201d]+)\u201d|\u300c([^\u300d]+)\u300d|\u300e([^\u300f]+)\u300f|\u2018([^\u2019]+)\u2019|"([^"]+)"|'([^']+)')(?:\s*\u6309\u94ae)?$/u;

function chineseClickTarget(text: string): string | undefined {
  const verb = ZH_CLICK.exec(text);
  if (!verb) return;
  const parts = text
    .slice(verb[0].length)
    .replace(/[\u3002\uff01!.]$/u, "")
    .split(/[\uff0c,\u3002]/u);
  const reminder = parts[1]?.trim();
  if (
    parts.length > 2 ||
    (reminder !== undefined && !ZH_REMINDER.test(reminder))
  )
    return;
  const body = parts[0]!.trim();
  const before = ZH_ONCE_BEFORE.exec(body);
  const after = ZH_ONCE_AFTER.exec(body);
  if (before && after) return;
  if (
    !before &&
    !after &&
    !reminder &&
    verb[1] !== "\u5355\u51fb" &&
    verb[1] !== "\u70b9\u51fb"
  )
    return;
  const name = body.slice(before?.[0].length ?? 0, after?.index).trim();
  const quoted = ZH_QUOTED.exec(name);
  const label = quoted ? quoted.slice(1).find(Boolean)?.trim() : name;
  if (
    !label ||
    /[\u201c\u201d\u300c\u300d\u300e\u300f\u2018\u2019"']/u.test(label) ||
    isSensitiveOperation(label)
  )
    return;
  if (
    !quoted &&
    (!/^[\p{L}\p{N}][\p{L}\p{N} _-]*$/u.test(label) ||
      /\u4e0d\u8981|\u7981\u6b62|\u8bf7\u52ff|\u522b\u70b9|\u7136\u540e|\u63a5\u7740|\u5e76|\u518d|\u6216|\u4ee5\u53ca|\u548c|\u70b9\u51fb|\u5355\u51fb|\u53cc\u51fb|\u91cd\u590d/u.test(
        label,
      ) ||
      /\u4efb\u610f|\u968f\u4fbf|\u90a3\u4e2a|\u8fd9\u4e2a|\u8fd9\u91cc|\u90a3\u91cc|\u7b2c.+\u4e2a|[\d\u96f6\u4e00\u4e8c\u4e24\u4e09\u56db\u4e94\u516d\u4e03\u516b\u4e5d\u5341\u767e\u5343\u51e0\u591a]\s*[\u6b21\u4e0b]/u.test(
        label,
      ) ||
      /^(?:\u5b83|\u6309\u94ae|\u94fe\u63a5|\u9009\u9879|\u76ee\u6807)$/u.test(
        label,
      ))
  )
    return;
  return label;
}

function normalizeLabel(raw: string): string {
  return raw
    .replace(/[\u200B-\u200D\uFEFF]/g, "")
    .replace(/\s+/g, " ")
    .trim()
    .toLowerCase();
}

function containsCenter(
  outer: AxElementEntry["bounds"],
  inner: AxElementEntry["bounds"],
) {
  const [x, y, width, height] = outer;
  const cx = inner[0] + inner[2] / 2;
  const cy = inner[1] + inner[3] / 2;
  return cx >= x && cx <= x + width && cy >= y && cy <= y + height;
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
  return projectActivePoint(frameMeta, nx, ny, space);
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
  if (isSecureTextRole(el.role)) return false;
  if (el.is_default === true) return false;
  if (el.is_cancel === true) return false;
  if (el.in_dialog === true) return false;
  if (el.shortcut && isAlwaysConfirmShortcut(el.shortcut)) return false;
  if (isHighRiskActionElement(el) !== undefined) return false;
  if (isElementRiskyInMemory?.(el, bundleId)) return false;
  return true;
}

/**
 * A pre-submit match only selects the local path. Resolve the same request
 * against the planner's final observation, including all risk checks. Never
 * reuse an index or a projected coordinate from the preview.
 */
export function prepareTier0Command(input: Tier0ResolveInput) {
  const initial = resolveTier0Command(input);
  const preview = input.frameMeta;
  if (!initial || !preview) return;
  return (frameMeta?: MediaFrameMetaData, axElements?: AxElementsData) => {
    if (
      !frameMeta ||
      frameMeta.display_id !== preview.display_id ||
      frameMeta.frame_gen !== preview.frame_gen ||
      frameMeta.capture_pid !== preview.capture_pid ||
      frameMeta.frontmost_bundle_id !== preview.frontmost_bundle_id ||
      (input.axElements &&
        (axElements?.target_pid !== input.axElements.target_pid ||
          axElements.target_bundle_id !== input.axElements.target_bundle_id)) ||
      (axElements && axElements.frame_seq !== frameMeta.seq)
    )
      return;
    const current = resolveTier0Command({ ...input, frameMeta, axElements });
    // Losing a previously verified control must not downgrade it to an
    // unbound coordinate, even when its name remains visible.
    if (initial.source === "tier0_ax" && current?.source !== "tier0_ax") return;
    return current?.lines;
  };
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
      (label) =>
        isInActiveImage(label, frameMeta) &&
        normalizeLabel(label.text) === targetNorm,
    );
    if (ocrMatches.length === 1) {
      const hit = ocrMatches[0]!;
      const [sx, sy] = projectCenterToSpace(
        hit.bounds,
        frameMeta,
        input.coordinateSpace,
      );
      const labelJson = JSON.stringify(hit.text);
      let line = `point ${sx} ${sy} ${labelJson}`;
      if (guideVerb !== "point") {
        const [x, y, w, h] = hit.bounds;
        const [left, top, width, height] = frameMeta.active_display_rect;
        const corner = (px: number, py: number) =>
          projectActivePoint(
            frameMeta,
            (px - left) / width,
            (py - top) / height,
            input.coordinateSpace,
          );
        const [x1, y1] = corner(x, y);
        const [x2, y2] = corner(x + w, y + h);
        if (x1 >= x2 || y1 >= y2) return undefined;
        line =
          guideVerb === "highlight"
            ? `box ${x1} ${y1} ${x2 - x1} ${y2 - y1} ${labelJson}`
            : `circle ${x1} ${y1} ${x2} ${y2} ${labelJson}`;
      }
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
  const rawTarget = actMatch
    ? (actMatch[1] ?? actMatch[2] ?? actMatch[3] ?? "").trim()
    : chineseClickTarget(stripped);
  if (!rawTarget || isSensitiveOperation(rawTarget)) return undefined;
  const targetNorm = normalizeLabel(rawTarget);
  if (!targetNorm) return undefined;

  const bundleId =
    axElements?.target_bundle_id ?? frameMeta.frontmost_bundle_id;

  // For a Chinese click, resolve ambiguity before filtering out disabled
  // or unverified labels. AX and OCR on the same button are one target.
  const chinese = !actMatch;
  const ocrMatches = (frameMeta.visual_labels ?? []).filter(
    (label) =>
      (chinese || label.ax_actionable === true) &&
      isInActiveImage(label, frameMeta) &&
      normalizeLabel(label.text) === targetNorm,
  );
  if (chinese && ocrMatches.length > 1) return;
  const hasRiskyOverlap = (bounds: AxElementEntry["bounds"]) =>
    frameMeta.visual_labels?.some(
      (label) =>
        containsCenter(label.bounds, bounds) &&
        isSensitiveOperation(label.text),
    ) ||
    axElements?.elements.some(
      (el) =>
        containsCenter(el.bounds, bounds) &&
        isHighRiskActionElement(el) !== undefined,
    );

  // 1. Exact unique AX control match (preferred).
  if (axElements && axElements.elements.length > 0) {
    const matches = axElements.elements.filter(
      (el) =>
        (chinese || el.enabled !== false) &&
        isPressTarget(el) &&
        isInActiveImage(el, frameMeta) &&
        normalizeLabel(el.name) === targetNorm,
    );
    if (matches.length === 1) {
      const target = matches[0]!;
      if (hasRiskyOverlap(target.bounds)) return;
      if (
        chinese &&
        ocrMatches[0] &&
        !containsCenter(target.bounds, ocrMatches[0].bounds)
      )
        return;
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
  if (ocrMatches.length === 1 && ocrMatches[0]?.ax_actionable === true) {
    const hit = ocrMatches[0];
    if (hasRiskyOverlap(hit.bounds)) return;
    // Also reject if any overlapping AX element fails the structural low-risk check.
    if (axElements) {
      for (const el of axElements.elements) {
        if (containsCenter(el.bounds, hit.bounds)) {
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
    // Reject high-risk wording on OCR-only hits as well.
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
