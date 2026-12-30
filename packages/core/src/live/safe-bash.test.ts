import { existsSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import { expect, it, onTestFinished, vi } from "vitest";
import { createSafeBashRunner } from "./safe-bash.js";

it.skipIf(process.platform === "win32").each(["aborted", "timeout"])(
  "stops a TERM-ignoring grandchild after the shell exits (%s)",
  async (reason) => {
    const cwd = mkdtempSync(join(tmpdir(), "skydive-shell-"));
    onTestFinished(() => rmSync(cwd, { recursive: true, force: true }));
    const controller = new AbortController();
    const result = createSafeBashRunner()(
      "(trap '' TERM HUP; printf ready > ready; sleep 1.2; printf leaked > late) & wait",
      {
        cwd,
        signal: controller.signal,
        timeoutMs: reason === "timeout" ? 500 : 3000,
      },
    );
    await vi.waitFor(() => expect(existsSync(join(cwd, "ready"))).toBe(true));
    if (reason === "aborted") controller.abort();
    await expect(result).resolves.toMatchObject({ ok: false, reason });
    await delay(1300);
    expect(existsSync(join(cwd, "late"))).toBe(false);
  },
);
