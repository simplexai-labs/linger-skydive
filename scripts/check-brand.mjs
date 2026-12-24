import { createHash } from "node:crypto";
import { existsSync, readdirSync, readFileSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

const DEFAULT_SKIP_DIRS = new Set([
  "node_modules",
  ".build",
  "dist",
  "target",
  "dist-bundles",
  ".git",
  ".worktrees",
]);

const DEFAULT_SKIP_FILES = new Set([]);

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
  ".exe",
  ".dll",
  ".pdb",
  ".node",
  ".wasm",
  ".sqlite",
  ".db",
  ".car",
  ".nib",
  ".caf",
  ".onnx",
]);

/**
 * SHA-256 digests of lowercase forbidden identifier tokens (zero plaintext).
 */
export const FORBIDDEN_TOKEN_SHA256 = new Set([
  "d89cf651cb02a12b0b7f3575895aebcf5b0b4600ea92d27ff6e2c81b4385665b",
  "7f05a4a244a255e0e30495d0377190d00d538b238e206e831e73a3e42a49e48c",
  "96c8edffcfbe13c73fa8e7eb38e4452d22ecde36826602a6b7237057bb22ec65",
  "f11bd2eb39a832eb77631851bbcbacc06a37f208e25e41d43301ee7d6a560bcc",
  "ac0bcc323dac73cc6709fdea51bccf5441768c85e37fac57dd775c8d14eb1701",
  "b7cc288ea674057e61b2be758b09df3d7c80b28eef9c2edf1e7c1e9b006dde05",
  "6b2698bee3aaf625743a3bad82f104142569de63121de0e2f76f8ac6c21cf4f0",
  "7a101f491be1fd8480ae98e1937d3bbb04a3ac825021a2999887e231eba7bf85",
  "22acebad52b03fa39951c5d410804d3991047264dd273399ff89dafcb7c331d7",
  "23ecf01c0a8449db64807c2468f5738efe86e772e627449e5d82e8bd564b1290",
  "29ddd93d0b34f8919f70b92bb765620d3f179c55ed34325477d38eb0d0248fa8",
  "a568c300fb233d8452a315b4e93ff77b09e4c321efad367e6b2069e5d011896d",
  "fed77e81057b3cb070dc44e8d8cbbb7c384a568c2fe867bf2a6edd7a6361d4a7",
  "8221c3f0f7be42f1da5928ae7d683c405b44dfd90fa30bbcadf4701b3125782c",
  "e52e3af7033aa1c81fca1e63a3231999c4d081c33f4e79ec634981b94dd41f42",
  "5e456793d9a8c551566d34a4e33db5d5261400490d25341e83e8e55243575f38",
]);

/**
 * Character lengths of default forbidden tokens for compound-identifier sub-window checks.
 */
const DEFAULT_SUBWINDOW_LENGTHS = [7, 11, 12, 13, 15, 16, 17, 20];

/**
 * SHA-256 digests of normalized forbidden sentence/line fingerprints.
 */
export const FORBIDDEN_FINGERPRINT_SHA256 = new Set([
  "2501fd790290ea3473825e79bf9ffcd75b71b83a9f0dbce3afe4b8d98445eeab",
  "96baefc12d3b5282a6ab9afa92769165bc26d2473e0c6dba588e5a3b3759c762",
  "ed21f577e43987e1c2272240bc1b0907502f38bce304737ee6e3dc443b81dff3",
  "a0d7c690054cd0bc3c05d53d9dda5cf9bf09f0927be97b0c7343cdfd1a3d469f",
  "04533fb405a240d36600b831f9fe59b9b76b2c50f3263fe546c59bb33a877d1f",
  "3a4cbf65176c65616be7b111627be1d3cc8bf8525b74445e5938d157b927f4b4",
  "a2cc4fd9699cde83e49fe512caf2e4b341506780afdf2ea64e1b59806edda7e0",
]);

export function sha256Hex(text) {
  return createHash("sha256").update(text, "utf8").digest("hex");
}

export function normalizeSentenceFingerprint(line) {
  return line
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, " ")
    .trim();
}

function escapeRegex(value) {
  return value.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
}

function buildPlainMatchers(tokenPartsList) {
  return tokenPartsList.map((parts) => {
    const token = Array.isArray(parts) ? parts.join("") : String(parts);
    return {
      token,
      pattern: new RegExp(escapeRegex(token), "i"),
    };
  });
}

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

const IDENTIFIER_SPAN_RE = /[A-Za-z0-9][A-Za-z0-9_-]{5,}/g;

/**
 * Recursively scans `rootDir` across the full repository (or `options.roots`)
 * for forbidden brand tokens and sentence fingerprints via SHA-256 digests.
 *
 * @param {string} rootDir
 * @param {{
 *   roots?: readonly string[];
 *   skipDirs?: ReadonlySet<string> | readonly string[];
 *   skipFiles?: ReadonlySet<string> | readonly string[];
 *   tokens?: readonly (string | readonly string[])[];
 *   tokenHashes?: ReadonlySet<string> | readonly string[];
 *   subwindowLengths?: readonly number[];
 *   fingerprintHashes?: ReadonlySet<string> | readonly string[];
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

  const plainMatchers = Array.isArray(options.tokens)
    ? buildPlainMatchers(options.tokens)
    : null;

  const activeTokenHashes =
    options.tokenHashes instanceof Set
      ? options.tokenHashes
      : Array.isArray(options.tokenHashes)
        ? new Set(options.tokenHashes.map((h) => h.toLowerCase()))
        : plainMatchers
          ? new Set()
          : FORBIDDEN_TOKEN_SHA256;

  const subwindowLengths = Array.isArray(options.subwindowLengths)
    ? options.subwindowLengths
    : DEFAULT_SUBWINDOW_LENGTHS;

  const activeFingerprintHashes =
    options.fingerprintHashes instanceof Set
      ? options.fingerprintHashes
      : Array.isArray(options.fingerprintHashes)
        ? new Set(options.fingerprintHashes.map((h) => h.toLowerCase()))
        : FORBIDDEN_FINGERPRINT_SHA256;

  const scanRoots = Array.isArray(options.roots)
    ? options.roots.map((rel) => path.resolve(resolvedRoot, rel))
    : [resolvedRoot];

  /** @type {Map<string, string[]>} */
  const spanHitCache = new Map();

  /**
   * Checks a lowercase `[a-z0-9_-]+` identifier span against `activeTokenHashes`
   * (both full-span and fixed subwindow lengths for concatenated identifiers).
   * @param {string} rawSpan
   * @returns {string[]}
   */
  function matchSpanHashes(rawSpan) {
    const span = rawSpan.toLowerCase();
    const cached = spanHitCache.get(span);
    if (cached !== undefined) {
      return cached;
    }
    /** @type {string[]} */
    const hits = [];
    if (activeTokenHashes.size > 0) {
      const fullDigest = sha256Hex(span);
      if (activeTokenHashes.has(fullDigest)) {
        hits.push(`sha256:${fullDigest.slice(0, 16)}`);
      } else {
        const seen = new Set();
        for (const winLen of subwindowLengths) {
          if (span.length <= winLen) continue;
          const limit = span.length - winLen;
          for (let start = 0; start <= limit; start += 1) {
            const sub = span.slice(start, start + winLen);
            const digest = sha256Hex(sub);
            if (activeTokenHashes.has(digest) && !seen.has(digest)) {
              seen.add(digest);
              hits.push(`sha256:${digest.slice(0, 16)}`);
            }
          }
        }
      }
    }
    spanHitCache.set(span, hits);
    return hits;
  }

  /**
   * @param {string} text
   * @returns {string[]}
   */
  function collectLineViolations(text) {
    /** @type {string[]} */
    const matchedTokens = [];
    if (plainMatchers) {
      for (const { token, pattern } of plainMatchers) {
        if (pattern.test(text)) {
          matchedTokens.push(token);
        }
      }
    }
    if (activeTokenHashes.size > 0) {
      const seenInLine = new Set();
      const spans = text.match(IDENTIFIER_SPAN_RE);
      if (spans) {
        for (const span of spans) {
          for (const hit of matchSpanHashes(span)) {
            if (!seenInLine.has(hit)) {
              seenInLine.add(hit);
              matchedTokens.push(hit);
            }
          }
        }
      }
    }
    if (activeFingerprintHashes.size > 0) {
      const normalized = normalizeSentenceFingerprint(text);
      if (normalized.length >= 16) {
        const fpDigest = sha256Hex(normalized);
        if (activeFingerprintHashes.has(fpDigest)) {
          matchedTokens.push(`fingerprint:${fpDigest.slice(0, 16)}`);
        }
      }
    }
    return matchedTokens;
  }

  /** @type {Array<{ file: string; line: number; token: string; preview: string }>} */
  const violations = [];

  /** @param {string} targetPath */
  function walk(targetPath) {
    if (!existsSync(targetPath)) {
      return;
    }
    const entries = readdirSync(targetPath, { withFileTypes: true }).sort(
      (a, b) => a.name.localeCompare(b.name),
    );
    for (const entry of entries) {
      if (entry.isSymbolicLink()) {
        continue;
      }
      const absPath = path.join(targetPath, entry.name);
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

      for (const hit of collectLineViolations(relPath)) {
        violations.push({
          file: relPath,
          line: 0,
          token: hit,
          preview: `[filename] ${relPath}`,
        });
      }

      const raw = readFileSync(absPath);
      if (isLikelyBinary(absPath, raw)) {
        continue;
      }

      const text = raw.toString("utf8");
      const lines = text.split(/\r?\n/);
      for (let i = 0; i < lines.length; i += 1) {
        const lineText = lines[i] ?? "";
        for (const hit of collectLineViolations(lineText)) {
          violations.push({
            file: relPath,
            line: i + 1,
            token: hit,
            preview: lineText.trim().slice(0, 160),
          });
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
