export interface BrandViolation {
  file: string;
  line: number;
  token: string;
  preview: string;
}

export interface BrandScanOptions {
  roots?: readonly string[];
  skipDirs?: ReadonlySet<string> | readonly string[];
  skipFiles?: ReadonlySet<string> | readonly string[];
  tokens?: readonly (string | readonly string[])[];
}

export interface BrandScanResult {
  ok: boolean;
  violations: BrandViolation[];
}

export function scanDirectoryForForbiddenTokens(
  rootDir: string,
  options?: BrandScanOptions,
): BrandScanResult;
