import { execFileSync } from "node:child_process";
import { mkdtempSync, mkdirSync, rmSync, writeFileSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { afterEach, describe, expect, it } from "vitest";
import {
  FORBIDDEN_FINGERPRINT_SHA256,
  FORBIDDEN_TOKEN_SHA256,
  normalizeSentenceFingerprint,
  scanDirectoryForForbiddenTokens,
  sha256Hex,
} from "../scripts/check-brand.mjs";

const repoRoot = path.resolve(
  path.dirname(fileURLToPath(import.meta.url)),
  "..",
);

const tempDirs: string[] = [];

function createTempWorkspace(): string {
  const dir = mkdtempSync(path.join(os.tmpdir(), "skydive-brand-gate-"));
  tempDirs.push(dir);
  return dir;
}

afterEach(() => {
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop();
    if (dir !== undefined) {
      rmSync(dir, { recursive: true, force: true });
    }
  }
});

describe("check:brand SHA-256 & sentence-fingerprint full-repo hygiene gate", () => {
  it("validates built-in SHA-256 hash tables contain valid 64-hex digests with zero plaintext", () => {
    expect(FORBIDDEN_TOKEN_SHA256.size).toBeGreaterThanOrEqual(16);
    expect(FORBIDDEN_FINGERPRINT_SHA256.size).toBeGreaterThanOrEqual(7);
    for (const digest of FORBIDDEN_TOKEN_SHA256) {
      expect(digest).toMatch(/^[0-9a-f]{64}$/);
    }
    for (const digest of FORBIDDEN_FINGERPRINT_SHA256) {
      expect(digest).toMatch(/^[0-9a-f]{64}$/);
    }
  });

  it("catches SHA-256 token digests, compound subwindows, and sentence fingerprints across full-repo directories", () => {
    const tmpRoot = createTempWorkspace();
    const dirs = [
      path.join(tmpRoot, "packages", "core", "src"),
      path.join(tmpRoot, "benchmarks", "harness"),
      path.join(tmpRoot, "docs"),
      path.join(tmpRoot, "skills", "demo"),
    ];
    for (const d of dirs) {
      mkdirSync(d, { recursive: true });
    }

    const tokenAlpha = "syntheticbrandalpha";
    const tokenBeta = "x-synthetic-session-id";
    const legacySentence =
      "Synthetic legacy sentence fingerprint that must never appear in cleanroom source";

    const hashAlpha = sha256Hex(tokenAlpha);
    const hashBeta = sha256Hex(tokenBeta);
    const fpHash = sha256Hex(normalizeSentenceFingerprint(legacySentence));

    writeFileSync(
      path.join(tmpRoot, "README.md"),
      `# Project\nContains compound Prefix${tokenAlpha}OverlayApp identifier.\n`,
      "utf8",
    );
    writeFileSync(
      path.join(tmpRoot, "benchmarks", "harness", "eval.ts"),
      `export const hdr = "${tokenBeta.toUpperCase()}";\n`,
      "utf8",
    );
    writeFileSync(
      path.join(tmpRoot, "docs", "guide.md"),
      `"${legacySentence}!"\n`,
      "utf8",
    );
    writeFileSync(
      path.join(tmpRoot, "skills", "demo", `${tokenAlpha}-helper.md`),
      "clean body\n",
      "utf8",
    );

    const result = scanDirectoryForForbiddenTokens(tmpRoot, {
      tokenHashes: [hashAlpha, hashBeta],
      subwindowLengths: [tokenAlpha.length, tokenBeta.length],
      fingerprintHashes: [fpHash],
    });

    expect(result.ok).toBe(false);
    expect(result.violations).toEqual([
      expect.objectContaining({
        file: "benchmarks/harness/eval.ts",
        line: 1,
        token: `sha256:${hashBeta.slice(0, 16)}`,
      }),
      expect.objectContaining({
        file: "docs/guide.md",
        line: 1,
        token: `fingerprint:${fpHash.slice(0, 16)}`,
      }),
      expect.objectContaining({
        file: "README.md",
        line: 2,
        token: `sha256:${hashAlpha.slice(0, 16)}`,
      }),
      expect.objectContaining({
        file: `skills/demo/${tokenAlpha}-helper.md`,
        line: 0,
        token: `sha256:${hashAlpha.slice(0, 16)}`,
      }),
    ]);
  });

  it("skips node_modules, .build, dist, target, dist-bundles, .git, .worktrees, and binary files", () => {
    const tmpRoot = createTempWorkspace();
    const banned = "syntheticbannedtoken";
    const bannedHash = sha256Hex(banned);

    for (const skippedDir of [
      "packages/node_modules/pkg",
      "native/.build/debug",
      "packages/dist",
      "native/windows/target/release",
      "dist-bundles/v0.3.0",
      "scripts/.git",
      ".worktrees/old-branch",
    ]) {
      const fullDir = path.join(tmpRoot, skippedDir);
      mkdirSync(fullDir, { recursive: true });
      writeFileSync(path.join(fullDir, "ignored.txt"), banned, "utf8");
    }

    mkdirSync(path.join(tmpRoot, "packages", "assets"), { recursive: true });
    writeFileSync(
      path.join(tmpRoot, "packages", "assets", "blob.bin"),
      Buffer.concat([Buffer.from([0x00, 0x01, 0x02]), Buffer.from(banned)]),
    );
    writeFileSync(
      path.join(tmpRoot, "packages", "assets", "icon.png"),
      banned,
      "utf8",
    );

    const result = scanDirectoryForForbiddenTokens(tmpRoot, {
      tokenHashes: [bannedHash],
      subwindowLengths: [banned.length],
    });
    expect(result).toEqual({ ok: true, violations: [] });
  });

  it("exits non-zero when invoked as a CLI on a directory containing a forbidden brand hash", () => {
    const tmpRoot = createTempWorkspace();
    mkdirSync(path.join(tmpRoot, "packages"), { recursive: true });
    const retiredPkg = ["@open", "skydive"].join("-");
    writeFileSync(
      path.join(tmpRoot, "packages", "leak.ts"),
      `import "${retiredPkg}/core";\n`,
      "utf8",
    );

    const scriptPath = path.join(repoRoot, "scripts", "check-brand.mjs");
    let exitCode = 0;
    let stderrText = "";
    try {
      execFileSync(process.execPath, [scriptPath, tmpRoot], {
        encoding: "utf8",
        stdio: ["ignore", "pipe", "pipe"],
      });
    } catch (err) {
      const e = err as { status?: number; stderr?: string };
      exitCode = e.status ?? -1;
      stderrText = e.stderr ?? "";
    }
    expect(exitCode).toBe(1);
    expect(stderrText).toContain("packages/leak.ts:1");
  });

  it("returns ok: true with 0 violations across the entire repository root (including check-brand & brand-gate themselves)", () => {
    const result = scanDirectoryForForbiddenTokens(repoRoot);
    expect(result).toEqual({ ok: true, violations: [] });
  });
});
