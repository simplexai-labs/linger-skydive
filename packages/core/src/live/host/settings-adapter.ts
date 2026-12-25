/**
 * Settings normalizer for `LiveSkydiveHost.updateSetting` (spec §13).
 *
 * Ensures every field written by Linger's settings UI, the companion menu,
 * and `settings-socket.ts` maps cleanly onto `SkydiveSettingsState` without
 * spurious failures.
 */

import {
  applySkydiveSettingUpdate,
  type SkydiveSettingsState,
} from "../../settings/schema.js";

export interface NormalizedSettingApplication {
  readonly ok: boolean;
  readonly nextState: SkydiveSettingsState;
  readonly canonicalIds: readonly string[];
  readonly enabledToggle?: boolean;
  readonly extraMetadata?: Readonly<Record<string, string>>;
  readonly error?: string;
}

const VOICE_MODE_VALUES = new Set([
  "off",
  "local-live",
  "xai-live",
  "push-to-talk",
]);

function normalizeMouseSpeedValue(raw: string): string {
  const lower = raw.trim().toLowerCase();
  if (lower === "balanced" || lower === "deliberate" || lower === "fast") {
    return lower;
  }
  if (lower === "slow" || lower === "careful") return "deliberate";
  if (lower === "normal" || lower === "medium" || lower === "default") {
    return "balanced";
  }
  const numeric = Number(lower);
  if (Number.isFinite(numeric)) {
    if (numeric <= 0.75) return "deliberate";
    if (numeric >= 1.35) return "fast";
    return "balanced";
  }
  return raw;
}

function normalizeBooleanString(raw: string): string {
  const lower = raw.trim().toLowerCase();
  if (lower === "1" || lower === "on" || lower === "yes") return "true";
  if (lower === "0" || lower === "off" || lower === "no") return "false";
  return lower;
}

export function applyLiveHostSettingUpdate(
  current: SkydiveSettingsState,
  rawId: string,
  rawValue: string,
): NormalizedSettingApplication {
  const id = rawId.startsWith("skydive.") ? rawId.slice(8) : rawId;

  if (id === "enabled") {
    const normalized = normalizeBooleanString(rawValue);
    if (normalized !== "true" && normalized !== "false") {
      return {
        ok: false,
        nextState: current,
        canonicalIds: [],
        error: 'enabled expects "true" or "false"',
      };
    }
    return {
      ok: true,
      nextState: current,
      canonicalIds: ["enabled"],
      enabledToggle: normalized === "true",
    };
  }

  if (id === "modelSelection") {
    const sep = rawValue.indexOf("::");
    if (sep <= 0) {
      return {
        ok: false,
        nextState: current,
        canonicalIds: [],
        error: `Invalid modelSelection value: ${rawValue}`,
      };
    }
    const nextProvider = rawValue.slice(0, sep).trim();
    const nextModel = rawValue.slice(sep + 2).trim();
    if (!nextModel) {
      return {
        ok: false,
        nextState: current,
        canonicalIds: [],
        error: "Model name must not be empty",
      };
    }
    const pRes = applySkydiveSettingUpdate(current, "provider", nextProvider);
    if (!pRes.ok) {
      return {
        ok: false,
        nextState: current,
        canonicalIds: [],
        error: pRes.error,
      };
    }
    const clearedBase =
      nextProvider !== current.provider && pRes.nextState.baseUrl.trim()
        ? { ...pRes.nextState, baseUrl: "" }
        : pRes.nextState;
    const mRes = applySkydiveSettingUpdate(clearedBase, "modelName", nextModel);
    if (!mRes.ok) {
      return {
        ok: false,
        nextState: current,
        canonicalIds: [],
        error: mRes.error,
      };
    }
    return {
      ok: true,
      nextState: mRes.nextState,
      canonicalIds: ["provider", "modelName"],
    };
  }

  // Supplementary key-reference metadata fields written by Linger's settings UI.
  if (id === "voiceApiKeyRef" || id === "apiKeyRef") {
    return {
      ok: true,
      nextState: current,
      canonicalIds: [id],
      extraMetadata: { voiceApiKeyRef: rawValue.trim() },
    };
  }

  let canonicalId = id;
  let canonicalValue = rawValue;

  switch (id) {
    case "mode":
      if (rawValue.trim().toLowerCase() === "background") {
        canonicalValue = "drive";
      }
      break;
    case "voiceChoice":
      if (VOICE_MODE_VALUES.has(rawValue.trim())) {
        canonicalId = "voiceMode";
        canonicalValue = rawValue.trim();
      } else {
        canonicalId = "xaiVoice";
        canonicalValue = rawValue;
      }
      break;
    case "cloudProvider":
      canonicalId = "voiceCloudProvider";
      break;
    case "spokenReplies":
      canonicalId = "spokenRepliesEnabled";
      canonicalValue = normalizeBooleanString(rawValue);
      break;
    case "voiceOpensListening":
    case "opensListening":
      canonicalId = "opensWithVoice";
      canonicalValue = normalizeBooleanString(rawValue);
      break;
    case "systemAudio":
      canonicalId = "sendSystemAudio";
      canonicalValue = normalizeBooleanString(rawValue);
      break;
    case "hotkey":
      canonicalId = "launcherShortcut";
      break;
    case "model":
      canonicalId = "modelName";
      break;
    case "mouseSpeed":
      canonicalId = "pointerSpeedMode";
      canonicalValue = normalizeMouseSpeedValue(rawValue);
      break;
    case "customInstructions":
      canonicalId = "systemPrompt";
      break;
    case "pointerSpeedMode":
      canonicalValue = normalizeMouseSpeedValue(rawValue);
      break;
    case "opensWithVoice":
    case "spokenRepliesEnabled":
    case "sendSystemAudio":
    case "singleDisplay":
    case "compositeVideoCursor":
    case "speculativeVoicePrefetch":
    case "enablePrivateSPI":
    case "instantCommandsEnabled":
    case "supportsVision":
    case "voiceSttEnabled":
      canonicalValue = normalizeBooleanString(rawValue);
      break;
    default:
      break;
  }

  const applied = applySkydiveSettingUpdate(
    current,
    canonicalId,
    canonicalValue,
  );
  if (!applied.ok) {
    return {
      ok: false,
      nextState: current,
      canonicalIds: [],
      error: applied.error,
    };
  }
  return {
    ok: true,
    nextState: applied.nextState,
    canonicalIds: [canonicalId],
  };
}

export function settingTriggersModelRefresh(
  canonicalIds: readonly string[],
): boolean {
  return canonicalIds.some(
    (id) =>
      id === "provider" ||
      id === "modelName" ||
      id === "baseUrl" ||
      id === "supportsVision",
  );
}

export function settingTriggersVoiceRefresh(
  canonicalIds: readonly string[],
): boolean {
  return canonicalIds.some(
    (id) =>
      id === "voiceMode" ||
      id === "voiceCloudProvider" ||
      id === "xaiVoice" ||
      id === "voiceApiKeyRef" ||
      id === "apiKeyRef" ||
      id === "voiceSttEnabled" ||
      id === "opensWithVoice" ||
      id === "sendSystemAudio" ||
      id === "systemPrompt",
  );
}

export function settingTriggersCompanionSync(
  canonicalIds: readonly string[],
): boolean {
  return canonicalIds.some(
    (id) =>
      id === "mode" ||
      id === "displayFrameRate" ||
      id === "compositeVideoCursor" ||
      id === "singleDisplay" ||
      id === "pointerQuietPeriodMs" ||
      id === "clickQuietPeriodMs" ||
      id === "keyboardQuietPeriodMs" ||
      id === "pointerSpeedMode" ||
      id === "launcherShortcut" ||
      id === "enablePrivateSPI" ||
      id === "sendSystemAudio",
  );
}
