/**
 * Google Gemini Live (`BidiGenerateContent` WebSocket) realtime voice provider.
 *
 * Implements the `RealtimeVoiceProvider` contract with:
 * - Safe WebSocket URL construction (`x-goog-api-key` header + optional query
 *   param) and validated HTTP(S) proxy resolution via `validateVoiceProxyUrl`
 * - `setup` framing with `contextWindowCompression` sliding window and
 *   `sessionResumption` handle persistence across reconnects
 * - 16 kHz PCM16 `realtimeInput.audio` streaming (resampling 24 kHz companion
 *   mic input) and throttled JPEG `realtimeInput.video` framing (750 ms min
 *   interval / 3 s heartbeat)
 * - `serverContent.interrupted` barge-in, `inputTranscription` buffering,
 *   closed-loop `sendClientTurn`, and mandatory `SafetyGate` evaluation on
 *   every model-emitted action line (never bypassing SafetyGate).
 */

import { parseLiveCommand, requestedOpens } from "../live/grammar.js";
import {
  consumesOpenProof,
  isOpen,
  openCommandKey,
} from "../live/open-target.js";
import { normalizeLiveTargetOs, type LiveTargetOs } from "../live/prompts.js";
import type { LiveCommand } from "../live/types.js";
import {
  LineParser,
  type LineParseOutcome,
  type ParsedCommand,
} from "../parser/line-parser.js";
import {
  createNoopLogger,
  type SkydiveLogger,
  type SkydiveMode,
} from "../protocol/types.js";
import {
  SafetyGate,
  type SafetyContext,
  type SafetyVerdict,
} from "../safety/safety-gate.js";
import {
  TlsWebSocketClient,
  TlsWebSocketError,
} from "../transport/tls-ws-client.js";
import {
  DEFAULT_VISUAL_FRAME_DIFF_THRESHOLD,
  SKYDIVE_COMPANION_MIC_SAMPLE_RATE,
  SKYDIVE_LOOPBACK_WS_TEST_TOKEN,
  SKYDIVE_TRUSTED_SYSTEM_PROXY_TOKEN,
  validateVoiceProxyUrl,
  type RealtimeVoiceProvider,
  type RealtimeVoiceProviderCallbacks,
} from "./realtime-provider.js";
import {
  Pcm16FrameChunker,
  StreamingPcm16Resampler,
  int16ToBytesLE,
  resamplePcm16Bytes,
} from "./resampler.js";

export const GEMINI_LIVE_DEFAULT_WS_URL =
  "wss://generativelanguage.googleapis.com/ws/google.ai.generativelanguage.v1beta.GenerativeService.BidiGenerateContent" as const;
export const GEMINI_LIVE_DEFAULT_MODEL =
  "models/gemini-2.5-flash-native-audio-preview-12-2025" as const;
export const GEMINI_LIVE_INPUT_SAMPLE_RATE = 16_000 as const;
export const GEMINI_LIVE_OUTPUT_SAMPLE_RATE = 24_000 as const;
export const GEMINI_LIVE_VIDEO_MIN_INTERVAL_MS = 750 as const;
export const GEMINI_LIVE_VIDEO_HEARTBEAT_MS = 3_000 as const;

const GEMINI_16K_FRAME_BYTES = (GEMINI_LIVE_INPUT_SAMPLE_RATE / 25) * 2; // 40 ms = 1280 bytes
export const DEFAULT_GEMINI_LIVE_INSTRUCTIONS = [
  "You are Linger Skydive's real-time voice and screen assistant. Keep spoken replies concise and direct.",
  "Emit valid Skydive DSL action lines (one command per line, 0..1000 normalized coordinates where 0 0 is top-left and 1000 1000 is bottom-right) only when the user requests on-screen action:",
  'click X Y | double_click X Y | right_click X Y | move X Y | drag X1 Y1 X2 Y2 | scroll X Y DX DY | type "text" | press key | hotkey mod+key | wait ms | open_app "name" | open_url "url" | say "text" | done "summary"',
].join("\n");

export function splitKeyCombo(raw: string): readonly string[] {
  const trimmed = raw.trim().toLowerCase();
  if (trimmed.length === 0) {
    throw new Error("key combo must not be empty");
  }
  const keys: string[] = [];
  let i = 0;
  while (i < trimmed.length) {
    while (i < trimmed.length && /\s/.test(trimmed[i]!)) {
      i += 1;
    }
    if (i >= trimmed.length) {
      throw new Error(`Malformed key combo: ${raw}`);
    }
    if (trimmed[i] === "+") {
      keys.push("+");
      i += 1;
      while (i < trimmed.length && /\s/.test(trimmed[i]!)) {
        i += 1;
      }
      if (i < trimmed.length) {
        if (trimmed[i] !== "+") {
          throw new Error(`Malformed key combo: ${raw}`);
        }
        i += 1;
        if (i >= trimmed.length) {
          throw new Error(`Malformed key combo: ${raw}`);
        }
      }
      continue;
    }
    const start = i;
    while (i < trimmed.length && trimmed[i] !== "+") {
      i += 1;
    }
    const part = trimmed.slice(start, i).trim();
    if (!part) {
      throw new Error(`Malformed key combo: ${raw}`);
    }
    keys.push(part);
    if (i < trimmed.length && trimmed[i] === "+") {
      i += 1;
      if (i >= trimmed.length) {
        throw new Error(`Malformed key combo: ${raw}`);
      }
    }
  }
  if (keys.length === 0) {
    throw new Error("key combo must not be empty");
  }
  return keys;
}

function extractLiteralPlusComboFromRaw(
  rawLine: string,
  parsedCombo: string,
): string {
  if (parsedCombo.endsWith("+")) {
    return parsedCombo;
  }
  const match =
    /^\s*[A-Za-z_][A-Za-z0-9_-]*\s+(?:"([^"]+)"|'([^']+)'|([^\s"']+))\s*$/i.exec(
      rawLine,
    );
  const rawToken = (match?.[1] ?? match?.[2] ?? match?.[3] ?? "")
    .trim()
    .toLowerCase();
  if (rawToken === "+" || /\+\s*\+$/.test(rawToken)) {
    return rawToken;
  }
  return parsedCombo;
}

function rescueLiteralPlusKeyCommand(rawLine: string): LiveCommand | undefined {
  const trimmed = rawLine.trim();
  const match =
    /^(press|key|keypress|presskey|hotkey|shortcut|combo|key_down|keydown|hold|key_up|keyup|release)\s+(?:"([^"]+)"|'([^']+)'|([^\s"']+))$/i.exec(
      trimmed,
    );
  if (!match) return undefined;
  const rawVerb = match[1]!.toLowerCase();
  const rawCombo = (match[2] ?? match[3] ?? match[4] ?? "").trim();
  if (!rawCombo.includes("+")) return undefined;
  const verb: LiveCommand["verb"] =
    rawVerb === "hotkey" || rawVerb === "shortcut" || rawVerb === "combo"
      ? "hotkey"
      : rawVerb === "key_down" || rawVerb === "keydown" || rawVerb === "hold"
        ? "key_down"
        : rawVerb === "key_up" || rawVerb === "keyup" || rawVerb === "release"
          ? "key_up"
          : "press";
  return {
    verb,
    kind: "gui",
    args: verb === "hotkey" ? { keys: rawCombo } : { key: rawCombo },
    raw: trimmed,
  };
}

function assertNorm1000(val: number, label: string): number {
  if (!Number.isFinite(val) || val < 0 || val > 1000) {
    throw new Error(
      `${label} coordinate out of range [0, 1000]: ${String(val)}`,
    );
  }
  return val;
}

function assertDimNorm1000(val: number, label: string): number {
  if (!Number.isFinite(val) || val <= 0 || val > 1000) {
    throw new Error(
      `${label} dimension out of range (0, 1000]: ${String(val)}`,
    );
  }
  return val;
}

export function liveCommandToParsedOutcome(
  liveCmd: LiveCommand,
): LineParseOutcome {
  try {
    const line = liveCmd.raw;
    let command: ParsedCommand;
    switch (liveCmd.verb) {
      case "open_app": {
        const app = String(liveCmd.args.app ?? "").trim();
        if (!app) throw new Error("open_app name must not be empty");
        command = {
          line,
          verb: "open",
          category: "acting",
          args: [app],
          text: app,
        };
        break;
      }
      case "open_url": {
        const url = String(liveCmd.args.url ?? "").trim();
        if (!url) throw new Error("open_url target must not be empty");
        command = {
          line,
          verb: "open",
          category: "acting",
          args: [url],
          text: url,
        };
        break;
      }
      case "move": {
        const x = assertNorm1000(Number(liveCmd.args.x ?? 0), "X");
        const y = assertNorm1000(Number(liveCmd.args.y ?? 0), "Y");
        command = {
          line,
          verb: "move",
          category: "acting",
          args: [x, y],
          targetPoint: [x, y],
        };
        break;
      }
      case "click":
      case "right_click":
      case "double_click": {
        const x = assertNorm1000(Number(liveCmd.args.x ?? 0), "X");
        const y = assertNorm1000(Number(liveCmd.args.y ?? 0), "Y");
        const isDouble = liveCmd.verb === "double_click";
        const button =
          liveCmd.verb === "right_click"
            ? "right"
            : String(liveCmd.args.button ?? "left").toLowerCase();
        command = {
          line,
          verb: isDouble ? "double" : "click",
          category: "acting",
          args: isDouble ? [x, y] : [x, y, button],
          targetPoint: [x, y],
          clickCount: isDouble ? 2 : 1,
        };
        break;
      }
      case "drag": {
        const x1 = assertNorm1000(Number(liveCmd.args.x1 ?? 0), "X1");
        const y1 = assertNorm1000(Number(liveCmd.args.y1 ?? 0), "Y1");
        const x2 = assertNorm1000(Number(liveCmd.args.x2 ?? 0), "X2");
        const y2 = assertNorm1000(Number(liveCmd.args.y2 ?? 0), "Y2");
        command = {
          line,
          verb: "drag",
          category: "acting",
          args: [x1, y1, x2, y2],
          targetPoint: [x1, y1],
          endPoint: [x2, y2],
        };
        break;
      }
      case "mouse_down":
      case "mouse_up": {
        const x = assertNorm1000(Number(liveCmd.args.x ?? 0), "X");
        const y = assertNorm1000(Number(liveCmd.args.y ?? 0), "Y");
        command = {
          line,
          verb: liveCmd.verb === "mouse_down" ? "hold" : "release",
          category: "acting",
          args: ["mouse", "left"],
          keys: ["mouse:left"],
          targetPoint: [x, y],
        };
        break;
      }
      case "scroll": {
        const x = assertNorm1000(Number(liveCmd.args.x ?? 0), "X");
        const y = assertNorm1000(Number(liveCmd.args.y ?? 0), "Y");
        const dx = Number(liveCmd.args.dx ?? 0);
        const dy = Number(liveCmd.args.dy ?? 0);
        command = {
          line,
          verb: "scroll",
          category: "acting",
          args: [x, y, dx, dy],
          targetPoint: [x, y],
        };
        break;
      }
      case "type": {
        const text = String(liveCmd.args.text ?? "");
        if (!text) throw new Error("type text must not be empty");
        command = {
          line,
          verb: "type",
          category: "acting",
          args: [text],
          text,
        };
        break;
      }
      case "press":
      case "hotkey": {
        const parsedCombo = String(
          liveCmd.verb === "hotkey"
            ? (liveCmd.args.keys ?? "")
            : (liveCmd.args.key ?? ""),
        )
          .trim()
          .toLowerCase();
        const combo = extractLiteralPlusComboFromRaw(liveCmd.raw, parsedCombo);
        const keys = splitKeyCombo(combo);
        command = {
          line,
          verb: "press",
          category: "acting",
          args: [keys.join("+")],
          keys,
        };
        break;
      }
      case "hold_key":
      case "key_down":
      case "key_up": {
        const parsedCombo = String(liveCmd.args.key ?? "")
          .trim()
          .toLowerCase();
        const combo =
          liveCmd.verb === "hold_key"
            ? parsedCombo
            : extractLiteralPlusComboFromRaw(liveCmd.raw, parsedCombo);
        const keys = splitKeyCombo(combo);
        command = {
          line,
          verb: liveCmd.verb === "key_up" ? "release" : "hold",
          category: "acting",
          args: [keys.join("+")],
          keys,
        };
        break;
      }
      case "wait": {
        const ms = Number(liveCmd.args.ms ?? 300);
        command = {
          line,
          verb: "wait",
          category: "acting",
          args: [ms],
          waitMs: ms,
        };
        break;
      }
      case "noop": {
        command = {
          line,
          verb: "wait",
          category: "meta",
          args: [0],
          waitMs: 0,
        };
        break;
      }
      case "say": {
        const text = String(liveCmd.args.text ?? "");
        command = {
          line,
          verb: "say",
          category: "meta",
          args: [text],
          text,
        };
        break;
      }
      case "done": {
        const summary = String(liveCmd.args.summary ?? "Done");
        command = {
          line,
          verb: "done",
          category: "meta",
          args: [summary],
          text: summary,
        };
        break;
      }
      case "pen":
      case "marker":
      case "stroke": {
        const rawPts = Array.isArray(liveCmd.args.points)
          ? (liveCmd.args.points as readonly number[])
          : [];
        const points: Array<readonly [number, number]> = [];
        for (let i = 0; i + 1 < rawPts.length; i += 2) {
          const px = assertNorm1000(Number(rawPts[i] ?? 0), "X");
          const py = assertNorm1000(Number(rawPts[i + 1] ?? 0), "Y");
          points.push([px, py]);
        }
        if (liveCmd.kind === "gui") {
          const first = points[0] ?? [0, 0];
          const last = points[points.length - 1] ?? first;
          command = {
            line,
            verb: "drag",
            category: "acting",
            args: [first[0], first[1], last[0], last[1]],
            targetPoint: first,
            endPoint: last,
            points,
          };
        } else {
          command = {
            line,
            verb: "ink",
            category: "guide",
            tool: liveCmd.verb === "marker" ? "marker" : "pen",
            points,
            args: [
              liveCmd.verb === "marker" ? "marker" : "pen",
              ...points.flat(),
            ],
            ...(typeof liveCmd.args.color === "string"
              ? { inkColor: liveCmd.args.color }
              : {}),
          };
        }
        break;
      }
      case "circle":
      case "ellipse": {
        const cx = assertNorm1000(Number(liveCmd.args.cx ?? 0), "CX");
        const cy = assertNorm1000(Number(liveCmd.args.cy ?? 0), "CY");
        const rx =
          liveCmd.verb === "ellipse"
            ? assertDimNorm1000(
                Number(liveCmd.args.rx ?? liveCmd.args.r ?? Number.NaN),
                "RX",
              )
            : assertDimNorm1000(
                Number(liveCmd.args.r ?? liveCmd.args.rx ?? Number.NaN),
                "R",
              );
        const ry =
          liveCmd.verb === "ellipse"
            ? assertDimNorm1000(Number(liveCmd.args.ry ?? rx), "RY")
            : rx;
        if (liveCmd.kind === "gui") {
          if (cx - rx < 0 || cx + rx > 1000 || cy - ry < 0 || cy + ry > 1000) {
            throw new Error(
              `${liveCmd.verb} perimeter out of range [0, 1000]: cx=${String(cx)}, cy=${String(cy)}, rx=${String(rx)}, ry=${String(ry)}`,
            );
          }
          command = {
            line,
            verb: "drag",
            category: "acting",
            args: [cx, cy, cx, cy],
            targetPoint: [cx, cy],
            endPoint: [cx, cy],
          };
        } else {
          command = {
            line,
            verb: "circle",
            category: "guide",
            args: liveCmd.verb === "ellipse" ? [cx, cy, rx, ry] : [cx, cy, rx],
            targetPoint: [cx, cy],
            rect: [cx - rx, cy - ry, rx * 2, ry * 2],
            ...(typeof liveCmd.args.color === "string"
              ? { inkColor: liveCmd.args.color }
              : {}),
          };
        }
        break;
      }
      case "box": {
        const x = assertNorm1000(Number(liveCmd.args.x ?? 0), "X");
        const y = assertNorm1000(Number(liveCmd.args.y ?? 0), "Y");
        const w = assertDimNorm1000(Number(liveCmd.args.w ?? Number.NaN), "W");
        const h = assertDimNorm1000(Number(liveCmd.args.h ?? Number.NaN), "H");
        command = {
          line,
          verb: "highlight",
          category: "guide",
          args: [x, y, w, h],
          rect: [x, y, w, h],
          ...(typeof liveCmd.args.color === "string"
            ? { inkColor: liveCmd.args.color }
            : {}),
        };
        break;
      }
      case "arrow": {
        const x1 = assertNorm1000(Number(liveCmd.args.x1 ?? 0), "X1");
        const y1 = assertNorm1000(Number(liveCmd.args.y1 ?? 0), "Y1");
        const x2 = assertNorm1000(Number(liveCmd.args.x2 ?? 0), "X2");
        const y2 = assertNorm1000(Number(liveCmd.args.y2 ?? 0), "Y2");
        command = {
          line,
          verb: "arrow",
          category: "guide",
          args: [x1, y1, x2, y2],
          targetPoint: [x1, y1],
          endPoint: [x2, y2],
          ...(typeof liveCmd.args.color === "string"
            ? { inkColor: liveCmd.args.color }
            : {}),
        };
        break;
      }
      case "label":
      case "caption": {
        const x = assertNorm1000(Number(liveCmd.args.x ?? 500), "X");
        const y = assertNorm1000(Number(liveCmd.args.y ?? 500), "Y");
        const text = String(liveCmd.args.text ?? "");
        command = {
          line,
          verb: "label",
          category: "guide",
          args: [x, y, text],
          targetPoint: [x, y],
          text,
        };
        break;
      }
      case "clear": {
        command = {
          line,
          verb: "clear",
          category: "guide",
          args: [],
        };
        break;
      }
      case "switch_display": {
        const disp = String(liveCmd.args.display ?? "next");
        command = {
          line,
          verb: "inspect",
          category: "acting",
          args: [0, 0, 1000, 1000],
          rect: [0, 0, 1000, 1000],
          text: disp,
        };
        break;
      }
      case "escalate": {
        const reason = String(liveCmd.args.reason ?? "");
        command = {
          line,
          verb: "note",
          category: "meta",
          args: [reason],
          text: reason,
        };
        break;
      }
      default:
        throw new Error(`Unknown verb: ${liveCmd.verb}`);
    }
    return { ok: true, command };
  } catch (err) {
    const msg = err instanceof Error ? err.message : String(err);
    return {
      ok: false,
      line: liveCmd.raw,
      code: msg.includes("out of range")
        ? "COORDINATE_OUT_OF_RANGE"
        : "INVALID_ARGUMENTS",
      error: msg,
    };
  }
}

export interface GeminiLiveSocket {
  readonly isOpen: boolean;
  sendText(data: string): void;
  on(event: "text", listener: (data: string) => void): unknown;
  on(
    event: "close",
    listener: (info?: {
      readonly code?: number;
      readonly reason?: string;
    }) => void,
  ): unknown;
  on(event: "error", listener: (err: unknown) => void): unknown;
  close(code?: number, timeoutMs?: number): Promise<void>;
  abort(): void;
}

export interface GeminiLiveSocketConnectParams {
  readonly url: string;
  readonly headers: Readonly<Record<string, string>>;
  readonly proxyUrl?: string;
  readonly handshakeTimeoutMs: number;
  readonly allowInsecureLoopbackWsForTesting: boolean;
}

export type GeminiLiveSocketFactory = (
  params: GeminiLiveSocketConnectParams,
) => Promise<GeminiLiveSocket>;

export interface GeminiGatedActionLineEvent {
  readonly rawLine: string;
  /** The executor must recheck this after waiting for physical input. */
  readonly openCurrent?: () => boolean;
  readonly parsed: LineParseOutcome;
  readonly verdict: SafetyVerdict | undefined;
  readonly allowed: boolean;
  readonly blockedReason?: string;
}

/** Observers may omit a result. Dependent input requires an acknowledged open. */
export type GeminiActionResult = void | {
  readonly ok: boolean;
  /** Local capability. Never serialize a process or window identifier into a transcript. */
  readonly isOpenCurrent?: () => boolean;
};

type OpenRequest = ReturnType<typeof requestedOpens> & {
  completed: number;
  failure?: string;
  pendingWindow?: () => boolean;
};

function checkOpenTarget(
  request: OpenRequest,
  command: ParsedCommand,
  live: LiveCommand | undefined,
  os: LiveTargetOs,
): string | undefined {
  if (request.failure) return request.failure;
  if (request.ambiguous) return "open_target_ambiguous";
  if (live && isOpen(live)) {
    const expected = request.targets[request.completed];
    if (!expected || openCommandKey(live, os) !== openCommandKey(expected, os))
      return "open_target_mismatch";
  } else if (
    command.verb === "open" ||
    (command.category === "acting" &&
      command.verb !== "wait" &&
      (request.opensOnly || request.completed < request.leadingCount))
  ) {
    return "open_target_mismatch";
  }
}

export interface GeminiLiveEndpointConfig {
  readonly apiKey: string;
  readonly webSocketUrl?: string;
  readonly includeApiKeyQueryParam?: boolean;
  readonly model?: string;
  readonly voice?: string;
  readonly responseModalities?: readonly ("AUDIO" | "TEXT")[];
  readonly temperature?: number;
  readonly instructions?: string;
  readonly proxyUrl?: string;
  readonly trustedSystemProxyToken?: typeof SKYDIVE_TRUSTED_SYSTEM_PROXY_TOKEN;
  readonly loopbackTestToken?: typeof SKYDIVE_LOOPBACK_WS_TEST_TOKEN;
  readonly handshakeTimeoutMs?: number;
  readonly visualFrameDiffThreshold?: number;
  readonly videoMinIntervalMs?: number;
  readonly videoHeartbeatMs?: number;
  readonly contextWindowTargetTokens?: number;
  readonly initialResumptionHandle?: string;
  readonly maxReconnectAttempts?: number;
  readonly reconnectBaseDelayMs?: number;
  readonly socketFactory?: GeminiLiveSocketFactory;
  readonly now?: () => number;
}

export interface GeminiLiveProviderCallbacks extends Pick<
  RealtimeVoiceProviderCallbacks,
  | "sessionId"
  | "generation"
  | "targetOs"
  | "logger"
  | "getUserMode"
  | "onAudioDelta"
  | "isInputSuppressed"
  | "onSpeechStarted"
  | "onTranscript"
  | "onAssistantText"
  | "onConversation"
  | "onStopRequested"
  | "onError"
> {
  /** Mandatory SafetyGate instance (defaults to a fresh `SafetyGate()`). */
  readonly safetyGate?: SafetyGate;
  /** Optional hook to enrich the SafetyContext for each parsed command. */
  readonly getSafetyContext?: (
    command: ParsedCommand,
    rawLine: string,
    latestUserTranscript: string,
  ) => SafetyContext;
  /**
   * Mandatory post-SafetyGate receiver for every model-emitted line. Always
   * receives the `SafetyGate` verdict; `allowed` is true ONLY when
   * `verdict.outcome === "allow"`.
   */
  readonly onModelActionLine: (
    event: GeminiGatedActionLineEvent,
  ) => Promise<GeminiActionResult> | GeminiActionResult;
  /** Optional convenience hook invoked ONLY for SafetyGate-approved commands. */
  readonly onApprovedActionLine?: (
    command: ParsedCommand,
    verdict: SafetyVerdict,
  ) => Promise<void> | void;
  readonly onInterrupted?: () => void;
  readonly onTurnComplete?: () => void;
  readonly onSetupComplete?: () => void;
  readonly onSessionResumptionHandle?: (handle: string) => void;
}

export interface GeminiRealtimeVoiceProvider extends Omit<
  RealtimeVoiceProvider,
  "providerId"
> {
  readonly providerId: "gemini";
  readonly sessionResumptionHandle: string | undefined;
  sendMicPcm16AtRate(pcm: Uint8Array, sampleRate: number): void;
  sendVideoFrame(
    jpeg: Uint8Array,
    options?: {
      readonly lumaDiffRatio?: number;
      readonly force?: boolean;
    },
  ): boolean;
  sendClientTurn(
    text: string,
    frame?: { readonly jpeg: Uint8Array; readonly mimeType?: string },
  ): boolean;
  waitForActionQueue(): Promise<void>;
}

function isStrictLoopbackHost(rawHostname: string): boolean {
  const host = rawHostname.replace(/^\[|\]$/g, "").toLowerCase();
  return host === "127.0.0.1" || host === "::1";
}

function normalizeGeminiModelName(rawModel: string | undefined): string {
  const trimmed = rawModel?.trim();
  if (!trimmed) return GEMINI_LIVE_DEFAULT_MODEL;
  return trimmed.startsWith("models/") ? trimmed : `models/${trimmed}`;
}

export function buildGeminiLiveWebSocketUrl(
  cfg: Pick<
    GeminiLiveEndpointConfig,
    "apiKey" | "webSocketUrl" | "includeApiKeyQueryParam" | "loopbackTestToken"
  >,
): string {
  const apiKey = cfg.apiKey.trim();
  if (!apiKey || /[\r\n\0]/.test(apiKey)) {
    throw new Error("gemini_missing_api_key");
  }
  const rawUrl = cfg.webSocketUrl?.trim() || GEMINI_LIVE_DEFAULT_WS_URL;
  if (/[\r\n\0]/.test(rawUrl)) {
    throw new Error("gemini_invalid_url");
  }
  let parsed: URL;
  try {
    parsed = new URL(rawUrl);
  } catch {
    throw new Error("gemini_invalid_url");
  }
  if (
    !parsed.hostname ||
    parsed.username.length > 0 ||
    parsed.password.length > 0
  ) {
    throw new Error("gemini_disallowed_endpoint");
  }
  const allowLoopbackWs =
    cfg.loopbackTestToken === SKYDIVE_LOOPBACK_WS_TEST_TOKEN &&
    isStrictLoopbackHost(parsed.hostname);
  if (
    parsed.protocol !== "wss:" &&
    !(parsed.protocol === "ws:" && allowLoopbackWs)
  ) {
    throw new Error("gemini_disallowed_endpoint");
  }
  if (cfg.includeApiKeyQueryParam === true) {
    parsed.searchParams.set("key", apiKey);
  }
  return parsed.toString();
}

function parsePcmRateFromMimeType(mimeType: string): number {
  const match = /rate=(\d+)/i.exec(mimeType);
  if (!match?.[1]) return GEMINI_LIVE_OUTPUT_SAMPLE_RATE;
  const parsed = Number(match[1]);
  return Number.isFinite(parsed) && parsed >= 8_000 && parsed <= 96_000
    ? parsed
    : GEMINI_LIVE_OUTPUT_SAMPLE_RATE;
}

const defaultSocketFactory: GeminiLiveSocketFactory = async (params) =>
  TlsWebSocketClient.connect(params);

export class GeminiLiveVoiceProvider implements GeminiRealtimeVoiceProvider {
  readonly providerId = "gemini" as const;
  readonly #cfg: GeminiLiveEndpointConfig;
  readonly #cb: GeminiLiveProviderCallbacks;
  readonly #logger: SkydiveLogger;
  readonly #safetyGate: SafetyGate;
  readonly #targetOs: LiveTargetOs;
  readonly #socketFactory: GeminiLiveSocketFactory;
  readonly #now: () => number;
  readonly #resampler24To16 = new StreamingPcm16Resampler(
    SKYDIVE_COMPANION_MIC_SAMPLE_RATE,
    GEMINI_LIVE_INPUT_SAMPLE_RATE,
  );
  readonly #chunker16k = new Pcm16FrameChunker(GEMINI_16K_FRAME_BYTES);
  readonly #lineParser = new LineParser({ coordinateSpace: "norm1000" });
  readonly #frameDiffThreshold: number;
  readonly #videoMinIntervalMs: number;
  readonly #videoHeartbeatMs: number;
  readonly #maxReconnectAttempts: number;
  readonly #reconnectBaseDelayMs: number;

  #client: GeminiLiveSocket | undefined;
  #connecting: Promise<void> | undefined;
  #closed = false;
  #hibernated = false;
  #activeResponse = false;
  #setupComplete = false;
  #resumptionHandle: string | undefined;
  #lastVideoSentAtMs = Number.NEGATIVE_INFINITY;
  #inputTranscriptBuffer = "";
  #latestUserTranscript = "";
  #openRequest: OpenRequest | undefined;
  #assistantTextParts: string[] = [];
  #actionEpoch = 0;
  #actionQueue: Promise<void> = Promise.resolve();
  #reconnectAttempts = 0;
  #reconnecting = false;

  constructor(
    cfg: GeminiLiveEndpointConfig,
    callbacks: GeminiLiveProviderCallbacks,
  ) {
    // Validate URL and proxy eagerly so invalid configs fail fast.
    buildGeminiLiveWebSocketUrl(cfg);
    validateVoiceProxyUrl(cfg.proxyUrl, {
      trustedSystemProxyToken: cfg.trustedSystemProxyToken,
    });

    this.#cfg = cfg;
    this.#cb = callbacks;
    this.#logger = callbacks.logger ?? createNoopLogger();
    this.#safetyGate = callbacks.safetyGate ?? new SafetyGate();
    this.#targetOs = normalizeLiveTargetOs(callbacks.targetOs);
    this.#socketFactory = cfg.socketFactory ?? defaultSocketFactory;
    this.#now = cfg.now ?? (() => Date.now());
    this.#frameDiffThreshold =
      cfg.visualFrameDiffThreshold ?? DEFAULT_VISUAL_FRAME_DIFF_THRESHOLD;
    this.#videoMinIntervalMs = Math.max(
      0,
      cfg.videoMinIntervalMs ?? GEMINI_LIVE_VIDEO_MIN_INTERVAL_MS,
    );
    this.#videoHeartbeatMs = Math.max(
      this.#videoMinIntervalMs,
      cfg.videoHeartbeatMs ?? GEMINI_LIVE_VIDEO_HEARTBEAT_MS,
    );
    this.#maxReconnectAttempts = Math.max(
      0,
      Math.min(5, cfg.maxReconnectAttempts ?? 2),
    );
    this.#reconnectBaseDelayMs = Math.max(10, cfg.reconnectBaseDelayMs ?? 200);
    const initialHandle = cfg.initialResumptionHandle?.trim();
    if (initialHandle) {
      this.#resumptionHandle = initialHandle;
    }
  }

  get isConnected(): boolean {
    return Boolean(this.#client?.isOpen) && !this.#closed;
  }

  get isConnecting(): boolean {
    return this.#connecting !== undefined && !this.#closed;
  }

  get isHibernatedForIdle(): boolean {
    return this.#hibernated && !this.#closed;
  }

  get hasActiveResponse(): boolean {
    return this.#activeResponse;
  }

  get isSetupComplete(): boolean {
    return this.#setupComplete;
  }

  get sessionResumptionHandle(): string | undefined {
    return this.#resumptionHandle;
  }

  shouldForwardVisualFrame(lumaDiffRatio: number): boolean {
    if (this.#closed || this.#hibernated || !this.#client?.isOpen) {
      return false;
    }
    const elapsed = this.#now() - this.#lastVideoSentAtMs;
    if (this.#lastVideoSentAtMs === Number.NEGATIVE_INFINITY) {
      return true;
    }
    if (elapsed < this.#videoMinIntervalMs) {
      return false;
    }
    if (elapsed >= this.#videoHeartbeatMs) {
      return true;
    }
    return (
      Number.isFinite(lumaDiffRatio) &&
      lumaDiffRatio >= this.#frameDiffThreshold
    );
  }

  async connect(): Promise<void> {
    if (this.#closed) {
      throw new Error("gemini_live_closed");
    }
    if (this.#client?.isOpen) return;
    if (this.#connecting) return this.#connecting;

    const task = this.#openSocket();
    this.#connecting = task;
    try {
      await task;
      this.#hibernated = false;
      this.#reconnectAttempts = 0;
    } finally {
      if (this.#connecting === task) {
        this.#connecting = undefined;
      }
    }
  }

  /**
   * Streams 24 kHz companion microphone PCM16 audio by downsampling cleanly to
   * Gemini Live's native 16 kHz PCM16 `realtimeInput.audio` framing.
   */
  sendMicPcm16(pcm24k: Uint8Array): void {
    if (this.#closed || !this.#client?.isOpen) return;
    const evenBytes = pcm24k.byteLength & ~1;
    if (evenBytes < 2) return;
    const slice =
      evenBytes === pcm24k.byteLength ? pcm24k : pcm24k.subarray(0, evenBytes);
    const samples16k = this.#resampler24To16.pushBytes(slice);
    if (samples16k.length === 0) return;
    const pcm16k = int16ToBytesLE(samples16k);
    this.#emitChunked16kAudio(pcm16k);
  }

  /**
   * Streams PCM16 audio at an explicit input sample rate (avoiding extra
   * resampling when callers already supply 16 kHz PCM16).
   */
  sendMicPcm16AtRate(pcm: Uint8Array, sampleRate: number): void {
    if (this.#closed || !this.#client?.isOpen) return;
    const evenBytes = pcm.byteLength & ~1;
    if (evenBytes < 2) return;
    const slice =
      evenBytes === pcm.byteLength ? pcm : pcm.subarray(0, evenBytes);
    if (sampleRate === SKYDIVE_COMPANION_MIC_SAMPLE_RATE) {
      this.sendMicPcm16(slice);
      return;
    }
    const pcm16k =
      sampleRate === GEMINI_LIVE_INPUT_SAMPLE_RATE
        ? slice
        : resamplePcm16Bytes(slice, sampleRate, GEMINI_LIVE_INPUT_SAMPLE_RATE);
    this.#emitChunked16kAudio(pcm16k);
  }

  /**
   * Sends a throttled JPEG video frame via `realtimeInput.video`.
   * Enforces the 750 ms minimum interval and permits a 3 s static heartbeat.
   */
  sendVideoFrame(
    jpeg: Uint8Array,
    options?: {
      readonly lumaDiffRatio?: number;
      readonly force?: boolean;
    },
  ): boolean {
    if (this.#closed || !this.#client?.isOpen || jpeg.byteLength === 0) {
      return false;
    }
    const nowMs = this.#now();
    const isFirst = this.#lastVideoSentAtMs === Number.NEGATIVE_INFINITY;
    if (!isFirst && options?.force !== true) {
      const elapsed = nowMs - this.#lastVideoSentAtMs;
      if (elapsed < this.#videoMinIntervalMs) {
        return false;
      }
      if (
        elapsed < this.#videoHeartbeatMs &&
        options?.lumaDiffRatio !== undefined &&
        (!Number.isFinite(options.lumaDiffRatio) ||
          options.lumaDiffRatio < this.#frameDiffThreshold)
      ) {
        return false;
      }
    }

    this.#lastVideoSentAtMs = nowMs;
    this.#sendJson({
      realtimeInput: {
        video: {
          mimeType: "image/jpeg",
          data: Buffer.from(
            jpeg.buffer,
            jpeg.byteOffset,
            jpeg.byteLength,
          ).toString("base64"),
        },
      },
    });
    return true;
  }

  /**
   * Sends a structured `clientContent` turn (optional JPEG frame) for
   * closed-loop multi-step GUI continuation.
   */
  sendClientTurn(
    text: string,
    frame?: { readonly jpeg: Uint8Array; readonly mimeType?: string },
  ): boolean {
    const trimmed = text.trim();
    if (this.#closed || !this.#client?.isOpen || !trimmed) {
      return false;
    }
    const parts: Record<string, unknown>[] = [{ text: trimmed }];
    if (frame && frame.jpeg.byteLength > 0) {
      parts.push({
        inlineData: {
          mimeType: frame.mimeType ?? "image/jpeg",
          data: Buffer.from(
            frame.jpeg.buffer,
            frame.jpeg.byteOffset,
            frame.jpeg.byteLength,
          ).toString("base64"),
        },
      });
    }
    this.#sendJson({
      clientContent: {
        turns: [{ role: "user", parts }],
        turnComplete: true,
      },
    });
    return true;
  }

  handleAudioEnd(commit: boolean): void {
    if (this.#closed) {
      this.#resetAudioBuffers();
      return;
    }
    if (!commit) {
      this.#resetAudioBuffers();
      this.#inputTranscriptBuffer = "";
      this.bargeIn({ localSpeech: false });
      return;
    }
    if (!this.#client?.isOpen) {
      this.#resetAudioBuffers();
      return;
    }

    const tailSamples = this.#resampler24To16.flush();
    if (tailSamples.length > 0) {
      this.#emitChunked16kAudio(int16ToBytesLE(tailSamples));
    }
    const remainder = this.#chunker16k.flush();
    if (remainder && remainder.byteLength >= 2) {
      this.#send16kAudioChunk(remainder);
    }
    this.#sendJson({
      realtimeInput: {
        audioStreamEnd: true,
      },
    });
  }

  invalidatePendingInput(_reason?: "continue" | "user_takeover"): void {
    if (this.#closed) return;
    this.handleAudioEnd(false);
  }

  bargeIn(_options?: { readonly localSpeech?: boolean }): void {
    if (this.#closed) return;
    this.#actionEpoch += 1;
    this.#activeResponse = false;
    this.#lineParser.reset();
    this.#assistantTextParts = [];
  }

  note(text: string): void {
    const trimmed = text.trim();
    if (!trimmed || this.#closed || !this.#client?.isOpen) return;
    this.#sendJson({
      clientContent: {
        turns: [
          {
            role: "user",
            parts: [{ text: `[Screen context] ${trimmed}` }],
          },
        ],
        turnComplete: false,
      },
    });
  }

  abort(): void {
    this.#closed = true;
    this.#actionEpoch += 1;
    this.#activeResponse = false;
    this.#setupComplete = false;
    this.#resetAudioBuffers();
    this.#lineParser.reset();
    const client = this.#client;
    this.#client = undefined;
    client?.abort();
  }

  async close(timeoutMs = 200): Promise<void> {
    this.#closed = true;
    this.#actionEpoch += 1;
    this.#activeResponse = false;
    this.#setupComplete = false;
    this.#resetAudioBuffers();
    this.#lineParser.reset();
    const client = this.#client;
    this.#client = undefined;
    if (client) {
      await client.close(1000, timeoutMs).catch(() => {
        client.abort();
      });
    }
  }

  async waitForActionQueue(): Promise<void> {
    await this.#actionQueue;
  }

  async #openSocket(): Promise<void> {
    const url = buildGeminiLiveWebSocketUrl(this.#cfg);
    const validatedProxyUrl = validateVoiceProxyUrl(this.#cfg.proxyUrl, {
      trustedSystemProxyToken: this.#cfg.trustedSystemProxyToken,
    });
    const parsed = new URL(url);
    if (validatedProxyUrl && parsed.protocol !== "wss:") {
      throw new Error("realtime_invalid_proxy_url");
    }

    const ws = await this.#socketFactory({
      url,
      headers: {
        "x-goog-api-key": this.#cfg.apiKey.trim(),
      },
      proxyUrl: validatedProxyUrl,
      handshakeTimeoutMs: this.#cfg.handshakeTimeoutMs ?? 6_000,
      allowInsecureLoopbackWsForTesting:
        this.#cfg.loopbackTestToken === SKYDIVE_LOOPBACK_WS_TEST_TOKEN,
    });

    if (this.#closed) {
      ws.abort();
      throw new Error("gemini_live_closed");
    }

    const prev = this.#client;
    this.#client = ws;
    this.#setupComplete = false;
    if (prev && prev !== ws) {
      prev.abort();
    }

    // Pin socket listeners to the active socket instance.
    ws.on("text", (raw: string) => {
      if (this.#closed || this.#client !== ws) return;
      this.#handleServerMessage(raw);
    });
    ws.on("close", (info?: { readonly code?: number }) => {
      if (this.#client !== ws) return;
      this.#client = undefined;
      this.#setupComplete = false;
      this.#activeResponse = false;
      this.#lineParser.reset();
      if (!this.#closed && !this.#hibernated && info?.code !== 1000) {
        void this.#scheduleReconnect();
      }
    });
    ws.on("error", (err: unknown) => {
      if (this.#closed || this.#client !== ws) return;
      const code =
        err instanceof TlsWebSocketError ? err.code : "gemini_socket_error";
      this.#cb.onError(code, true);
    });

    this.#sendSetupFrame();
  }

  #sendSetupFrame(): void {
    const instructions =
      this.#cfg.instructions?.trim() || DEFAULT_GEMINI_LIVE_INSTRUCTIONS;
    const generationConfig: Record<string, unknown> = {
      responseModalities: this.#cfg.responseModalities ?? ["AUDIO"],
    };
    if (this.#cfg.voice?.trim()) {
      generationConfig.speechConfig = {
        voiceConfig: {
          prebuiltVoiceConfig: {
            voiceName: this.#cfg.voice.trim(),
          },
        },
      };
    }
    if (this.#cfg.temperature !== undefined) {
      generationConfig.temperature = this.#cfg.temperature;
    }

    const slidingWindow: Record<string, unknown> =
      this.#cfg.contextWindowTargetTokens !== undefined
        ? { targetTokens: String(this.#cfg.contextWindowTargetTokens) }
        : {};

    this.#sendJson({
      setup: {
        model: normalizeGeminiModelName(this.#cfg.model),
        generationConfig,
        systemInstruction: {
          parts: [{ text: instructions }],
        },
        inputAudioTranscription: {},
        contextWindowCompression: {
          slidingWindow,
        },
        sessionResumption: this.#resumptionHandle
          ? { handle: this.#resumptionHandle }
          : {},
      },
    });
  }

  async #scheduleReconnect(): Promise<void> {
    if (
      this.#closed ||
      this.#hibernated ||
      this.#reconnecting ||
      this.#reconnectAttempts >= this.#maxReconnectAttempts
    ) {
      return;
    }
    this.#reconnecting = true;
    this.#reconnectAttempts += 1;
    const delayMs =
      this.#reconnectBaseDelayMs * 2 ** (this.#reconnectAttempts - 1);
    await new Promise<void>((resolve) => {
      const timer = setTimeout(resolve, delayMs);
      timer.unref?.();
    });
    this.#reconnecting = false;
    if (this.#closed || this.#hibernated || this.#client?.isOpen) return;
    try {
      await this.connect();
    } catch (err) {
      this.#cb.onError(
        err instanceof Error ? err.message : "gemini_reconnect_failed",
        this.#reconnectAttempts < this.#maxReconnectAttempts,
      );
    }
  }

  #emitChunked16kAudio(pcm16k: Uint8Array): void {
    for (const frame of this.#chunker16k.push(pcm16k)) {
      this.#send16kAudioChunk(frame);
    }
  }

  #send16kAudioChunk(pcm16k: Uint8Array): void {
    this.#sendJson({
      realtimeInput: {
        audio: {
          mimeType: `audio/pcm;rate=${String(GEMINI_LIVE_INPUT_SAMPLE_RATE)}`,
          data: Buffer.from(
            pcm16k.buffer,
            pcm16k.byteOffset,
            pcm16k.byteLength,
          ).toString("base64"),
        },
      },
    });
  }

  #resetAudioBuffers(): void {
    this.#resampler24To16.reset();
    this.#chunker16k.reset();
  }

  #sendJson(payload: Record<string, unknown>): void {
    if (!this.#client?.isOpen || this.#closed) return;
    this.#client.sendText(JSON.stringify(payload));
  }

  #handleServerMessage(raw: string): void {
    let msg: Record<string, unknown>;
    try {
      const parsed = JSON.parse(raw) as unknown;
      if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
        return;
      }
      msg = parsed as Record<string, unknown>;
    } catch {
      this.#logger.warn("gemini_live_invalid_json");
      return;
    }

    if (msg.setupComplete !== undefined) {
      this.#setupComplete = true;
      this.#cb.onSetupComplete?.();
    }

    if (
      msg.sessionResumptionUpdate &&
      typeof msg.sessionResumptionUpdate === "object" &&
      !Array.isArray(msg.sessionResumptionUpdate)
    ) {
      const update = msg.sessionResumptionUpdate as Record<string, unknown>;
      if (
        update.resumable === true &&
        typeof update.newHandle === "string" &&
        update.newHandle.trim().length > 0
      ) {
        const handle = update.newHandle.trim();
        this.#resumptionHandle = handle;
        this.#cb.onSessionResumptionHandle?.(handle);
      }
    }

    if (
      msg.serverContent &&
      typeof msg.serverContent === "object" &&
      !Array.isArray(msg.serverContent)
    ) {
      this.#handleServerContent(msg.serverContent as Record<string, unknown>);
    }
  }

  #handleServerContent(content: Record<string, unknown>): void {
    if (content.interrupted === true) {
      this.#actionEpoch += 1;
      this.#activeResponse = false;
      this.#lineParser.reset();
      this.#assistantTextParts = [];
      this.#cb.onInterrupted?.();
      return;
    }

    if (
      content.inputTranscription &&
      typeof content.inputTranscription === "object" &&
      !Array.isArray(content.inputTranscription)
    ) {
      this.#handleInputTranscription(
        content.inputTranscription as Record<string, unknown>,
      );
    }

    if (
      content.modelTurn &&
      typeof content.modelTurn === "object" &&
      !Array.isArray(content.modelTurn)
    ) {
      // Model started responding: finalize any buffered user input transcript.
      this.#finalizeBufferedInputTranscript();
      this.#activeResponse = true;
      const modelTurn = content.modelTurn as Record<string, unknown>;
      const parts = Array.isArray(modelTurn.parts) ? modelTurn.parts : [];
      for (const rawPart of parts) {
        if (!rawPart || typeof rawPart !== "object" || Array.isArray(rawPart)) {
          continue;
        }
        this.#handleModelPart(rawPart as Record<string, unknown>);
      }
    }

    if (content.turnComplete === true) {
      this.#finalizeBufferedInputTranscript();
      const flushed = this.#lineParser.flush();
      for (const outcome of flushed) {
        this.#enqueueGatedOutcome(outcome, this.#actionEpoch);
      }
      const assistantText = this.#assistantTextParts.join("").trim();
      this.#assistantTextParts = [];
      if (assistantText) {
        this.#cb.onAssistantText(assistantText);
        if (this.#latestUserTranscript) {
          this.#cb.onConversation?.(this.#latestUserTranscript, assistantText);
        }
      }
      this.#activeResponse = false;
      this.#cb.onTurnComplete?.();
    }
  }

  #handleInputTranscription(tx: Record<string, unknown>): void {
    if (this.#cb.isInputSuppressed?.() === true) {
      this.#inputTranscriptBuffer = "";
      return;
    }
    const delta = typeof tx.text === "string" ? tx.text : "";
    const finished = tx.finished === true;
    const wasEmpty = this.#inputTranscriptBuffer.length === 0;

    if (delta) {
      if (wasEmpty) {
        this.#cb.onSpeechStarted();
      }
      this.#inputTranscriptBuffer += delta;
      const partial = this.#inputTranscriptBuffer.trim();
      if (partial && !finished) {
        this.#cb.onTranscript(partial, false);
      }
    }

    if (finished) {
      this.#finalizeBufferedInputTranscript();
    }
  }

  #finalizeBufferedInputTranscript(): void {
    const finalText = this.#inputTranscriptBuffer.trim();
    this.#inputTranscriptBuffer = "";
    if (!finalText) return;
    this.#latestUserTranscript = finalText;
    const intent = requestedOpens(finalText, this.#targetOs);
    this.#openRequest =
      intent.targets.length || intent.ambiguous || intent.surfaceOnly
        ? { ...intent, completed: 0 }
        : undefined;
    this.#cb.onTranscript(finalText, true);
  }

  #handleModelPart(part: Record<string, unknown>): void {
    if (
      part.inlineData &&
      typeof part.inlineData === "object" &&
      !Array.isArray(part.inlineData)
    ) {
      const inline = part.inlineData as Record<string, unknown>;
      const mimeType =
        typeof inline.mimeType === "string" ? inline.mimeType : "";
      const data = typeof inline.data === "string" ? inline.data : "";
      if (mimeType.toLowerCase().startsWith("audio/pcm") && data) {
        const rawBytes = new Uint8Array(Buffer.from(data, "base64"));
        const even = rawBytes.byteLength & ~1;
        if (even >= 2) {
          const pcm =
            even === rawBytes.byteLength
              ? rawBytes
              : rawBytes.subarray(0, even);
          const rate = parsePcmRateFromMimeType(mimeType);
          const pcm24k =
            rate === GEMINI_LIVE_OUTPUT_SAMPLE_RATE
              ? pcm
              : resamplePcm16Bytes(pcm, rate, GEMINI_LIVE_OUTPUT_SAMPLE_RATE);
          this.#cb.onAudioDelta(pcm24k);
        }
      }
    }

    if (typeof part.text === "string" && part.text.length > 0) {
      this.#assistantTextParts.push(part.text);
      const outcomes = this.#lineParser.push(part.text);
      const epoch = this.#actionEpoch;
      for (const outcome of outcomes) {
        this.#enqueueGatedOutcome(outcome, epoch);
      }
    }
  }

  #enqueueGatedOutcome(rawOutcome: LineParseOutcome, epoch: number): void {
    // A later transcript may arrive before this line leaves the action queue.
    const transcript = this.#latestUserTranscript;
    const request = this.#openRequest;
    const rawLine = rawOutcome.ok ? rawOutcome.command.line : rawOutcome.line;
    const live = parseLiveCommand(rawLine);
    const outcome = (() => {
      if (!rawOutcome.ok || rawOutcome.command.category !== "acting") {
        const liveCmd =
          live ??
          (!rawOutcome.ok ? rescueLiteralPlusKeyCommand(rawLine) : undefined);
        if (liveCmd && (!rawOutcome.ok || liveCmd.kind === "gui")) {
          return liveCommandToParsedOutcome(liveCmd);
        }
      }
      return rawOutcome;
    })();
    this.#actionQueue = this.#actionQueue
      .then(async () => {
        if (this.#closed || epoch !== this.#actionEpoch) {
          return;
        }
        if (!outcome.ok) {
          await this.#cb.onModelActionLine({
            rawLine: outcome.line,
            parsed: outcome,
            verdict: undefined,
            allowed: false,
            blockedReason: outcome.code,
          });
          return;
        }

        const mode: SkydiveMode = this.#cb.getUserMode();
        const safetyCtx: SafetyContext = this.#cb.getSafetyContext
          ? this.#cb.getSafetyContext(
              outcome.command,
              outcome.command.line,
              transcript,
            )
          : {
              mode,
              userRequest: transcript || undefined,
            };

        // Mandatory SafetyGate evaluation: NEVER bypass SafetyGate.
        const verdict = await this.#safetyGate.assess(
          outcome.command,
          safetyCtx,
        );

        if (this.#closed || epoch !== this.#actionEpoch) {
          return;
        }

        if (request) {
          request.failure = checkOpenTarget(
            request,
            outcome.command,
            live,
            this.#targetOs,
          );
        }
        const opening = request && live && isOpen(live);
        const binding =
          !opening && outcome.command.category === "acting"
            ? request?.pendingWindow
            : undefined;
        const openCurrent =
          request && (opening || binding)
            ? () =>
                !this.#closed &&
                epoch === this.#actionEpoch &&
                this.#openRequest === request &&
                (!binding || binding())
            : undefined;
        if (request && !request.failure && openCurrent?.() === false)
          request.failure = "open_not_observed";
        const allowed = verdict.outcome === "allow" && !request?.failure;
        const blockedReason = allowed
          ? undefined
          : (request?.failure ?? verdict.reason);
        // Keep the queue closed to dependent writes on a failed or missing receipt.
        if (opening && !request.failure) request.failure = "open_not_observed";
        const result = await this.#cb.onModelActionLine({
          rawLine: outcome.command.line,
          parsed: outcome,
          verdict,
          allowed,
          blockedReason,
          ...(openCurrent ? { openCurrent } : {}),
        });
        if (opening && allowed && result?.ok) {
          request.completed++;
          request.failure = undefined;
          // Acknowledging the launch alone cannot authorize a later write.
          request.pendingWindow = result.isOpenCurrent ?? (() => false);
        } else if (request && binding && allowed) {
          if (!result?.ok) request.failure = "open_not_observed";
          else if (live && consumesOpenProof(live))
            request.pendingWindow = undefined;
        }

        if (allowed && this.#cb.onApprovedActionLine) {
          await this.#cb.onApprovedActionLine(outcome.command, verdict);
        }
      })
      .catch((err) => {
        this.#logger.error("gemini_action_gate_error", {
          error: err instanceof Error ? err.message : String(err),
        });
        this.#cb.onError("gemini_action_gate_error", false);
      });
  }
}
