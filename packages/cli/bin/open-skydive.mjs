#!/usr/bin/env node
import { spawnSync } from "node:child_process";
import { existsSync } from "node:fs";
import { fileURLToPath } from "node:url";

const cliEntry = fileURLToPath(new URL("../dist/cli.js", import.meta.url));
if (!existsSync(cliEntry)) {
  process.stderr.write(
    "open-skydive CLI is not built yet. Run `pnpm build` first.\n",
  );
  process.exit(1);
}

const result = spawnSync(
  process.execPath,
  ["--conditions=linger-production", cliEntry, ...process.argv.slice(2)],
  { stdio: "inherit" },
);

if (result.error) {
  process.stderr.write(`${result.error.message}\n`);
  process.exit(1);
}
process.exit(result.status ?? 0);
