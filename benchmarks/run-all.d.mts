import type {
  BenchmarkArenaLang,
  BenchmarkTargetOs,
  DesktopPromptProfile,
} from "./shared/runtime-config.d.mts";

export interface BenchCliOptions {
  readonly tag: string;
  readonly onlyRaw: string;
  readonly suites: readonly string[];
  readonly byokPath: string;
  readonly baseUrl: string;
  readonly model: string;
  readonly apiKey: string;
  readonly dataDir: string;
  readonly screenspotManifest: string;
  readonly osworldgManifest: string;
  readonly arenaRoot: string;
  readonly outDir: string;
  readonly playwrightModule: string;
  readonly chromiumExecutable: string;
  readonly targetOs: BenchmarkTargetOs;
  readonly arenaLang: BenchmarkArenaLang;
  readonly arenaSeed: string;
  readonly arenaMaxSteps: number;
  readonly arenaTaskTimeoutMs: number;
  readonly arenaStepTimeoutMs: number;
  readonly arenaTasks: string;
  readonly compareDir: string;
  readonly compareTag: string;
  readonly skipMissingDatasets: boolean;
  readonly force: boolean;
  readonly ax: "on" | "off";
  readonly trace: boolean;
  readonly dryRun: boolean;
  readonly coreDist: string;
  readonly help: boolean;
}

export interface BenchSummaryRow {
  readonly suite: string;
  readonly score: string;
  readonly ci: string;
  readonly telemetry: string;
  readonly mcnemar: string;
}

export interface BenchSummaryReport extends Partial<DesktopPromptProfile> {
  readonly tag: string;
  readonly generated_at: string;
  readonly host_machine: string;
  readonly model: string;
  readonly endpoint: string;
  readonly out_files?: Readonly<Record<string, string>>;
  readonly rows: readonly BenchSummaryRow[];
}

export function parseBenchArgs(
  argv: readonly string[],
  env?: Readonly<Record<string, string | undefined>>,
): BenchCliOptions;
export function expandSuites(raw: string): string[];
export function resolveExternalDatasets(opts: BenchCliOptions): {
  readonly screenspotManifest: string;
  readonly osworldgManifest: string;
  readonly arenaRoot: string;
};
export function formatSummaryMarkdown(summary: BenchSummaryReport): string;
