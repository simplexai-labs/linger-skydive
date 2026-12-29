export type BenchmarkTargetOs = "macos" | "windows" | "linux";
export type BenchmarkArenaLang = "zh" | "en";

export interface VlmEndpointInput {
  readonly byokPath?: string;
  readonly baseUrl?: string;
  readonly model?: string;
  readonly apiKey?: string;
}

export interface ResolvedVlmEndpoint {
  readonly baseUrl: string;
  readonly safeEndpoint: string;
  readonly model: string;
  readonly apiKey: string;
  readonly byokPath?: string;
  readonly coordinateSpace: "auto" | "pixels" | "norm1000";
  readonly modelOverridden: boolean;
  readonly source: "cli" | "byok" | "env";
}

export interface GroundingManifestItem {
  readonly idx?: number;
  readonly id: string;
  readonly jpeg?: string;
  readonly jpeg_path?: string;
  readonly image_path?: string;
  readonly image?: string;
  readonly origW: number;
  readonly origH: number;
  readonly instruction: string;
  readonly box_type: string;
  readonly box_coordinates: readonly number[];
  readonly buckets?: readonly string[];
}

export interface LoadedGroundingManifest {
  readonly manifestPath: string;
  readonly suite: string;
  readonly seed: number | string | null;
  readonly items: readonly GroundingManifestItem[];
}

export interface PairedMcNemarResult {
  readonly nPaired: number;
  readonly refOnly: number;
  readonly targetOnly: number;
  readonly net: number;
  readonly p: number;
}

export interface LoadedPlaywrightResult {
  readonly playwright: {
    readonly chromium: {
      launch(options?: {
        readonly headless?: boolean;
        readonly executablePath?: string;
      }): Promise<unknown>;
    };
  };
  readonly entryPath: string;
}

export declare const REPO_ROOT: string;
export declare const DEFAULT_CORE_DIST: string;
export declare const DEFAULT_BYOK_PATH: string;

export function clamp(value: number, lo: number, hi: number): number;
export function clampRoiRect(
  roi: readonly number[],
  width: number,
  height: number,
): {
  readonly rx: number;
  readonly ry: number;
  readonly rw: number;
  readonly rh: number;
};
export function median(values: readonly number[]): number;
export function mean(values: readonly number[]): number;
export function hostDescriptor(): string;
export function defaultTargetOs(platform?: NodeJS.Platform): BenchmarkTargetOs;
export function validateTargetOs(raw: string): BenchmarkTargetOs;
export function validateArenaLang(raw: string): BenchmarkArenaLang;
export function pickSocketTempBase(
  sysTmp?: string,
  prefix?: string,
  uid?: string,
  platform?: NodeJS.Platform,
  hasRootTmp?: boolean,
): string;
export function makeSocketTempDir(prefix?: string): string;
export function normalizeBaseUrl(
  rawBaseUrl: string,
  rawPathPrefix?: string,
): string;
export function sanitizeUrlForReport(rawUrl: string): string;
export function resolveVlmEndpoint(
  options?: VlmEndpointInput,
  env?: Readonly<Record<string, string | undefined>>,
): ResolvedVlmEndpoint;
export function resolvePlaywrightEntryPath(
  customPath?: string,
  env?: Readonly<Record<string, string | undefined>>,
): string | undefined;
export function loadPlaywright(
  customPath?: string,
  env?: Readonly<Record<string, string | undefined>>,
): Promise<LoadedPlaywrightResult>;
export function resolveChromiumExecutable(
  customPath?: string,
  env?: Readonly<Record<string, string | undefined>>,
): string | undefined;
export function loadGroundingManifest(
  manifestPath: string,
): LoadedGroundingManifest;
export function resolveManifestImagePath(
  manifestPath: string,
  item: Pick<GroundingManifestItem, "jpeg_path" | "image_path" | "image">,
): string | undefined;
export function loadItemJpegBuffer(
  manifestPath: string,
  item: GroundingManifestItem,
): Buffer;
export function wilsonCi95(
  passed: number,
  total: number,
  z?: number,
): [number, number];
export function pairedMcNemarExact(
  refMap: Readonly<Record<string, boolean>> | null | undefined,
  targetMap: Readonly<Record<string, boolean>> | null | undefined,
): PairedMcNemarResult;
export function officialGroundingScore(
  point: readonly [number, number] | null,
  sample: Pick<GroundingManifestItem, "box_type" | "box_coordinates"> | null,
  options?: { readonly abstained?: boolean },
): boolean;
export function validateSafeTag(tag: string): string;

export function groundingOutcome(
  turn:
    | {
        status?: string;
        reason?: string;
        ok?: boolean;
        parseErrors?: readonly unknown[];
        errorCode?: string;
        cancelledReason?: string;
      }
    | undefined,
  clicks: number,
  actions: number,
): "point" | "refusal" | "clarification" | "no_action" | "error";
export function configuredModel(config?: {
  readonly model_id?: string;
  readonly model?: string;
}): string;
export function unavailableShell(): Promise<{
  ok: false;
  summary: string;
  reason: string;
}>;
export interface DesktopPromptProfile {
  readonly fastMaxTokens: number;
  readonly postActionSettleMs: number;
  readonly postActionFreshTimeoutMs: number;
  readonly promptPolicy: string;
  readonly desktopMaxSteps: number;
  readonly systemPromptSha256: string;
  readonly targetOs: BenchmarkTargetOs;
  readonly coordinateSpace: "pixels" | "norm1000";
}
export function desktopPromptProfile(
  core: Pick<
    typeof import("../../packages/core/dist/index.js"),
    "buildLiveSystemPrompt" | "resolveEffectiveCoordinateSpace" | "LIVE_PARAMS"
  >,
  targetOs: BenchmarkTargetOs,
  endpoint: {
    readonly model: string;
    readonly coordinateSpace?: "auto" | "pixels" | "norm1000";
  },
): DesktopPromptProfile;
export function matchesPromptProfile(
  report: unknown,
  expected: DesktopPromptProfile,
): boolean;

export class DesktopPromptMismatchError extends Error {}
export function assertDesktopSystemPrompt(
  host: {
    readonly loop: { readonly ledger: { readonly systemPrompt: string } };
  },
  profile: DesktopPromptProfile,
): void;
