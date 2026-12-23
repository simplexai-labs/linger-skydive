import { randomUUID } from "node:crypto";
import {
  isInActiveImage,
  resolveEffectiveCoordinateSpace,
  type FrameRing,
} from "../display/composition.js";
import type { ModelAdapter, PlannerTurnInput } from "../models/adapters.js";
import { isProtectedBundleId } from "../protocol/index.js";
import { voiceAppBundles, type Prep } from "../voice/clause-tracker.js";
import { isStructurallyLowRiskForTier0 } from "./tier0-resolver.js";

export interface VoiceStep {
  line: string;
  current: () => boolean;
  bundle?: string;
}

// Only the host constructs DSL. A model may select one verified search field,
// never supply a command, new target, coordinates or text to type.
export async function prepareVoiceStep(
  prep: Prep,
  ring: FrameRing,
  model: ModelAdapter,
  space: PlannerTurnInput["coordinateSpace"],
  signal: AbortSignal,
): Promise<VoiceStep | undefined> {
  if (prep.kind === "app") {
    const bundle = voiceAppBundles[prep.app];
    if (!bundle || isProtectedBundleId(bundle)) return;
    return {
      line: "open " + JSON.stringify(bundle),
      bundle,
      current: () => !signal.aborted,
    };
  }
  const frame = ring.latestComplete(),
    ax = ring.latestAx;
  if (
    !frame ||
    !ax ||
    ax.truncated ||
    ax.frame_seq !== frame.seq ||
    ax.target_pid !== frame.meta.capture_pid ||
    ax.target_bundle_id !== frame.meta.frontmost_bundle_id ||
    (frame.meta.capture_bundle_id &&
      frame.meta.capture_bundle_id !== ax.target_bundle_id) ||
    isProtectedBundleId(ax.target_bundle_id)
  )
    return;
  const candidates = ax.elements.filter(
    (el) =>
      (el.role === "AXSearchField" ||
        (el.role === "AXTextField" &&
          /^(?:\u641c\u7d22|search)$/iu.test(el.name))) &&
      el.value === "" &&
      isInActiveImage(el, frame.meta) &&
      isStructurallyLowRiskForTier0(el, ax.target_bundle_id),
  );
  const current = () =>
    !signal.aborted &&
    ring.latestComplete()?.seq === frame.seq &&
    ring.latestAx === ax;
  if (!candidates.length || candidates.length > 8) return;
  let target = candidates[0]!;
  if (candidates.length > 1) {
    if (
      !model.supportsVoiceStep ||
      !/\u5de6|\u53f3|\u4e0a\u9762/u.test(prep.label)
    )
      return;
    const timeout = AbortSignal.any([signal, AbortSignal.timeout(700)]);
    const input: PlannerTurnInput = {
      turnId: randomUUID(),
      mode: "drive",
      voicePurpose: "step",
      maxOutputTokens: 64,
      coordinateSpace: resolveEffectiveCoordinateSpace(
        space,
        model.provider,
        model.model,
      ),
      requiresVision: true,
      frameJpeg: frame.jpeg,
      frameMeta: frame.meta,
      systemPrompt:
        'Choose the requested empty search field from the candidates. Return only {"target":integer} or {"op":"wait"}.',
      userText: JSON.stringify({
        request: prep.label,
        fields: candidates.map(({ n, bounds }) => ({ n, bounds })),
      }),
    };
    let out = "";
    try {
      for await (const chunk of model.planStream(input, timeout)) {
        out += chunk;
        if (timeout.aborted || !current() || out.length > 128) return;
      }
      if (timeout.aborted || !/^\s*\{\s*"target"\s*:\s*\d+\s*\}\s*$/u.test(out))
        return;
      const choice = JSON.parse(out) as { target: number };
      const selected = candidates.find((el) => el.n === choice.target);
      if (!selected) return;
      target = selected;
    } catch {
      return;
    }
  }
  if (!current()) return;
  return { line: "focus #" + target.n, current };
}
