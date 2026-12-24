/**
 * Controlled async Bash runner for the Slow Planner/Verifier model.
 *
 * Allows the Slow gear to inspect local files/processes/clipboard or run
 * quick shell helpers directly while blocking catastrophic destructive
 * commands and bounding execution time & output size.
 */
import { spawn } from "node:child_process";
import type { LiveShellExecutionResult, LiveShellRunner } from "./slow-gear.js";

const DEFAULT_MAX_OUTPUT_CHARS = 8_000;

const UNIX_DANGEROUS_PATTERNS: readonly (readonly [RegExp, string])[] = [
  [
    /\brm\s+-[^\s]*r[^\s]*\s+(?:\/\s*$|\/\*|~\/?\s*$|~\/?\*|\$HOME\b)/i,
    "destructive recursive delete on root/home",
  ],
  [
    /\b(?:mkfs|diskutil\s+erase|dd\s+if=.*of=\/dev\/)/i,
    "disk formatting / raw device overwrite",
  ],
  [
    /\b(?:shutdown|reboot|halt|poweroff)\b/i,
    "system power command",
  ],
  [
    /:\(\)\s*\{\s*:\s*\|\s*:\s*&\s*\}\s*;\s*:/,
    "fork bomb",
  ],
];

const WIN_SEG = "[^\\n;&|]*";
const WIN_TARGET =
  "[\\s\"'](?:" +
  "[a-z]:[\\\\/]?(?:users(?:[\\\\/][^\\\\/\\s\"'*;&|]+)?[\\\\/]?)?" +
  "|~[\\\\/]?" +
  "|\\$(?:env:)?(?:userprofile|home)[\\\\/]?" +
  "|%(?:userprofile|homedrive|systemdrive)%[\\\\/]?" +
  "|%homedrive%%homepath%[\\\\/]?" +
  ")(?=[\\s\"'*;&|)}]|$)";
const WIN_START = "(?:^|[;&|({]\\s*)";

const WINDOWS_DANGEROUS_PATTERNS: readonly (readonly [RegExp, string])[] = [
  [
    new RegExp(
      `${WIN_START}(?:rd|rmdir)\\b(?=${WIN_SEG}/s\\b)(?=${WIN_SEG}${WIN_TARGET})`,
      "i",
    ),
    "recursive delete on a drive root / user profile",
  ],
  [
    new RegExp(
      `${WIN_START}(?:del|erase)\\b(?=${WIN_SEG}/s\\b)(?=${WIN_SEG}${WIN_TARGET})`,
      "i",
    ),
    "recursive delete on a drive root / user profile",
  ],
  [
    new RegExp(`${WIN_START}format(?:\\.com)?\\s+(?:/\\S+\\s+)*[a-z]:`, "i"),
    "disk formatting",
  ],
  [
    new RegExp(
      `${WIN_START}(?:remove-item|ri|rm|rmdir|rd|del|erase)\\b(?=${WIN_SEG}\\s-r[a-z]*\\b)(?=${WIN_SEG}${WIN_TARGET})`,
      "i",
    ),
    "recursive delete on a drive root / user profile",
  ],
];

export function checkDangerousShellCommand(
  command: string,
  platform: NodeJS.Platform = process.platform,
): string | undefined {
  const trimmed = command.trim();
  if (!trimmed) return "empty command";
  for (const [pattern, reason] of UNIX_DANGEROUS_PATTERNS) {
    if (pattern.test(trimmed)) return reason;
  }
  if (platform === "win32") {
    const unquoted = trimmed.replace(/["'`]/g, ";");
    for (const [pattern, reason] of WINDOWS_DANGEROUS_PATTERNS) {
      if (pattern.test(trimmed) || pattern.test(unquoted)) return reason;
    }
  }
  return undefined;
}

export interface SafeBashRunnerOptions {
  readonly defaultCwd?: string;
  readonly maxOutputChars?: number;
}

export function createSafeBashRunner(
  options: SafeBashRunnerOptions = {},
): LiveShellRunner {
  const maxOutputChars = Math.max(
    512,
    options.maxOutputChars ?? DEFAULT_MAX_OUTPUT_CHARS,
  );

  return async (
    command: string,
    runOpts: {
      readonly cwd?: string;
      readonly timeoutMs: number;
      readonly signal: AbortSignal;
    },
  ): Promise<LiveShellExecutionResult> => {
    const trimmed = command.trim();
    const blockedReason = checkDangerousShellCommand(trimmed);
    if (blockedReason) {
      return {
        ok: false,
        reason: "blocked_dangerous_command",
        summary: `Blocked dangerous shell command: ${blockedReason}`,
      };
    }

    if (runOpts.signal.aborted) {
      return {
        ok: false,
        reason: "aborted",
        summary: "Shell command aborted before execution",
      };
    }

    const cwd = runOpts.cwd || options.defaultCwd || process.cwd();
    const timeoutMs = Math.max(500, Math.min(60_000, runOpts.timeoutMs));

    return await new Promise<LiveShellExecutionResult>((resolve) => {
      const isWin = process.platform === "win32";
      const child = spawn(
        isWin ? "cmd.exe" : "/bin/sh",
        isWin ? ["/c", trimmed] : ["-c", trimmed],
        {
          cwd,
          stdio: ["ignore", "pipe", "pipe"],
          env: process.env,
        },
      );

      let stdout = "";
      let stderr = "";
      let timedOut = false;
      let settled = false;

      const finish = (res: LiveShellExecutionResult): void => {
        if (settled) return;
        settled = true;
        clearTimeout(timer);
        runOpts.signal.removeEventListener("abort", onAbort);
        resolve(res);
      };

      const terminate = (): void => {
        try {
          child.kill("SIGTERM");
        } catch {
          // ignore
        }
        const killTimer = setTimeout(() => {
          try {
            if (child.exitCode === null) child.kill("SIGKILL");
          } catch {
            // ignore
          }
        }, 500);
        killTimer.unref?.();
      };

      const onAbort = (): void => {
        terminate();
        finish({
          ok: false,
          reason: "aborted",
          summary: "Shell command aborted",
          stdout: stdout.slice(0, maxOutputChars),
          stderr: stderr.slice(0, maxOutputChars),
        });
      };

      const timer = setTimeout(() => {
        timedOut = true;
        terminate();
      }, timeoutMs);
      timer.unref?.();

      runOpts.signal.addEventListener("abort", onAbort, { once: true });

      child.stdout?.on("data", (chunk: Buffer) => {
        if (stdout.length < maxOutputChars) {
          stdout += chunk.toString("utf8");
        }
      });
      child.stderr?.on("data", (chunk: Buffer) => {
        if (stderr.length < maxOutputChars) {
          stderr += chunk.toString("utf8");
        }
      });

      child.once("error", (err) => {
        finish({
          ok: false,
          reason: "spawn_error",
          summary: `Shell spawn failed: ${err.message}`,
          stderr: err.message,
        });
      });

      child.once("close", (code) => {
        const outTrim =
          stdout.length > maxOutputChars
            ? `${stdout.slice(0, maxOutputChars)}\n...[truncated]`
            : stdout;
        const errTrim =
          stderr.length > maxOutputChars
            ? `${stderr.slice(0, maxOutputChars)}\n...[truncated]`
            : stderr;
        const ok = !timedOut && code === 0;
        finish({
          ok,
          exitCode: code,
          timedOut,
          stdout: outTrim,
          stderr: errTrim,
          ...(timedOut ? { reason: "timeout" } : {}),
          summary: timedOut
            ? `Command timed out after ${String(timeoutMs)}ms`
            : ok
              ? `Command exited 0`
              : `Command exited ${String(code ?? "null")}`,
        });
      });
    });
  };
}
