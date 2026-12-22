import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import { mkdtempSync, readFileSync, realpathSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

// The launcher and the sealed GUI must verify the same acceptance code.
export const previewFiles = Object.freeze([
  "preview.mjs",
  "voice-trial.mjs",
  "local-runtime.mjs",
  "compatible.mjs",
  "practice-runner.mjs",
  "live-trial.mjs",
  "terra-practice.mjs",
  "practice-gate.mjs",
  "practice-requests.json",
  "signature.mjs",
]);

export function requireSigningIdentity(identity) {
  if (!/^[a-f0-9]{40}$/i.test(identity ?? ""))
    throw Error(
      "SKYDIVE_SIGN_IDENTITY must be the fixed signing certificate fingerprint",
    );
  return identity.toUpperCase();
}

// Match the leaf certificate itself. A display name is not unique.
export function verifySignature(file, identity) {
  const expected = requireSigningIdentity(identity);
  if (realpathSync(file) !== file) throw Error("Unexpected signed path");
  const dir = mkdtempSync(join(tmpdir(), "skydive-signer-"));
  try {
    const prefix = join(dir, "cert");
    const run = (...args) =>
      execFileSync("/usr/bin/codesign", [...args, file], {
        stdio: "pipe",
        timeout: 30000,
      });
    run("--verify", "--deep", "--strict");
    run("-d", "--extract-certificates=" + prefix);
    const actual = createHash("sha1")
      .update(readFileSync(prefix + "0"))
      .digest("hex");
    if (actual.toUpperCase() !== expected)
      throw Error("Signing certificate mismatch");
    return true;
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}
