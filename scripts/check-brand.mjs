import { existsSync, readdirSync, readFileSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

const DEFAULT_SCAN_ROOTS = ["packages", "native", "tests", "scripts"];

const DEFAULT_SKIP_DIRS = new Set(["node_modules", ".build", "dist", ".git"]);

const DEFAULT_SKIP_FILES = new Set([
  "scripts/check-brand.mjs",
  "scripts/check-brand.d.mts",
  "tests/brand-gate.test.ts",
]);

const BINARY_EXTENSIONS = new Set([
  ".png",
  ".jpg",
  ".jpeg",
  ".gif",
  ".webp",
  ".ico",
  ".icns",
  ".pdf",
  ".zip",
  ".tar",
  ".gz",
  ".tgz",
  ".woff",
  ".woff2",
  ".ttf",
  ".otf",
  ".mp3",
  ".mp4",
  ".wav",
  ".mov",
  ".dmg",
  ".dylib",
  ".so",
  ".a",
  ".o",
  ".node",
  ".wasm",
  ".sqlite",
  ".db",
  ".car",
  ".nib",
]);

const FORBIDDEN_TOKEN_PARTS = [
  ["mini", "skydive"],
  ["skydive", "_agent"],
  ["mig", "-nju"],
  ["X-Sky", "Dive-Session-Id"],
  ["CONTEXT_", "32K_SLIDE"],
];

function escapeRegex(value) {
  return value.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
}

function buildMatchers(tokenPartsList) {
  return tokenPartsList.map((parts) => {
    const token = Array.isArray(parts) ? parts.join("") : String(parts);
    return {
      token,
      pattern: new RegExp(escapeRegex(token), "i"),
    };
  });
}

const DEFAULT_MATCHERS = buildMatchers(FORBIDDEN_TOKEN_PARTS);

function toPosixPath(filePath) {
  return filePath.split(path.sep).join("/");
}

function isLikelyBinary(filePath, buffer) {
  const ext = path.extname(filePath).toLowerCase();
  if (BINARY_EXTENSIONS.has(ext)) {
    return true;
  }
  const sampleLength = Math.min(buffer.length, 8192);
  for (let i = 0; i < sampleLength; i += 1) {
    if (buffer[i] === 0) {
      return true;
    }
  }
  return false;
}

/**
 * Recursively scans the configured subdirectories of `rootDir` for forbidden
 * third-party brand tokens (case-insensitive).
 *
 * @param {string} rootDir
 * @param {{
 *   roots?: readonly string[];
 *   skipDirs?: ReadonlySet<string> | readonly string[];
 *   skipFiles?: ReadonlySet<string> | readonly string[];
 *   tokens?: readonly (string | readonly string[])[];
 * }} [options]
 * @returns {{
 *   ok: boolean;
 *   violations: Array<{ file: string; line: number; token: string; preview: string }>;
 * }}
 */
export function scanDirectoryForForbiddenTokens(rootDir, options = {}) {
  const resolvedRoot = path.resolve(rootDir);
  const skipDirs =
    options.skipDirs instanceof Set
      ? options.skipDirs
      : Array.isArray(options.skipDirs)
        ? new Set(options.skipDirs)
        : DEFAULT_SKIP_DIRS;
  const skipFiles =
    options.skipFiles instanceof Set
      ? options.skipFiles
      : Array.isArray(options.skipFiles)
        ? new Set(options.skipFiles)
        : DEFAULT_SKIP_FILES;
  const matchers = Array.isArray(options.tokens)
    ? buildMatchers(options.tokens)
    : DEFAULT_MATCHERS;

  let scanRoots;
  if (Array.isArray(options.roots)) {
    scanRoots = options.roots.map((rel) => path.resolve(resolvedRoot, rel));
  } else {
    const existingDefaults = DEFAULT_SCAN_ROOTS.map((rel) =>
      path.join(resolvedRoot, rel),
    ).filter((abs) => existsSync(abs));
    scanRoots = existingDefaults.length > 0 ? existingDefaults : [resolvedRoot];
  }

  /** @type {Array<{ file: string; line: number; token: string; preview: string }>} */
  const violations = [];

  /** @param {string} dirPath */
  function walk(dirPath) {
    if (!existsSync(dirPath)) {
      return;
    }
    const entries = readdirSync(dirPath, { withFileTypes: true }).sort((a, b) =>
      a.name.localeCompare(b.name),
    );
    for (const entry of entries) {
      if (entry.isSymbolicLink()) {
        continue;
      }
      const absPath = path.join(dirPath, entry.name);
      if (entry.isDirectory()) {
        if (skipDirs.has(entry.name)) {
          continue;
        }
        walk(absPath);
        continue;
      }
      if (!entry.isFile()) {
        continue;
      }

      const relPath = toPosixPath(path.relative(resolvedRoot, absPath));
      if (skipFiles.has(relPath)) {
        continue;
      }

      for (const { token, pattern } of matchers) {
        if (pattern.test(relPath)) {
          violations.push({
            file: relPath,
            line: 0,
            token,
            preview: `[filename] ${relPath}`,
          });
        }
      }

      const raw = readFileSync(absPath);
      if (isLikelyBinary(absPath, raw)) {
        continue;
      }

      const text = raw.toString("utf8");
      const lines = text.split(/\r?\n/);
      for (let i = 0; i < lines.length; i += 1) {
        const lineText = lines[i] ?? "";
        for (const { token, pattern } of matchers) {
          if (pattern.test(lineText)) {
            violations.push({
              file: relPath,
              line: i + 1,
              token,
              preview: lineText.trim().slice(0, 160),
            });
          }
        }
      }
    }
  }

  for (const root of scanRoots) {
    walk(root);
  }

  return {
    ok: violations.length === 0,
    violations,
  };
}

const currentFile = fileURLToPath(import.meta.url);
const isDirectRun =
  process.argv[1] !== undefined &&
  path.resolve(process.argv[1]) === currentFile;

if (isDirectRun) {
  const targetDir =
    process.argv[2] !== undefined
      ? path.resolve(process.argv[2])
      : path.resolve(path.dirname(currentFile), "..");
  const result = scanDirectoryForForbiddenTokens(targetDir);
  if (result.ok) {
    console.log("Brand hygiene check passed: 0 violations.");
    process.exit(0);
  } else {
    console.error(
      `Brand hygiene check failed with ${result.violations.length} violation(s):`,
    );
    for (const v of result.violations) {
      const loc = v.line > 0 ? `${v.file}:${v.line}` : v.file;
      console.error(`  - ${loc} [token=${v.token}] ${v.preview}`);
    }
    process.exit(1);
  }
}
