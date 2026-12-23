import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { mkdtempSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { fileURLToPath } from "node:url";

test("preview packager and staging refuse a missing, ad hoc or ambiguous identity before changing the lab", (t) => {
  const lab = mkdtempSync(join(tmpdir(), "skydive-sign-test-"));
  t.after(() => rmSync(lab, { force: true, recursive: true }));
  writeFileSync(join(lab, "swift"), "#!/bin/sh\nexit 47\n", { mode: 0o700 });
  for (const identity of ["", "-", "Apple Development", "0123"]) {
    for (const [program, ...args] of [
      [
        process.execPath,
        fileURLToPath(new URL("./stage.mjs", import.meta.url)),
      ],
      [
        "/bin/bash",
        fileURLToPath(new URL("../package-macos-app.sh", import.meta.url)),
        "--profile",
        "preview",
        "--out",
        join(lab, "staged"),
        "--verify",
      ],
    ]) {
      const result = spawnSync(program, args, {
        cwd: lab,
        encoding: "utf8",
        env: { PATH: lab + ":/usr/bin:/bin", SKYDIVE_SIGN_IDENTITY: identity },
      });
      assert.notEqual(result.status, 0);
      assert.match(result.stderr, /SKYDIVE_SIGN_IDENTITY/);
      assert.deepEqual(readdirSync(lab), ["swift"]);
    }
  }
});
