#!/usr/bin/env node
import { spawn } from "node:child_process";
import { existsSync } from "node:fs";
import { fileURLToPath } from "node:url";

const cliEntry = fileURLToPath(new URL("../dist/cli.js", import.meta.url));
if (!existsSync(cliEntry)) {
  process.stderr.write(
    "linger-skydive CLI is not built yet. Run `pnpm build` first.\n",
  );
  process.exit(1);
}

const child = spawn(
  process.execPath,
  ["--conditions=linger-production", cliEntry, ...process.argv.slice(2)],
  { stdio: "inherit" },
);

// Supervisors can signal just this wrapper, leaving the warm model server
// alive unless the CLI gets a chance to close its socket and subprocesses.
for (const signal of ["SIGINT", "SIGTERM"]) {
  process.on(signal, () => child.kill(signal));
}
child.once("error", (error) => {
  process.stderr.write(error.message + "\n");
  process.exitCode = 1;
});
child.once("exit", (code, signal) => {
  process.exitCode = code ?? (signal === "SIGINT" ? 130 : 1);
});
