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
  tokenHashes?: ReadonlySet<string> | readonly string[];
  subwindowLengths?: readonly number[];
  fingerprintHashes?: ReadonlySet<string> | readonly string[];
}

export interface BrandScanResult {
  ok: boolean;
  violations: BrandViolation[];
}

export declare const FORBIDDEN_TOKEN_SHA256: ReadonlySet<string>;
export declare const FORBIDDEN_FINGERPRINT_SHA256: ReadonlySet<string>;

export function sha256Hex(text: string): string;
export function normalizeSentenceFingerprint(line: string): string;

export function scanDirectoryForForbiddenTokens(
  rootDir: string,
  options?: BrandScanOptions,
): BrandScanResult;
