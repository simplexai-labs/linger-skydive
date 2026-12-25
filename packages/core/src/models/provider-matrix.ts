import type { SkydiveModelProvider } from "./adapters.js";

export type ProviderProfileKey =
  | "local-vllm"
  | "polystrata"
  | "openai"
  | "anthropic"
  | "gemini"
  | "codex-cli"
  | "openai-compatible";

export type PrefixCacheMode =
  | "automatic"
  | "explicit_breakpoints"
  | "unverified"
  | "none";

export type StructuredOutputMode =
  | "guided_json"
  | "json_schema"
  | "tool_use"
  | "response_schema"
  | "text_repair";

export interface ProviderCapabilityProfile {
  readonly key: ProviderProfileKey;
  readonly prefixCacheMode: PrefixCacheMode;
  readonly structuredOutputMode: StructuredOutputMode;
  readonly maxInlineFrames: number;
  readonly allowProactiveWatchByDefault: boolean;
  readonly supportsDualTemplatePrefill: boolean;
  readonly pruneImagesAfterTask: boolean;
  readonly defaultTaskTokenBudget: number;
  readonly defaultDailyTokenBudget: number;
}

export const PROVIDER_CAPABILITY_MATRIX: Readonly<
  Record<ProviderProfileKey, ProviderCapabilityProfile>
> = {
  "local-vllm": {
    key: "local-vllm",
    prefixCacheMode: "automatic",
    structuredOutputMode: "guided_json",
    maxInlineFrames: 16,
    allowProactiveWatchByDefault: true,
    supportsDualTemplatePrefill: true,
    pruneImagesAfterTask: false,
    defaultTaskTokenBudget: 2_000_000,
    defaultDailyTokenBudget: 20_000_000,
  },
  polystrata: {
    key: "polystrata",
    prefixCacheMode: "automatic",
    structuredOutputMode: "guided_json",
    maxInlineFrames: 16,
    allowProactiveWatchByDefault: true,
    supportsDualTemplatePrefill: true,
    pruneImagesAfterTask: false,
    defaultTaskTokenBudget: 2_000_000,
    defaultDailyTokenBudget: 20_000_000,
  },
  openai: {
    key: "openai",
    prefixCacheMode: "automatic",
    structuredOutputMode: "json_schema",
    maxInlineFrames: 6,
    allowProactiveWatchByDefault: false,
    supportsDualTemplatePrefill: false,
    pruneImagesAfterTask: true,
    defaultTaskTokenBudget: 250_000,
    defaultDailyTokenBudget: 2_000_000,
  },
  anthropic: {
    key: "anthropic",
    prefixCacheMode: "explicit_breakpoints",
    structuredOutputMode: "tool_use",
    maxInlineFrames: 6,
    allowProactiveWatchByDefault: false,
    supportsDualTemplatePrefill: false,
    pruneImagesAfterTask: true,
    defaultTaskTokenBudget: 250_000,
    defaultDailyTokenBudget: 2_000_000,
  },
  gemini: {
    key: "gemini",
    prefixCacheMode: "automatic",
    structuredOutputMode: "response_schema",
    maxInlineFrames: 6,
    allowProactiveWatchByDefault: false,
    supportsDualTemplatePrefill: false,
    pruneImagesAfterTask: true,
    defaultTaskTokenBudget: 300_000,
    defaultDailyTokenBudget: 2_500_000,
  },
  "codex-cli": {
    key: "codex-cli",
    prefixCacheMode: "automatic",
    structuredOutputMode: "text_repair",
    maxInlineFrames: 4,
    allowProactiveWatchByDefault: false,
    supportsDualTemplatePrefill: false,
    pruneImagesAfterTask: true,
    defaultTaskTokenBudget: 300_000,
    defaultDailyTokenBudget: 2_500_000,
  },
  "openai-compatible": {
    key: "openai-compatible",
    prefixCacheMode: "unverified",
    structuredOutputMode: "text_repair",
    maxInlineFrames: 4,
    allowProactiveWatchByDefault: false,
    supportsDualTemplatePrefill: false,
    pruneImagesAfterTask: true,
    defaultTaskTokenBudget: 200_000,
    defaultDailyTokenBudget: 1_500_000,
  },
};

function parseHostname(baseUrl: string | undefined): string | undefined {
  if (!baseUrl) return undefined;
  const trimmed = baseUrl.trim();
  if (trimmed.length === 0) return undefined;
  try {
    const parsed = new URL(trimmed);
    const rawHost = parsed.hostname.toLowerCase();
    return rawHost.startsWith("[") && rawHost.endsWith("]")
      ? rawHost.slice(1, -1)
      : rawHost;
  } catch {
    return undefined;
  }
}

function isLoopbackHost(hostname: string): boolean {
  return (
    hostname === "localhost" ||
    hostname === "127.0.0.1" ||
    hostname === "::1" ||
    hostname === "0.0.0.0" ||
    hostname.endsWith(".localhost") ||
    /^127(?:\.\d{1,3}){3}$/.test(hostname)
  );
}

function isPrivateLanHost(hostname: string): boolean {
  if (hostname.endsWith(".local")) return true;
  if (
    hostname.startsWith("fc") ||
    hostname.startsWith("fd") ||
    hostname.startsWith("fe80:")
  ) {
    return true;
  }
  const ipv4 = /^(\d{1,3})\.(\d{1,3})\.(\d{1,3})\.(\d{1,3})$/.exec(hostname);
  if (!ipv4) return false;
  const a = Number(ipv4[1]);
  const b = Number(ipv4[2]);
  const c = Number(ipv4[3]);
  const d = Number(ipv4[4]);
  if (a > 255 || b > 255 || c > 255 || d > 255) return false;
  if (a === 10) return true;
  if (a === 192 && b === 168) return true;
  if (a === 172 && b >= 16 && b <= 31) return true;
  return false;
}

function isSelfHostedFastHost(hostname: string): boolean {
  return isLoopbackHost(hostname) || isPrivateLanHost(hostname);
}
function isPolyStrataHost(hostname: string): boolean {
  return (
    hostname === "polystrata" ||
    hostname === "polystrata.ai" ||
    hostname.endsWith(".polystrata.ai") ||
    hostname === "polystrata.dev" ||
    hostname.endsWith(".polystrata.dev") ||
    hostname === "polystrata.internal" ||
    hostname.endsWith(".polystrata.internal") ||
    hostname.includes("polystrata")
  );
}

/**
 * Classifies a provider + optional endpoint base URL deterministically into its
 * runtime capability and safety budget profile.
 */
export function resolveProviderProfile(
  provider: SkydiveModelProvider | ProviderProfileKey | (string & {}),
  baseUrl?: string,
): ProviderCapabilityProfile {
  const normalized = provider.trim().toLowerCase();
  const hostname = parseHostname(baseUrl);

  if (normalized === "polystrata") {
    return PROVIDER_CAPABILITY_MATRIX.polystrata;
  }
  if (normalized === "local-vllm") {
    return PROVIDER_CAPABILITY_MATRIX["local-vllm"];
  }
  if (normalized === "anthropic") {
    return PROVIDER_CAPABILITY_MATRIX.anthropic;
  }
  if (normalized === "gemini") {
    return PROVIDER_CAPABILITY_MATRIX.gemini;
  }
  if (normalized === "codex-cli") {
    return PROVIDER_CAPABILITY_MATRIX["codex-cli"];
  }

  if (hostname) {
    if (isPolyStrataHost(hostname)) {
      return PROVIDER_CAPABILITY_MATRIX.polystrata;
    }
    if (isSelfHostedFastHost(hostname)) {
      return PROVIDER_CAPABILITY_MATRIX["local-vllm"];
    }
    if (hostname === "api.openai.com" || hostname.endsWith(".openai.com")) {
      return PROVIDER_CAPABILITY_MATRIX.openai;
    }
    if (
      hostname === "api.anthropic.com" ||
      hostname.endsWith(".anthropic.com")
    ) {
      return PROVIDER_CAPABILITY_MATRIX.anthropic;
    }
    if (
      hostname === "generativelanguage.googleapis.com" ||
      hostname.endsWith(".googleapis.com")
    ) {
      return PROVIDER_CAPABILITY_MATRIX.gemini;
    }
  }

  if (normalized === "openai") {
    return PROVIDER_CAPABILITY_MATRIX.openai;
  }

  return PROVIDER_CAPABILITY_MATRIX["openai-compatible"];
}

export interface TokenBudgetGuardOptions {
  readonly taskTokenBudget: number;
  readonly dailyTokenBudget: number;
  readonly nowMs?: () => number;
}

export interface TokenBudgetStatus {
  readonly allowed: boolean;
  readonly reason?: "task_budget_exceeded" | "daily_budget_exceeded";
  readonly taskTokensUsed: number;
  readonly taskTokenBudget: number;
  readonly dailyTokensUsed: number;
  readonly dailyTokenBudget: number;
  readonly utcDayKey: string;
}

function formatUtcDayKey(timestampMs: number): string {
  return new Date(timestampMs).toISOString().slice(0, 10);
}

/**
 * Tracks cumulative per-task and UTC-daily token consumption with injectable
 * clock support so cloud BYOK automation loops cannot run away in cost.
 */
export class TokenBudgetGuard {
  private readonly taskTokenBudgetValue: number;
  private readonly dailyTokenBudgetValue: number;
  private readonly nowMs: () => number;

  private taskTokensUsedValue = 0;
  private dailyTokensUsedValue = 0;
  private currentUtcDayKey: string;

  constructor(options: TokenBudgetGuardOptions) {
    this.taskTokenBudgetValue = Math.max(
      0,
      Math.floor(options.taskTokenBudget),
    );
    this.dailyTokenBudgetValue = Math.max(
      0,
      Math.floor(options.dailyTokenBudget),
    );
    this.nowMs = options.nowMs ?? (() => Date.now());
    this.currentUtcDayKey = formatUtcDayKey(this.nowMs());
  }

  static fromProfile(
    profile: ProviderCapabilityProfile,
    overrides: Partial<TokenBudgetGuardOptions> = {},
  ): TokenBudgetGuard {
    return new TokenBudgetGuard({
      taskTokenBudget:
        overrides.taskTokenBudget ?? profile.defaultTaskTokenBudget,
      dailyTokenBudget:
        overrides.dailyTokenBudget ?? profile.defaultDailyTokenBudget,
      ...(overrides.nowMs ? { nowMs: overrides.nowMs } : {}),
    });
  }

  /**
   * Checks whether budget remains (optionally verifying an anticipated token increment).
   */
  checkBudget(additionalTokens = 0): TokenBudgetStatus {
    this.rolloverIfNewUtcDay();
    const extra =
      typeof additionalTokens === "number" &&
      Number.isFinite(additionalTokens) &&
      additionalTokens > 0
        ? Math.floor(additionalTokens)
        : 0;

    const taskExceeded =
      this.taskTokenBudgetValue > 0 &&
      (extra === 0
        ? this.taskTokensUsedValue >= this.taskTokenBudgetValue
        : this.taskTokensUsedValue + extra > this.taskTokenBudgetValue);

    const dailyExceeded =
      this.dailyTokenBudgetValue > 0 &&
      (extra === 0
        ? this.dailyTokensUsedValue >= this.dailyTokenBudgetValue
        : this.dailyTokensUsedValue + extra > this.dailyTokenBudgetValue);

    const reason = taskExceeded
      ? "task_budget_exceeded"
      : dailyExceeded
        ? "daily_budget_exceeded"
        : undefined;

    return {
      allowed: reason === undefined,
      ...(reason !== undefined ? { reason } : {}),
      taskTokensUsed: this.taskTokensUsedValue,
      taskTokenBudget: this.taskTokenBudgetValue,
      dailyTokensUsed: this.dailyTokensUsedValue,
      dailyTokenBudget: this.dailyTokenBudgetValue,
      utcDayKey: this.currentUtcDayKey,
    };
  }

  /**
   * Records consumed tokens against both the active task and UTC-daily totals.
   */
  recordTokens(tokens: number): TokenBudgetStatus {
    this.rolloverIfNewUtcDay();
    if (typeof tokens === "number" && Number.isFinite(tokens) && tokens > 0) {
      const increment = Math.floor(tokens);
      this.taskTokensUsedValue += increment;
      this.dailyTokensUsedValue += increment;
    }
    return this.checkBudget();
  }

  /**
   * Resets per-task consumption while preserving UTC-daily totals.
   */
  resetTask(): void {
    this.rolloverIfNewUtcDay();
    this.taskTokensUsedValue = 0;
  }

  private rolloverIfNewUtcDay(): void {
    const today = formatUtcDayKey(this.nowMs());
    if (today !== this.currentUtcDayKey) {
      this.currentUtcDayKey = today;
      this.dailyTokensUsedValue = 0;
    }
  }
}
