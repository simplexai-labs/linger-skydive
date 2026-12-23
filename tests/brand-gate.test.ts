import { execFileSync } from "node:child_process";
import { mkdtempSync, mkdirSync, rmSync, writeFileSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { afterEach, describe, expect, it } from "vitest";
import { scanDirectoryForForbiddenTokens } from "../scripts/check-brand.mjs";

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

describe("check:brand hygiene gate", () => {
  it("catches injected forbidden tokens case-insensitively with exact file and line number", () => {
    const tmpRoot = createTempWorkspace();
    const pkgDir = path.join(tmpRoot, "packages", "core", "src");
    mkdirSync(pkgDir, { recursive: true });

    const tokenA = ["Mini", "Skydive"].join("");
    const tokenB = ["X-Sky", "Dive-Session-Id"].join("").toLowerCase();
    const tokenC = ["CONTEXT_", "32K_SLIDE"].join("");
    const tokenD = ["skydive", "_agent"].join("").toUpperCase();
    const tokenE = ["mig", "-nju"].join("");

    const sampleFile = path.join(pkgDir, "sample.ts");
    writeFileSync(
      sampleFile,
      [
        "export const cleanLine = true;",
        `// leaked reference to ${tokenA} here`,
        `export const header = "${tokenB}";`,
        `export const mode = "${tokenC}";`,
        `export const legacy = "${tokenD}";`,
        `export const org = "${tokenE}";`,
      ].join("\n"),
      "utf8",
    );

    const result = scanDirectoryForForbiddenTokens(tmpRoot);
    expect(result.ok).toBe(false);
    expect(result.violations).toHaveLength(5);
    expect(result.violations[0]).toMatchObject({
      file: "packages/core/src/sample.ts",
      line: 2,
      token: ["mini", "skydive"].join(""),
    });
    expect(result.violations[1]).toMatchObject({
      file: "packages/core/src/sample.ts",
      line: 3,
      token: ["X-Sky", "Dive-Session-Id"].join(""),
    });
    expect(result.violations[2]).toMatchObject({
      file: "packages/core/src/sample.ts",
      line: 4,
      token: ["CONTEXT_", "32K_SLIDE"].join(""),
    });
    expect(result.violations[3]).toMatchObject({
      file: "packages/core/src/sample.ts",
      line: 5,
      token: ["skydive", "_agent"].join(""),
    });
    expect(result.violations[4]).toMatchObject({
      file: "packages/core/src/sample.ts",
      line: 6,
      token: ["mig", "-nju"].join(""),
    });
  });

  it("skips node_modules, .build, dist, .git, binary files, and self-excluded gate files", () => {
    const tmpRoot = createTempWorkspace();
    const token = ["Mini", "Skydive"].join("");

    for (const skippedDir of [
      "packages/node_modules/pkg",
      "native/.build/debug",
      "packages/dist",
      "scripts/.git",
    ]) {
      const fullDir = path.join(tmpRoot, skippedDir);
      mkdirSync(fullDir, { recursive: true });
      writeFileSync(path.join(fullDir, "ignored.txt"), token, "utf8");
    }

    mkdirSync(path.join(tmpRoot, "packages", "assets"), { recursive: true });
    writeFileSync(
      path.join(tmpRoot, "packages", "assets", "blob.bin"),
      Buffer.concat([Buffer.from([0x00, 0x01, 0x02]), Buffer.from(token)]),
    );
    writeFileSync(
      path.join(tmpRoot, "packages", "assets", "icon.png"),
      token,
      "utf8",
    );

    mkdirSync(path.join(tmpRoot, "scripts"), { recursive: true });
    writeFileSync(
      path.join(tmpRoot, "scripts", "check-brand.mjs"),
      token,
      "utf8",
    );
    mkdirSync(path.join(tmpRoot, "tests"), { recursive: true });
    writeFileSync(
      path.join(tmpRoot, "tests", "brand-gate.test.ts"),
      token,
      "utf8",
    );

    const result = scanDirectoryForForbiddenTokens(tmpRoot);
    expect(result).toEqual({ ok: true, violations: [] });
  });

  it("exits non-zero when invoked as a CLI on a violating directory", () => {
    const tmpRoot = createTempWorkspace();
    mkdirSync(path.join(tmpRoot, "packages"), { recursive: true });
    writeFileSync(
      path.join(tmpRoot, "packages", "leak.ts"),
      `const x = "${["mini", "skydive"].join("")}";\n`,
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

  it("returns ok: true with 0 violations on the actual worktree root", () => {
    const result = scanDirectoryForForbiddenTokens(repoRoot);
    expect(result).toEqual({ ok: true, violations: [] });
  });
});
