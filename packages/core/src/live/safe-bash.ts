/**
 * Controlled async shell runner for the Slow Planner/Verifier model.
 *
 * Allows the Slow gear to inspect local files/processes/clipboard or run
 * bounded multi-line/Heredoc shell helpers directly while blocking catastrophic
 * destructive commands, unwrapping Windows `cmd /c` wrappers, executing via
 * `cmd.exe /d /s /c` on Windows (matching prompt contract), defaulting `cwd` to
 * `os.homedir()`, and decoding output with strict UTF-8 -> GBK fallback.
 */
import { spawn } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import {
  decodeShellOutputBytes,
  findDangerousShellPattern,
  normalizeShellCommandForPlatform,
} from "../engine/readonly-probes.js";
import type { LiveShellExecutionResult, LiveShellRunner } from "./slow-gear.js";

const DEFAULT_MAX_OUTPUT_CHARS = 8_000;

const SECRET_TOKEN_PATTERNS: readonly (readonly [RegExp, string])[] = [
  [/\b(Bearer\s+)[A-Za-z0-9._~+/=-]{12,}/gi, "$1[REDACTED]"],
  [/\b(?:sk|xai|rk|pk)-[A-Za-z0-9_-]{16,}\b/g, "[REDACTED]"],
  [/\bAIza[0-9A-Za-z_-]{20,}\b/g, "[REDACTED]"],
  [
    /\b([A-Z0-9_]*(?:API_KEY|SECRET|TOKEN|PASSWORD|PASSWD)[A-Z0-9_]*\s*[:=]\s*)(?:"[^"\r\n]+"|'[^'\r\n]+'|[^\s"'`]+)/gi,
    "$1[REDACTED]",
  ],
];

export function redactShellSecrets(text: string): string {
  if (!text) return text;
  let out = text;
  for (const [pattern, replacement] of SECRET_TOKEN_PATTERNS) {
    out = out.replace(pattern, replacement);
  }
  return out;
}

const UNIX_DANGEROUS_PATTERNS: readonly (readonly [RegExp, string])[] = [
  [
    /\brm\s+-[^\s]*r[^\s]*\s+(?:\/\s*$|\/\*|~\/?\s*$|~\/?\*|\$HOME\b)/i,
    "destructive recursive delete on root/home",
  ],
  [
    /\b(?:mkfs|diskutil\s+erase|dd\s+if=.*of=\/dev\/)/i,
    "disk formatting / raw device overwrite",
  ],
  [/\b(?:shutdown|reboot|halt|poweroff)\b/i, "system power command"],
  [/:\(\)\s*\{\s*:\s*\|\s*:\s*&\s*\}\s*;\s*:/, "fork bomb"],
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
  const tokenizedHit = findDangerousShellPattern(trimmed);
  if (tokenizedHit) return tokenizedHit;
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
  const maxByteCapture = maxOutputChars * 4 + 256;

  return async (
    command: string,
    runOpts: {
      readonly cwd?: string;
      readonly timeoutMs: number;
      readonly signal: AbortSignal;
    },
  ): Promise<LiveShellExecutionResult> => {
    const trimmed = command.trim();
    const normalized = normalizeShellCommandForPlatform(
      trimmed,
      process.platform,
    );
    const blockedReason =
      checkDangerousShellCommand(trimmed, process.platform) ??
      checkDangerousShellCommand(normalized, process.platform);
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

    const cwd = runOpts.cwd || options.defaultCwd || os.homedir();
    const timeoutMs = Math.max(500, Math.min(60_000, runOpts.timeoutMs));

    return await new Promise<LiveShellExecutionResult>((resolve) => {
      const isWin = process.platform === "win32";
      const posixShell = fs.existsSync("/bin/bash") ? "/bin/bash" : "/bin/sh";
      const child = isWin
        ? spawn("cmd.exe", ["/d", "/s", "/c", `"${normalized}"`], {
            cwd,
            stdio: ["ignore", "pipe", "pipe"],
            windowsVerbatimArguments: true,
            windowsHide: true,
          })
        : spawn(posixShell, ["-c", normalized], {
            cwd,
            stdio: ["ignore", "pipe", "pipe"],
            detached: true,
          });

      const stdoutChunks: Buffer[] = [];
      let stdoutBytes = 0;
      const stderrChunks: Buffer[] = [];
      let stderrBytes = 0;
      let timedOut = false;
      let settled = false;
      let killTimer: NodeJS.Timeout | undefined;

      const decodeCollected = (chunks: readonly Buffer[]): string => {
        if (chunks.length === 0) return "";
        const full = redactShellSecrets(
          decodeShellOutputBytes(Buffer.concat(chunks), process.platform),
        );
        return full.length > maxOutputChars
          ? `${full.slice(0, maxOutputChars)}\n...[truncated]`
          : full;
      };

      const finish = (
        res: LiveShellExecutionResult,
        detachPipes = false,
      ): void => {
        if (settled) return;
        settled = true;
        clearTimeout(timer);
        runOpts.signal.removeEventListener("abort", onAbort);
        if (detachPipes) {
          child.stdout?.destroy();
          child.stderr?.destroy();
          child.unref?.();
        }
        resolve(res);
      };

      const terminate = (): void => {
        if (isWin && child.pid !== undefined) {
          try {
            const killer = spawn(
              "taskkill.exe",
              ["/T", "/F", "/PID", String(child.pid)],
              { stdio: "ignore", windowsHide: true },
            );
            killer.on("error", () => undefined);
          } catch {
            // Fall through to child.kill below.
          }
          try {
            child.kill("SIGTERM");
          } catch {
            // ignore
          }
          killTimer = setTimeout(() => {
            try {
              if (child.exitCode === null) child.kill("SIGKILL");
            } catch {
              // ignore
            }
          }, 500);
          killTimer.unref?.();
          return;
        }

        if (!isWin && child.pid !== undefined) {
          const pgid = child.pid;
          try {
            process.kill(-pgid, "SIGTERM");
          } catch {
            try {
              child.kill("SIGTERM");
            } catch {
              // ignore
            }
          }
          killTimer = setTimeout(() => {
            try {
              process.kill(-pgid, "SIGKILL");
            } catch {
              try {
                if (child.exitCode === null) child.kill("SIGKILL");
              } catch {
                // ignore
              }
            }
          }, 500);
          killTimer.unref?.();
          return;
        }

        try {
          child.kill("SIGTERM");
        } catch {
          // ignore
        }
        killTimer = setTimeout(() => {
          try {
            if (child.exitCode === null) child.kill("SIGKILL");
          } catch {
            // ignore
          }
        }, 500);
        killTimer.unref?.();
      };

      const onAbort = (): void => {
        const stdout = decodeCollected(stdoutChunks);
        const stderr = decodeCollected(stderrChunks);
        terminate();
        finish(
          {
            ok: false,
            reason: "aborted",
            summary: "Shell command aborted",
            stdout,
            stderr,
          },
          true,
        );
      };

      const timer = setTimeout(() => {
        timedOut = true;
        const stdout = decodeCollected(stdoutChunks);
        const stderr = decodeCollected(stderrChunks);
        terminate();
        finish(
          {
            ok: false,
            exitCode: child.exitCode,
            timedOut: true,
            reason: "timeout",
            stdout,
            stderr,
            summary: `Command timed out after ${String(timeoutMs)}ms`,
          },
          true,
        );
      }, timeoutMs);
      timer.unref?.();

      runOpts.signal.addEventListener("abort", onAbort, { once: true });

      child.stdout?.on("data", (chunk: Buffer) => {
        if (stdoutBytes < maxByteCapture) {
          const slice = chunk.subarray(0, maxByteCapture - stdoutBytes);
          stdoutChunks.push(slice);
          stdoutBytes += slice.byteLength;
        }
      });
      child.stderr?.on("data", (chunk: Buffer) => {
        if (stderrBytes < maxByteCapture) {
          const slice = chunk.subarray(0, maxByteCapture - stderrBytes);
          stderrChunks.push(slice);
          stderrBytes += slice.byteLength;
        }
      });

      child.once("error", (err) => {
        if (killTimer) clearTimeout(killTimer);
        finish({
          ok: false,
          reason: "spawn_error",
          summary: `Shell spawn failed: ${err.message}`,
          stderr: err.message,
        });
      });

      child.once("close", (code) => {
        if (killTimer) clearTimeout(killTimer);
        const outTrim = decodeCollected(stdoutChunks);
        const errTrim = decodeCollected(stderrChunks);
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
              ? "Command exited 0"
              : `Command exited ${String(code ?? "null")}`,
        });
      });
    });
  };
}
