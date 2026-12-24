import type { SkydiveModelProvider } from "../models/adapters.js";
import type {
  SkydiveControlOption,
  SkydiveCoordinateSpace,
  SkydiveMode,
  SkydivePointerSpeedMode,
  SkydiveSettingsSection,
  SkydiveVoiceMode,
} from "../protocol/types.js";

export type SkydiveCloudVoiceProvider = "auto" | "xai" | "openai" | "gemini";

export interface SkydiveSettingsState {
  readonly mode: SkydiveMode;
  readonly provider: SkydiveModelProvider;
  readonly modelName: string;
  readonly baseUrl: string;
  readonly supportsVision: boolean;
  readonly launcherShortcut: string;
  readonly stopShortcut: string;
  readonly opensWithVoice: boolean;
  readonly spokenRepliesEnabled: boolean;
  readonly sendSystemAudio: boolean;
  readonly voiceSttEnabled: boolean;
  readonly voiceMode: SkydiveVoiceMode;
  readonly voiceCloudProvider: SkydiveCloudVoiceProvider;
  readonly xaiVoice: string;
  readonly speculativeVoicePrefetch: boolean;
  readonly enablePrivateSPI: boolean;
  readonly instantCommandsEnabled: boolean;
  readonly displayFrameRate: number;
  readonly singleDisplay: boolean;
  readonly compositeVideoCursor: boolean;
  readonly showInputStatusHUD: boolean;
  readonly pointerQuietPeriodMs: number;
  readonly clickQuietPeriodMs: number;
  readonly keyboardQuietPeriodMs: number;
  readonly pointerSpeedMode: SkydivePointerSpeedMode;
  readonly coordinateSpace: SkydiveCoordinateSpace;
  readonly systemPrompt: string;
}

export const DEFAULT_SKYDIVE_SETTINGS: SkydiveSettingsState = {
  mode: "dry-run",
  provider: "fake",
  modelName: "fake-v1",
  baseUrl: "",
  supportsVision: true,
  launcherShortcut: "Option+Space",
  stopShortcut: "Command+Shift+Period",
  opensWithVoice: false,
  spokenRepliesEnabled: false,
  sendSystemAudio: false,
  voiceSttEnabled: false,
  voiceMode: "off",
  voiceCloudProvider: "auto",
  xaiVoice: "Carina",
  speculativeVoicePrefetch: true,
  enablePrivateSPI: true,
  instantCommandsEnabled: true,
  displayFrameRate: 4,
  singleDisplay: true,
  compositeVideoCursor: true,
  showInputStatusHUD: true,
  pointerQuietPeriodMs: 0,
  clickQuietPeriodMs: 0,
  keyboardQuietPeriodMs: 0,
  pointerSpeedMode: "balanced",
  coordinateSpace: "auto",
  systemPrompt: "",
};

export interface SkydiveSettingsExtraInfo {
  readonly activeDisplayLabel?: string;
  readonly dryRunCheck?: "passed" | "failed";
  readonly availableProviders?: readonly SkydiveModelProvider[];
  readonly providerChoices?: readonly SkydiveControlOption[];
  readonly modelChoices?: readonly SkydiveControlOption[];
  readonly resolvedPlannerIsRemote?: boolean;
  readonly reusedVoiceKeyProvider?: "xai" | "openai" | "gemini";
  readonly reusedByokSummary?: string;
}

const SYSTEM_AUDIO_HINT =
  "Captures desktop system audio alongside microphone (excludes Skydive playback to avoid echo).";
const STOP_SHORTCUT_HINT =
  "The stop shortcut is fixed. If unavailable, press Esc twice within one second.";
const INPUT_STATUS_HINT =
  "The companion automatically shows input and permission messages. This setting is read-only.";

export function createSkydiveSettingsState(
  overrides: Partial<SkydiveSettingsState> = {},
): SkydiveSettingsState {
  const hasExplicitVoiceModeKey = Object.prototype.hasOwnProperty.call(
    overrides,
    "voiceMode",
  );
  const definedEntries = Object.entries(overrides).filter(
    ([, value]) => value !== undefined,
  );
  const merged = {
    ...DEFAULT_SKYDIVE_SETTINGS,
    ...(Object.fromEntries(definedEntries) as Partial<SkydiveSettingsState>),
  };

  // Migrate pre-`voiceMode` configs (`voiceSttEnabled: true` without any
  // `voiceMode` key) to `push-to-talk`, while preserving `"off"` whenever
  // `voiceMode` was explicitly `"off"` OR downgraded from an unknown enum to
  // `undefined` (`R2-P0-05`).
  const effectiveVoiceMode =
    !hasExplicitVoiceModeKey && overrides.voiceSttEnabled === true
      ? "push-to-talk"
      : merged.voiceMode;

  return {
    ...merged,
    stopShortcut: DEFAULT_SKYDIVE_SETTINGS.stopShortcut,
    showInputStatusHUD: DEFAULT_SKYDIVE_SETTINGS.showInputStatusHUD,
    voiceMode: effectiveVoiceMode,
    voiceSttEnabled: effectiveVoiceMode !== "off",
  };
}

export function buildSkydiveSettingsSections(
  state: SkydiveSettingsState,
  extras: SkydiveSettingsExtraInfo = {},
): readonly SkydiveSettingsSection[] {
  const providers = extras.availableProviders ?? [
    "fake",
    "openai",
    "anthropic",
    "gemini",
    "openai-compatible",
    "codex-cli",
  ];

  const providerLabels: Record<SkydiveModelProvider, string> = {
    fake: "Fake (Deterministic Scripted)",
    openai: "OpenAI",
    anthropic: "Anthropic",
    gemini: "Google Gemini",
    "openai-compatible": "OpenAI-Compatible / Local",
    "codex-cli": "Codex CLI",
  };

  return [
    {
      title: "Control & Safety",
      controls: [
        {
          id: "mode",
          label: "Operating Mode",
          kind: "choice",
          value: state.mode,
          enabled: true,
          hint: "Dry-run plans and animates without posting OS events; Drive requires explicit consent.",
          choices: [
            {
              value: "dry-run",
              label: "Dry-run",
              caption:
                "Preview cursor, ink, and safety verdicts with zero input",
            },
            {
              value: "background",
              label: "Background",
              caption: "App-scoped Accessibility actions only; fail-closed",
            },
            {
              value: "drive",
              label: "Drive",
              caption: "Real mouse & keyboard with instant user takeover pause",
            },
            {
              value: "guide",
              label: "Guide",
              caption: "Read-only speech & vector annotations; no acting",
            },
          ],
        },
        {
          id: "coordinateSpace",
          label: "Coordinate Space",
          kind: "choice",
          value: state.coordinateSpace,
          enabled: true,
          choices: [
            { value: "auto", label: "Auto (Provider Optimal)" },
            { value: "norm1000", label: "Normalized 0-1000" },
            { value: "pixels", label: "Frame Pixels" },
          ],
        },
        {
          id: "launcherShortcut",
          label: "Launcher Hotkey",
          kind: "shortcut",
          value: state.launcherShortcut,
          enabled: true,
          hint: "Press to open or hide the composer.",
        },
        {
          id: "stopShortcut",
          label: "Emergency Killswitch",
          kind: "info",
          value: DEFAULT_SKYDIVE_SETTINGS.stopShortcut,
          enabled: false,
          hint: STOP_SHORTCUT_HINT,
        },
        {
          id: "showInputStatusHUD",
          label: "Input Status Banners",
          kind: "info",
          value: "Automatic",
          enabled: false,
          hint: INPUT_STATUS_HINT,
        },
      ],
    },
    {
      title: "Capture & Pacing",
      controls: [
        {
          id: "displayFrameRate",
          label: "Capture Frame Rate (fps)",
          kind: "slider",
          value: String(state.displayFrameRate),
          enabled: true,
          minimum: 1,
          maximum: 15,
          step: 1,
        },
        {
          id: "singleDisplay",
          label: "Active Display Only",
          kind: "toggle",
          value: String(state.singleDisplay),
          enabled: true,
          hint: extras.activeDisplayLabel,
        },
        {
          id: "compositeVideoCursor",
          label: "Composite Virtual Cursor",
          kind: "toggle",
          value: String(state.compositeVideoCursor),
          enabled: true,
        },
        {
          id: "pointerQuietPeriodMs",
          label: "Pointer Quiet Period (ms)",
          kind: "slider",
          value: String(state.pointerQuietPeriodMs),
          enabled: true,
          minimum: 0,
          maximum: 1000,
          step: 20,
        },
        {
          id: "clickQuietPeriodMs",
          label: "Click Quiet Period (ms)",
          kind: "slider",
          value: String(state.clickQuietPeriodMs),
          enabled: true,
          minimum: 0,
          maximum: 1000,
          step: 20,
        },
        {
          id: "keyboardQuietPeriodMs",
          label: "Keyboard Quiet Period (ms)",
          kind: "slider",
          value: String(state.keyboardQuietPeriodMs),
          enabled: true,
          minimum: 0,
          maximum: 1000,
          step: 20,
        },
        {
          id: "pointerSpeedMode",
          label: "Pointer Speed Mode",
          kind: "choice",
          value: state.pointerSpeedMode,
          enabled: true,
          choices: [
            { value: "balanced", label: "Balanced (5200 pt/s)" },
            { value: "deliberate", label: "Deliberate (2600 pt/s)" },
            { value: "fast", label: "Fast (Instant)" },
          ],
        },
        {
          id: "instantCommandsEnabled",
          label: "Instant Command Fast Path",
          kind: "toggle",
          value: String(state.instantCommandsEnabled),
          enabled: true,
          hint: "Executes unambiguous single-step commands (scroll, zoom, tabs, open) with zero LLM latency.",
        },
      ],
    },
    {
      title: "Voice & Audio",
      controls: [
        {
          id: "voiceMode",
          label: "Live Voice Mode",
          kind: "choice",
          value: state.voiceMode,
          enabled: true,
          hint:
            extras.resolvedPlannerIsRemote && state.voiceMode === "local-live"
              ? "[Remote Planner Active] Local Live keeps all speech recognition and synthesis strictly on-device (127.0.0.1 sidecars), while text transcripts and screen frames go to your active remote planner."
              : state.voiceMode === "xai-live" &&
                  extras.reusedVoiceKeyProvider === "xai"
                ? "[Reusing Linger Voice Key] Using the xAI API key already configured in Linger Settings -> Voice for low-latency Grok Live voice."
                : state.voiceMode === "xai-live" &&
                    extras.reusedVoiceKeyProvider === "openai"
                  ? "[Reusing Linger Voice Key] Using the OpenAI API key already configured in Linger Settings -> Voice for low-latency GPT-Live 1.1 voice."
                  : state.voiceMode === "xai-live" &&
                      extras.reusedVoiceKeyProvider === "gemini"
                    ? "[Reusing Linger Voice Key] Using the Google Gemini API key already configured in Linger Settings -> Voice for low-latency Gemini Live voice."
                    : "Local Live keeps all speech recognition and synthesis strictly on-device (127.0.0.1 sidecars) and never falls back to cloud voice. Pair with a local Vision model for 100% on-device data flow.",
          choices: [
            {
              value: "off",
              label: "Off",
              caption: "Text commands and native system speech only",
            },
            {
              value: "local-live",
              label: "Local Live (On-Device ASR + TTS)",
              caption:
                "Reuses Linger local Speech & streaming TTS sidecars; zero cloud audio",
            },
            {
              value: "xai-live",
              label: "Cloud Realtime (xAI / GPT-Live / Gemini)",
              caption:
                "Full-duplex cloud realtime speech-to-speech delegating screen actions to Vision Planner",
            },
            {
              value: "push-to-talk",
              label: "Push-to-Talk (STT)",
              caption: "Hold or toggle mic to transcribe single commands",
            },
          ],
        },
        {
          id: "voiceCloudProvider",
          label: "Cloud Realtime Provider",
          kind: "choice",
          value: state.voiceCloudProvider,
          enabled: state.voiceMode === "xai-live",
          hint: "Select the cloud realtime speech provider when Cloud Realtime mode is active.",
          choices: [
            { value: "auto", label: "Auto" },
            { value: "xai", label: "xAI Grok Live" },
            { value: "openai", label: "OpenAI GPT-Live 1.1" },
            { value: "gemini", label: "Google Gemini Live" },
          ],
        },
        {
          id: "xaiVoice",
          label: "xAI Realtime Voice",
          kind: "text",
          value: state.xaiVoice,
          enabled: state.voiceMode === "xai-live",
          hint: "Voice persona for xAI Grok Live (default: Carina).",
        },
        {
          id: "opensWithVoice",
          label: "Open With Voice Listening",
          kind: "toggle",
          value: String(state.opensWithVoice),
          enabled: true,
        },
        {
          id: "spokenRepliesEnabled",
          label: "Speak Assistant Replies Aloud",
          kind: "toggle",
          value: String(state.spokenRepliesEnabled),
          enabled: true,
          hint: "Off by default (silent visual reply bubble matching Codex Skydive). Turn on only when you want spoken audio replies.",
        },
        {
          id: "sendSystemAudio",
          label: "Include System Audio",
          kind: "toggle",
          value: String(state.sendSystemAudio),
          enabled: true,
          hint: SYSTEM_AUDIO_HINT,
        },
        {
          id: "voiceSttEnabled",
          label: "Enable Voice Transcription (STT)",
          kind: "toggle",
          value: String(state.voiceSttEnabled),
          enabled: true,
        },
        {
          id: "speculativeVoicePrefetch",
          label: "Speculative Voice Prefetch",
          kind: "toggle",
          value: String(state.speculativeVoicePrefetch),
          enabled: true,
          hint: "Use partial speech to start reversible actions before you finish speaking. The active planner may receive partial transcripts.",
        },
      ],
    },
    {
      title: "Model & Brain",
      controls: [
        {
          id: "provider",
          label: "Model Provider",
          kind: "choice",
          value: state.provider,
          enabled: true,
          ...(extras.reusedByokSummary
            ? { hint: `[Reusing Linger BYOK] ${extras.reusedByokSummary}` }
            : {}),
          choices:
            extras.providerChoices && extras.providerChoices.length > 0
              ? extras.providerChoices
              : providers.map((value) => ({
                  value,
                  label: providerLabels[value],
                })),
        },
        {
          id: "modelName",
          label: "Model Name",
          kind: "text",
          value: state.modelName,
          enabled: true,
          ...(extras.modelChoices && extras.modelChoices.length > 0
            ? { choices: extras.modelChoices }
            : {}),
        },
        {
          id: "baseUrl",
          label: "Endpoint Base URL",
          kind: "text",
          value: state.baseUrl,
          enabled:
            state.provider === "openai-compatible" ||
            state.provider === "openai",
          hint:
            extras.reusedByokSummary && !state.baseUrl.trim()
              ? `Reusing Linger BYOK (${extras.reusedByokSummary}). Leave blank to follow Linger BYOK automatically.`
              : "Used for OpenAI-compatible or custom endpoints.",
        },
        {
          id: "supportsVision",
          label: "Endpoint Supports Vision",
          kind: "toggle",
          value: String(state.supportsVision),
          enabled:
            state.provider === "openai-compatible" ||
            state.provider === "codex-cli",
        },
        {
          id: "systemPrompt",
          label: "Custom Instructions",
          kind: "text",
          value: state.systemPrompt,
          enabled: true,
        },
      ],
    },
    {
      title: "Verification",
      controls: [
        {
          id: "runDryRunCheck",
          label: "Run Dry-Run Check",
          kind: "action",
          value: extras.dryRunCheck ?? "ready",
          enabled: true,
          hint: extras.dryRunCheck
            ? `Dry-run check ${extras.dryRunCheck}.`
            : "Tests simulated actions without using the desktop or microphone.",
        },
      ],
    },
  ];
}

export interface SettingUpdateResult {
  readonly ok: boolean;
  readonly nextState: SkydiveSettingsState;
  readonly error?: string;
}

function parseBooleanValue(value: string): boolean | undefined {
  if (value === "true") return true;
  if (value === "false") return false;
  return undefined;
}

function parseRangeNumber(
  value: string,
  min: number,
  max: number,
): number | undefined {
  const num = Number(value);
  if (!Number.isFinite(num) || num < min || num > max) return undefined;
  return num;
}

export function applySkydiveSettingUpdate(
  state: SkydiveSettingsState,
  id: string,
  value: string,
): SettingUpdateResult {
  switch (id) {
    case "mode": {
      if (
        value !== "dry-run" &&
        value !== "background" &&
        value !== "drive" &&
        value !== "guide"
      ) {
        return { ok: false, nextState: state, error: `Invalid mode: ${value}` };
      }
      return { ok: true, nextState: { ...state, mode: value } };
    }
    case "coordinateSpace": {
      if (value !== "auto" && value !== "norm1000" && value !== "pixels") {
        return {
          ok: false,
          nextState: state,
          error: `Invalid coordinateSpace: ${value}`,
        };
      }
      return { ok: true, nextState: { ...state, coordinateSpace: value } };
    }
    case "launcherShortcut": {
      const trimmed = value.trim();
      if (trimmed.length === 0) {
        return {
          ok: false,
          nextState: state,
          error: "launcherShortcut must not be empty",
        };
      }
      return { ok: true, nextState: { ...state, launcherShortcut: trimmed } };
    }
    case "sendSystemAudio": {
      const parsed = parseBooleanValue(value);
      if (parsed === undefined) {
        return {
          ok: false,
          nextState: state,
          error: 'sendSystemAudio expects "true" or "false"',
        };
      }
      return { ok: true, nextState: { ...state, sendSystemAudio: parsed } };
    }
    case "stopShortcut":
      return { ok: false, nextState: state, error: STOP_SHORTCUT_HINT };
    case "showInputStatusHUD":
      return { ok: false, nextState: state, error: INPUT_STATUS_HINT };
    case "singleDisplay":
    case "compositeVideoCursor":
    case "opensWithVoice":
    case "spokenRepliesEnabled":
    case "speculativeVoicePrefetch":
    case "enablePrivateSPI":
    case "instantCommandsEnabled":
    case "supportsVision": {
      const parsed = parseBooleanValue(value);
      if (parsed === undefined) {
        return {
          ok: false,
          nextState: state,
          error: `${id} expects "true" or "false"`,
        };
      }
      return { ok: true, nextState: { ...state, [id]: parsed } };
    }
    case "voiceSttEnabled": {
      const parsed = parseBooleanValue(value);
      if (parsed === undefined) {
        return {
          ok: false,
          nextState: state,
          error: 'voiceSttEnabled expects "true" or "false"',
        };
      }
      const nextVoiceMode = parsed
        ? state.voiceMode === "off"
          ? "push-to-talk"
          : state.voiceMode
        : state.voiceMode === "push-to-talk"
          ? "off"
          : state.voiceMode;
      return {
        ok: true,
        nextState: {
          ...state,
          voiceMode: nextVoiceMode,
          voiceSttEnabled: nextVoiceMode !== "off",
        },
      };
    }
    case "displayFrameRate": {
      const parsed = parseRangeNumber(value, 1, 15);
      if (parsed === undefined) {
        return {
          ok: false,
          nextState: state,
          error: "displayFrameRate must be between 1 and 15",
        };
      }
      return {
        ok: true,
        nextState: { ...state, displayFrameRate: Math.round(parsed) },
      };
    }
    case "pointerQuietPeriodMs":
    case "clickQuietPeriodMs":
    case "keyboardQuietPeriodMs": {
      const parsed = parseRangeNumber(value, 0, 1000);
      if (parsed === undefined) {
        return {
          ok: false,
          nextState: state,
          error: `${id} must be between 0 and 1000`,
        };
      }
      return {
        ok: true,
        nextState: { ...state, [id]: Math.round(parsed) },
      };
    }
    case "pointerSpeedMode": {
      if (value !== "balanced" && value !== "deliberate" && value !== "fast") {
        return {
          ok: false,
          nextState: state,
          error: `Invalid pointerSpeedMode: ${value}`,
        };
      }
      return { ok: true, nextState: { ...state, pointerSpeedMode: value } };
    }
    case "voiceMode": {
      if (
        value !== "off" &&
        value !== "local-live" &&
        value !== "xai-live" &&
        value !== "push-to-talk"
      ) {
        return {
          ok: false,
          nextState: state,
          error: `Invalid voiceMode: ${value}`,
        };
      }
      return {
        ok: true,
        nextState: {
          ...state,
          voiceMode: value,
          voiceSttEnabled: value !== "off",
        },
      };
    }
    case "voiceCloudProvider": {
      if (
        value !== "auto" &&
        value !== "xai" &&
        value !== "openai" &&
        value !== "gemini"
      ) {
        return {
          ok: false,
          nextState: state,
          error: `Invalid voiceCloudProvider: ${value}`,
        };
      }
      return { ok: true, nextState: { ...state, voiceCloudProvider: value } };
    }
    case "xaiVoice": {
      const trimmed = value.trim();
      if (trimmed.length === 0) {
        return {
          ok: false,
          nextState: state,
          error: "xaiVoice must not be empty",
        };
      }
      return { ok: true, nextState: { ...state, xaiVoice: trimmed } };
    }
    case "provider": {
      if (
        value !== "fake" &&
        value !== "openai" &&
        value !== "anthropic" &&
        value !== "gemini" &&
        value !== "openai-compatible" &&
        value !== "codex-cli"
      ) {
        return {
          ok: false,
          nextState: state,
          error: `Unsupported provider: ${value}`,
        };
      }
      return {
        ok: true,
        nextState: {
          ...state,
          provider: value,
          supportsVision: true,
        },
      };
    }
    case "modelName": {
      const trimmed = value.trim();
      if (trimmed.length === 0) {
        return {
          ok: false,
          nextState: state,
          error: "modelName must not be empty",
        };
      }
      return { ok: true, nextState: { ...state, modelName: trimmed } };
    }
    case "baseUrl":
      return { ok: true, nextState: { ...state, baseUrl: value.trim() } };
    case "systemPrompt":
      return { ok: true, nextState: { ...state, systemPrompt: value } };
    default:
      return {
        ok: false,
        nextState: state,
        error: `Unknown setting id: ${id}`,
      };
  }
}
