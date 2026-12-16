import type { SkydiveModelProvider } from "../models/adapters.js";
import type {
  SkydiveCoordinateSpace,
  SkydiveMode,
  SkydivePointerSpeedMode,
  SkydiveSettingsSection,
} from "../protocol/types.js";

export interface SkydiveSettingsState {
  readonly mode: SkydiveMode;
  readonly provider: SkydiveModelProvider;
  readonly modelName: string;
  readonly baseUrl: string;
  readonly supportsVision: boolean;
  readonly launcherShortcut: string;
  readonly stopShortcut: string;
  readonly opensWithVoice: boolean;
  readonly sendSystemAudio: boolean;
  readonly voiceSttEnabled: boolean;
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
  launcherShortcut: "Ctrl+Space",
  stopShortcut: "Esc x 2",
  opensWithVoice: false,
  sendSystemAudio: false,
  voiceSttEnabled: false,
  instantCommandsEnabled: true,
  displayFrameRate: 4,
  singleDisplay: true,
  compositeVideoCursor: true,
  showInputStatusHUD: true,
  pointerQuietPeriodMs: 150,
  clickQuietPeriodMs: 120,
  keyboardQuietPeriodMs: 80,
  pointerSpeedMode: "balanced",
  coordinateSpace: "auto",
  systemPrompt: "",
};

export interface SkydiveSettingsExtraInfo {
  readonly activeDisplayLabel?: string;
  readonly availableProviders?: readonly SkydiveModelProvider[];
}

export function createSkydiveSettingsState(
  overrides: Partial<SkydiveSettingsState> = {},
): SkydiveSettingsState {
  return {
    ...DEFAULT_SKYDIVE_SETTINGS,
    ...overrides,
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
          hint: "Tap to toggle composer; hold for push-to-talk.",
        },
        {
          id: "stopShortcut",
          label: "Emergency Killswitch",
          kind: "info",
          value: state.stopShortcut,
          enabled: true,
          hint: "Press Esc twice within 1.0 s to abort turns and release modifiers.",
        },
        {
          id: "showInputStatusHUD",
          label: "Show Input Status Banner",
          kind: "toggle",
          value: String(state.showInputStatusHUD),
          enabled: true,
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
          id: "opensWithVoice",
          label: "Open With Voice Listening",
          kind: "toggle",
          value: String(state.opensWithVoice),
          enabled: true,
        },
        {
          id: "sendSystemAudio",
          label: "Include System Audio",
          kind: "toggle",
          value: String(state.sendSystemAudio),
          enabled: true,
        },
        {
          id: "voiceSttEnabled",
          label: "Enable Voice Transcription (STT)",
          kind: "toggle",
          value: String(state.voiceSttEnabled),
          enabled: true,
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
          choices: providers.map((value) => ({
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
        },
        {
          id: "baseUrl",
          label: "Endpoint Base URL",
          kind: "text",
          value: state.baseUrl,
          enabled:
            state.provider === "openai-compatible" ||
            state.provider === "openai",
          hint: "Used for OpenAI-compatible or custom endpoints.",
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
          value: "ready",
          enabled: true,
          hint: "Executes a deterministic non-invasive check turn.",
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
    case "showInputStatusHUD":
    case "singleDisplay":
    case "compositeVideoCursor":
    case "opensWithVoice":
    case "sendSystemAudio":
    case "voiceSttEnabled":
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
      const defaultVision =
        value === "openai" ||
        value === "anthropic" ||
        value === "gemini" ||
        value === "codex-cli" ||
        value === "fake";
      return {
        ok: true,
        nextState: {
          ...state,
          provider: value,
          supportsVision: defaultVision,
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
