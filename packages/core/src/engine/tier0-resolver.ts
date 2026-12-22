import {
  projectActivePoint,
  isInActiveImage,
  isPressTarget,
  type ResolvedCoordinateSpace,
} from "../display/composition.js";
import {
  getStrippedSecureIndices,
  isVisualLabelTarget,
} from "../protocol/codec.js";
import {
  isProtectedBundleId,
  isSecureTextRole,
  type AxElementEntry,
  type AxElementsData,
  type MediaFrameMetaData,
  type SkydiveMode,
} from "../protocol/types.js";
import {
  isAlwaysConfirmShortcut,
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

const MULTI_STEP_RE =
  /\b(?:and|or|then|after|before|until|twice|times|again|not|never|don['\u2019]t|without|unless|except)\b|[\r\n;\uff1b?\uff1f]/iu;

const TIER0_ACTING_RE =
  /^(?:click|tap|press|hit|select)\s+(?:on\s+)?(?:the\s+)?(.+?)(?:\s+(?:button|tab|link|item))?\.?$/i;

const TIER0_GUIDE_RE =
  /^(?:(?:only|just)\s+)?(circle|point(?:\s+(?:at|to|out))?|highlight|box)\s+(?:the\s+)?(.+?)(?:\s+(?:button|tab|link|item))?\.?$/i;

const ZH_GUIDE =
  /^(?:\u8bf7\s*)?(?:\u5e2e\u6211\s*)?(?:\u53ea|\u4ec5)?\s*(?:\u5728\u5c4f\u5e55\u4e0a\s*)?(\u5708\u51fa|\u5708\u8d77|\u5708\u4f4f|\u9ad8\u4eae|\u6307\u51fa|\u6846\u51fa|\u6807\u51fa)\s*(.+?)[\u3002\uff01!.]?$/u;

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
  return exactLabel(name);
}

function exactLabel(name: string): string | undefined {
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
      /^(?:it|this|that|any|the|button|link|tab|item)$/iu.test(label) ||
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
    .normalize("NFKC")
    .replace(/\p{Default_Ignorable_Code_Point}/gu, "")
    .replace(/\s+/g, " ")
    .trim()
    .toLowerCase();
}

// AppKit often exposes a caption as AXValue alone. Count it for
// uniqueness even on clicks, but never promote field values to actions.
function staticCaption(el: AxElementEntry) {
  return el.role === "AXStaticText" ? el.value?.trim() : undefined;
}

function labelMatches(el: AxElementEntry, target: string) {
  return (
    normalizeLabel(el.name) === target ||
    normalizeLabel(staticCaption(el) ?? "") === target
  );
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

function overlaps(
  [x, y, w, h]: AxElementEntry["bounds"],
  [x2, y2, w2, h2]: AxElementEntry["bounds"],
) {
  return (
    w2 > 0 && h2 > 0 && x < x2 + w2 && x2 < x + w && y < y2 + h2 && y2 < y + h
  );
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
  // A visible caption or image can sit above an actionable control.
  if (isSensitiveOperation(el.name)) return false;
  if (isElementRiskyInMemory?.(el, bundleId)) return false;
  const caption = staticCaption(el);
  if (
    caption &&
    caption !== el.name &&
    (isSensitiveOperation(caption) ||
      isElementRiskyInMemory?.({ ...el, name: caption }, bundleId))
  )
    return false;
  return true;
}

function labelRequest(input: Tier0ResolveInput) {
  const trimmed = input.userText.trim();
  if (!trimmed || trimmed.length > 160 || MULTI_STEP_RE.test(trimmed)) return;
  const stripped = trimmed.replace(POLITE_PREFIX_RE, "").trim();
  const guide = TIER0_GUIDE_RE.exec(stripped) ?? ZH_GUIDE.exec(stripped);
  if (!guide && input.mode === "guide") return;
  const explicit = guide?.[2] ?? TIER0_ACTING_RE.exec(stripped)?.[1];
  const rawTarget = explicit
    ? exactLabel(explicit.trim())
    : chineseClickTarget(stripped);
  if (!rawTarget) return;
  const targetNorm = normalizeLabel(rawTarget);
  if (!targetNorm) return;
  return { guide, rawTarget, targetNorm, quoted: /[“「『‘"']/u.test(stripped) };
}

export function sameCaptureTarget(
  base: MediaFrameMetaData,
  next: MediaFrameMetaData,
  submittedAt?: number,
) {
  // The composer suspends capture. Only an editor submission bound to the
  // same app and PID may establish a new fence when that pause ends.
  // No control, pixel or coordinate from the draft is used for execution.
  const firstAfterDraft =
    submittedAt !== undefined &&
    base.capture_monotonic_ms !== undefined &&
    base.capture_monotonic_ms < submittedAt &&
    next.capture_monotonic_ms !== undefined &&
    next.capture_monotonic_ms >= submittedAt &&
    next.seq > base.seq &&
    next.frame_gen === base.frame_gen + 1;
  return (
    next.seq >= base.seq &&
    (base.capture_monotonic_ms === undefined ||
      (next.capture_monotonic_ms !== undefined &&
        next.capture_monotonic_ms >= base.capture_monotonic_ms)) &&
    next.interruption_revision === base.interruption_revision &&
    next.exclusion_epoch === base.exclusion_epoch &&
    next.display_id === base.display_id &&
    (next.frame_gen === base.frame_gen || firstAfterDraft) &&
    next.capture_pid === base.capture_pid &&
    next.capture_bundle_id === base.capture_bundle_id &&
    next.frontmost_bundle_id === base.frontmost_bundle_id &&
    next.active_display_rect.every((v, i) => v === base.active_display_rect[i])
  );
}

type Bounds = AxElementEntry["bounds"];

// Request the whole active window, not a previous hit box that might hide
// duplicate captions. Without a window index, stay inside the active image.
function labelArea(
  frame: MediaFrameMetaData,
  ax?: AxElementsData,
):
  | {
      rect: Bounds;
      window?: AxElementEntry;
    }
  | undefined {
  const display = frame.active_display_rect;
  if (
    !frame.can_read_labels ||
    frame.secure_input ||
    !frame.capture_pid ||
    !Number.isSafeInteger(frame.capture_pid) ||
    frame.capture_pid <= 0 ||
    !frame.capture_bundle_id ||
    frame.capture_bundle_id !== frame.frontmost_bundle_id ||
    isProtectedBundleId(frame.capture_bundle_id) ||
    !Number.isFinite(frame.capture_monotonic_ms) ||
    (frame.capture_monotonic_ms ?? -1) < 0 ||
    !display.every(Number.isFinite) ||
    display[2] <= 0 ||
    display[3] <= 0
  )
    return;
  if (!ax) return { rect: display };
  if (
    ax.frame_seq !== frame.seq ||
    ax.truncated ||
    getStrippedSecureIndices(ax).size ||
    ax.target_pid !== frame.capture_pid ||
    ax.target_bundle_id !== frame.capture_bundle_id
  )
    return;
  const windows = ax.elements.filter((el) => el.role === "AXWindow");
  if (!windows.length) return { rect: display };
  const visible = windows.filter((el) => overlaps(display, el.bounds));
  const window = visible[0];
  if (!window || visible.length !== 1 || window.in_dialog) return;
  const [x, y, w, h] = window.bounds;
  const [left, top, width, height] = display;
  const x0 = Math.max(x, left),
    y0 = Math.max(y, top);
  return {
    window,
    rect: [
      x0,
      y0,
      Math.min(x + w, left + width) - x0,
      Math.min(y + h, top + height) - y0,
    ],
  };
}

// A PID can own several windows with identical controls. Never carry an
// observed window across an editor submission or OCR read by PID alone.
function visibleWindows(frame: MediaFrameMetaData, ax?: AxElementsData) {
  return (
    ax?.elements.filter(
      (el) =>
        el.role === "AXWindow" &&
        overlaps(frame.active_display_rect, el.bounds),
    ) ?? []
  );
}

function sameWindow(
  expected: AxElementEntry,
  next: MediaFrameMetaData,
  ax?: AxElementsData,
) {
  const visible = visibleWindows(next, ax);
  const current = visible[0];
  return Boolean(
    current &&
    visible.length === 1 &&
    current.name === expected.name &&
    current.ax_identifier === expected.ax_identifier &&
    current.in_dialog === expected.in_dialog &&
    current.bounds.every((v, i) => v === expected.bounds[i]),
  );
}

export type Tier0LabelRead = (
  frame: MediaFrameMetaData,
  ax?: AxElementsData,
) =>
  | {
      readonly rect: Bounds;
      readonly accepts: (
        next: MediaFrameMetaData,
        table?: AxElementsData,
      ) => boolean;
    }
  | undefined;

/** A preview only selects the path. Resolve again against the final frame. */
export function prepareTier0Plan(
  input: Tier0ResolveInput,
  allowRead: boolean,
  submittedAt?: number,
) {
  const preview = input.frameMeta;
  const coherentAx =
    input.axElements &&
    (!preview ||
      (input.axElements.frame_seq === preview.seq &&
        (preview.capture_pid === undefined ||
          input.axElements.target_pid === preview.capture_pid) &&
        (!preview.capture_bundle_id ||
          input.axElements.target_bundle_id === preview.capture_bundle_id)))
      ? input.axElements
      : undefined;
  const initial = resolveTier0Command({ ...input, axElements: coherentAx });
  const request = labelRequest(input);
  const currentPreview =
    preview !== undefined &&
    (submittedAt === undefined ||
      (preview.capture_monotonic_ms ?? -1) >= submittedAt);
  const axDisqualifiesRead =
    currentPreview &&
    coherentAx !== undefined &&
    Boolean(
      !labelArea(preview, coherentAx) ||
      (request &&
        coherentAx.elements.some(
          (el) =>
            isInActiveImage(el, preview) &&
            labelMatches(el, request.targetNorm),
        )),
    );
  // An open-ended description belongs to the planner. A literal label can be
  // resolved even before the first AX index or label read has arrived.
  const mayRead =
    allowRead &&
    request &&
    initial?.source !== "tier0_ax" &&
    (initial?.source === "tier0_ocr" || request.quoted) &&
    (!preview || preview.can_read_labels === true) &&
    !axDisqualifiesRead;
  if (!initial && !mayRead) return;
  const tentativeInstant = initial === undefined;
  const draftWindows =
    preview && submittedAt !== undefined && !currentPreview
      ? visibleWindows(preview, coherentAx)
      : [];
  const matches = (frame: MediaFrameMetaData, ax?: AxElementsData) =>
    (!preview || sameCaptureTarget(preview, frame, submittedAt)) &&
    (draftWindows.length === 0 ||
      (draftWindows.length === 1 && sameWindow(draftWindows[0]!, frame, ax))) &&
    (!coherentAx ||
      (ax?.target_pid === coherentAx.target_pid &&
        ax.target_bundle_id === coherentAx.target_bundle_id)) &&
    (!ax ||
      (ax.frame_seq === frame.seq &&
        (frame.capture_pid === undefined ||
          ax.target_pid === frame.capture_pid) &&
        (!frame.capture_bundle_id ||
          ax.target_bundle_id === frame.capture_bundle_id)));

  const readInstantLabels: Tier0LabelRead | undefined = mayRead
    ? (frame, ax) => {
        if (
          !matches(frame, ax) ||
          (frame.visual_labels !== undefined && frame.seq !== preview?.seq) ||
          ax?.elements.some(
            (el) =>
              isInActiveImage(el, frame) &&
              labelMatches(el, request.targetNorm),
          )
        )
          return;
        const area = labelArea(frame, ax);
        if (!area) return;
        const { rect, window } = area;
        const [x, y, width, height] = rect;
        const accepts = (next: MediaFrameMetaData, table?: AxElementsData) =>
          sameCaptureTarget(frame, next) &&
          !next.secure_input &&
          next.can_read_labels !== false &&
          next.seq > frame.seq &&
          next.capture_monotonic_ms !== undefined &&
          next.capture_monotonic_ms > (frame.capture_monotonic_ms ?? -1) &&
          !(ax && !table) &&
          (!table ||
            (table.frame_seq === next.seq &&
              table.target_pid === next.capture_pid &&
              table.target_bundle_id === next.capture_bundle_id)) &&
          (!window || sameWindow(window, next, table)) &&
          Boolean(labelArea(next, table)) &&
          (next.visual_labels ?? []).every(
            ({ bounds: [a, b, w, h] }) =>
              w > 0 &&
              h > 0 &&
              a >= x &&
              b >= y &&
              a + w <= x + width &&
              b + h <= y + height,
          );
        return { rect, accepts };
      }
    : undefined;
  const resolveInstantLines = (
    frameMeta?: MediaFrameMetaData,
    axElements?: AxElementsData,
  ) => {
    if (!frameMeta || !matches(frameMeta, axElements)) return;
    const current = resolveTier0Command({ ...input, frameMeta, axElements });
    if (
      mayRead &&
      current?.source === "tier0_ocr" &&
      frameMeta.seq === preview?.seq
    )
      return;
    // An AX control may never silently degrade into a coordinate.
    if (initial?.source === "tier0_ax" && current?.source !== "tier0_ax")
      return;
    return current?.lines;
  };
  const canEscalateInstant = (
    frameMeta?: MediaFrameMetaData,
    axElements?: AxElementsData,
  ) =>
    Boolean(
      tentativeInstant &&
      frameMeta &&
      !frameMeta.secure_input &&
      !isProtectedBundleId(frameMeta.frontmost_bundle_id) &&
      !isProtectedBundleId(frameMeta.capture_bundle_id) &&
      matches(frameMeta, axElements),
    );
  return {
    resolveInstantLines,
    readInstantLabels,
    tentativeInstant,
    canEscalateInstant,
  };
}

export function prepareTier0Command(input: Tier0ResolveInput) {
  return prepareTier0Plan(input, false)?.resolveInstantLines;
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
  if (
    !frameMeta ||
    frameMeta.secure_input ||
    isProtectedBundleId(frameMeta.frontmost_bundle_id) ||
    isProtectedBundleId(frameMeta.capture_bundle_id)
  )
    return;
  const bundleId = frameMeta.capture_bundle_id ?? frameMeta.frontmost_bundle_id;
  if (
    input.mode !== "background" &&
    frameMeta.frontmost_bundle_id &&
    bundleId !== frameMeta.frontmost_bundle_id
  )
    return;
  if (
    axElements &&
    (axElements.truncated ||
      getStrippedSecureIndices(axElements).size !== 0 ||
      axElements.frame_seq !== frameMeta.seq ||
      (frameMeta.capture_pid !== undefined &&
        axElements.target_pid !== frameMeta.capture_pid) ||
      (bundleId && axElements.target_bundle_id !== bundleId) ||
      isProtectedBundleId(axElements.target_bundle_id))
  )
    return;

  const request = labelRequest(input);
  if (!request) return;
  const { guide, rawTarget, targetNorm } = request;

  // Count disabled and unverified duplicates before checking eligibility.
  // AX and OCR can describe one target only if their locations also agree.
  const matches = (axElements?.elements ?? []).filter(
    (el) => isInActiveImage(el, frameMeta) && labelMatches(el, targetNorm),
  );
  const ocrMatches = (frameMeta.visual_labels ?? []).filter(
    (label) =>
      isInActiveImage(label, frameMeta) &&
      normalizeLabel(label.text) === targetNorm,
  );
  if (matches.length > 1 || ocrMatches.length > 1) return;
  const target = matches[0];
  const hit = ocrMatches[0];
  // A distinct accessible title cannot be overridden by a value.
  if (
    target &&
    normalizeLabel(target.name) !== targetNorm &&
    (!guide || !!target.name.trim())
  )
    return;
  // The planner resolves #N against the entire table. An index shared with
  // a different label cannot identify a target.
  if (
    target &&
    (!Number.isSafeInteger(target.n) ||
      target.n < 1 ||
      axElements?.elements.filter((el) => el.n === target.n).length !== 1)
  )
    return;
  if (target && hit && !containsCenter(target.bounds, hit.bounds)) return;
  if (hit && frameMeta.can_read_labels === false) return;
  // Native VisualLabels already discards results below 0.9. Enforce the
  // same floor if a companion supplies an explicit confidence value.
  if (
    hit &&
    "confidence" in hit &&
    (typeof hit.confidence !== "number" ||
      !(hit.confidence >= 0.9 && hit.confidence <= 1))
  )
    return;
  // Marking a label must meet the same risk and identity checks as activation.
  const safe = (el: AxElementEntry) =>
    isStructurallyLowRiskForTier0(
      el,
      axElements?.target_bundle_id ?? bundleId,
      input.isElementRiskyInMemory,
    );
  const proof = hit?.ax_target;
  if (hit && proof !== undefined) {
    if (
      hit.ax_actionable !== true ||
      !isVisualLabelTarget(proof) ||
      proof.pid !== (frameMeta.capture_pid ?? axElements?.target_pid) ||
      !containsCenter(proof.bounds, hit.bounds) ||
      (proof.name && normalizeLabel(proof.name) !== targetNorm)
    )
      return;
    // The role and the observed AXPress action are both required here.
    // Zero is a non-addressable index used only by the shared risk check.
    const control = { ...proof, n: 0, name: proof.name || hit.text };
    if (!isPressTarget({ ...control, actions: [] }) || !safe(control)) return;
  } else if (hit?.ax_actionable === true) {
    // A matching table index cannot validate an unverified foreground hit.
    return;
  }

  // OCR can split a sensitive caption across multiple boxes in one control.
  const bounds = target?.bounds ?? proof?.bounds ?? hit?.bounds;
  if (!bounds) return;
  if (
    (target && !safe(target)) ||
    frameMeta.visual_labels?.some(
      (label) =>
        overlaps(bounds, label.bounds) && isSensitiveOperation(label.text),
    ) ||
    axElements?.elements.some(
      (el) => el !== target && overlaps(bounds, el.bounds) && !safe(el),
    )
  )
    return;

  if (guide) {
    const rawVerb = guide[1]!.toLowerCase();
    const guideVerb =
      rawVerb.startsWith("point") || rawVerb === "\u6307\u51fa"
        ? "point"
        : /^(?:box|highlight|\u9ad8\u4eae|\u6846\u51fa|\u6807\u51fa)$/u.test(
              rawVerb,
            )
          ? "highlight"
          : "circle";
    if (target) {
      const verb = guideVerb === "highlight" ? "box" : guideVerb;
      const line = `${verb} #${target.n} ${JSON.stringify(target.name.trim() || staticCaption(target))}`;
      return {
        lines: [line, `done ${JSON.stringify(`Highlighted ${rawTarget}`)}`],
        summary: `Highlighted ${rawTarget}`,
        source: "tier0_ax",
        singleAction: true,
      };
    }
    if (hit) {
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
    return;
  }

  if (target) {
    if (!isPressTarget(target)) return;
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

  // Only a hit-tested OCR target can be activated without an AX index.
  if (hit?.ax_actionable === true && proof) {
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
