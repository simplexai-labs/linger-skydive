import { execFile } from "node:child_process";
import fs from "node:fs";
import fsPromises from "node:fs/promises";
import path from "node:path";
import {
  isAllowedProbeKind,
  type AxTreeProbe,
  type FileStatProbe,
  type ReadOnlyProbe,
  type RoiZoomProbe,
  type ShellProbe,
  type TimelineProbe,
} from "./arbiter-types.js";

export const MAX_FILE_STAT_BYTES = 16_384;
export const DEFAULT_SHELL_TIMEOUT_MS = 30_000;
export const DEFAULT_MAX_SHELL_OUTPUT_CHARS = 16_384;
const MAX_DIR_ENTRIES = 128;

export interface ProbeImageAttachment {
  readonly mimeType: string;
  readonly base64Data: string;
  readonly label?: string;
  readonly frameSeq?: number;
}

export interface TimelineRecallOutput {
  readonly summary: string;
  readonly entries?: readonly Readonly<Record<string, unknown>>[];
  readonly images?: readonly ProbeImageAttachment[];
}

export interface AxQueryOutput {
  readonly summary: string;
  readonly elements?: readonly Readonly<Record<string, unknown>>[];
}

export interface RoiZoomOutput {
  readonly summary: string;
  readonly image?: ProbeImageAttachment;
  readonly width?: number;
  readonly height?: number;
}

export interface ReadOnlyProbeExecutorOptions {
  readonly timelineRecall?: (
    probe: TimelineProbe,
    signal?: AbortSignal,
  ) => Promise<TimelineRecallOutput>;
  readonly axQuery?: (
    probe: AxTreeProbe,
    signal?: AbortSignal,
  ) => Promise<AxQueryOutput>;
  readonly roiZoom?: (
    probe: RoiZoomProbe,
    signal?: AbortSignal,
  ) => Promise<RoiZoomOutput>;
  readonly workspaceRoot?: string;
  readonly allowShellProbe?: boolean;
  readonly shellTimeoutMs?: number;
  readonly maxShellOutputChars?: number;
}

export interface ProbeExecutionContext {
  readonly isProactiveWatchTurn?: boolean;
  readonly signal?: AbortSignal;
}

export interface ProbeExecutionResult {
  readonly ok: boolean;
  readonly kind: string;
  readonly blocked?: boolean;
  readonly reason?: string;
  readonly summary: string;
  readonly data?: Readonly<Record<string, unknown>>;
  readonly images?: readonly ProbeImageAttachment[];
}

const SENSITIVE_DIRECTORY_SEGMENTS = new Set([
  ".ssh",
  ".aws",
  ".gnupg",
  ".kube",
  "keychain",
  "keychains",
]);

const SENSITIVE_FILE_PATTERNS: readonly RegExp[] = [
  /^\.env(?:\..+)?$/i,
  /^id_(?:rsa|ed25519|ecdsa|dsa)(?:\..+)?$/i,
  /\.(?:pem|p8|p12|pfx|key|jks|keystore|kdbx)$/i,
  /keychain/i,
  /credentials/i,
  /^\.netrc$/i,
  /^\.git-credentials$/i,
];

function splitCrossPlatformSegments(rawPath: string): readonly string[] {
  return rawPath
    .replace(/\\/g, "/")
    .split("/")
    .filter((segment) => segment.length > 0 && segment !== ".");
}

function hasPathTraversalOrAbsolute(rawPath: string): boolean {
  if (rawPath.length === 0 || rawPath.includes("\0")) return true;
  if (rawPath.startsWith("/") || rawPath.startsWith("\\")) return true;
  if (/^[a-zA-Z]:/.test(rawPath)) return true;
  if (path.isAbsolute(rawPath)) return true;

  const segments = rawPath.replace(/\\/g, "/").split("/");
  for (const segment of segments) {
    if (segment === "..") {
      return true;
    }
  }
  return false;
}

function findSensitiveSecretMatch(
  segments: readonly string[],
): string | undefined {
  for (const rawSegment of segments) {
    const segment = rawSegment.trim();
    if (segment.length === 0) continue;
    const lower = segment.toLowerCase();
    if (SENSITIVE_DIRECTORY_SEGMENTS.has(lower)) {
      return segment;
    }
    for (const pattern of SENSITIVE_FILE_PATTERNS) {
      if (pattern.test(segment)) {
        return segment;
      }
    }
  }
  return undefined;
}

function isPathInsideRoot(realRoot: string, targetPath: string): boolean {
  const rel = path.relative(realRoot, targetPath);
  if (rel === "") return true;
  if (
    rel === ".." ||
    rel.startsWith(`..${path.sep}`) ||
    rel.startsWith("../")
  ) {
    return false;
  }
  return !path.isAbsolute(rel);
}

/**
 * Executes allowlisted Arbiter probes (`timeline`, `ax_tree`, `roi_zoom`,
 * `file_stat`, and opt-in `shell`) with workspace confinement, timeout/output
 * bounds, and proactive-watch blocking.
 */
export class ReadOnlyProbeExecutor {
  readonly #options: ReadOnlyProbeExecutorOptions;

  constructor(options: ReadOnlyProbeExecutorOptions = {}) {
    this.#options = options;
  }

  get allowShellProbe(): boolean {
    return this.#options.allowShellProbe === true;
  }

  get shellTimeoutMs(): number {
    return this.#options.shellTimeoutMs !== undefined &&
      Number.isFinite(this.#options.shellTimeoutMs) &&
      this.#options.shellTimeoutMs > 0
      ? Math.floor(this.#options.shellTimeoutMs)
      : DEFAULT_SHELL_TIMEOUT_MS;
  }

  get maxShellOutputChars(): number {
    return this.#options.maxShellOutputChars !== undefined &&
      Number.isFinite(this.#options.maxShellOutputChars) &&
      this.#options.maxShellOutputChars > 0
      ? Math.floor(this.#options.maxShellOutputChars)
      : DEFAULT_MAX_SHELL_OUTPUT_CHARS;
  }

  async execute(
    probe: ReadOnlyProbe,
    ctx: ProbeExecutionContext = {},
  ): Promise<ProbeExecutionResult> {
    const rawKind =
      typeof (probe as { readonly kind?: unknown } | null)?.kind === "string"
        ? (probe as { readonly kind: string }).kind
        : String((probe as { readonly kind?: unknown } | null)?.kind);

    if (!isAllowedProbeKind(rawKind)) {
      return {
        ok: false,
        kind: rawKind,
        blocked: true,
        reason: "disallowed_probe_kind",
        summary: `Blocked unsafe probe kind "${rawKind}".`,
      };
    }

    if (ctx.signal?.aborted) {
      return {
        ok: false,
        kind: probe.kind,
        reason: "aborted",
        summary: `Probe "${probe.kind}" cancelled before execution.`,
      };
    }

    switch (probe.kind) {
      case "timeline":
        return this.#runTimeline(probe, ctx.signal);
      case "ax_tree":
        return this.#runAxTree(probe, ctx.signal);
      case "roi_zoom":
        return this.#runRoiZoom(probe, ctx.signal);
      case "file_stat":
        return this.#runFileStat(probe, ctx);
      case "shell":
        return this.#runShell(probe, ctx);
    }
  }

  async #runShell(
    probe: ShellProbe,
    ctx: ProbeExecutionContext,
  ): Promise<ProbeExecutionResult> {
    if (ctx.isProactiveWatchTurn === true) {
      return {
        ok: false,
        kind: "shell",
        blocked: true,
        reason: "probes_disabled_in_watch_mode",
        summary:
          "Blocked: shell probes are disabled during proactive watch turns.",
      };
    }

    if (this.#options.allowShellProbe !== true) {
      return {
        ok: false,
        kind: "shell",
        blocked: true,
        reason: "shell_probe_disabled",
        summary: "Blocked: shell probe is disabled.",
      };
    }

    const command = probe.command.trim();
    if (command.length === 0) {
      return {
        ok: false,
        kind: "shell",
        blocked: false,
        reason: "empty_shell_command",
        summary: "Shell probe command must not be empty.",
      };
    }

    const maxTimeoutMs = this.shellTimeoutMs;
    const requestedTimeoutMs =
      probe.timeoutMs !== undefined &&
      Number.isFinite(probe.timeoutMs) &&
      probe.timeoutMs > 0
        ? Math.floor(probe.timeoutMs)
        : maxTimeoutMs;
    const effectiveTimeoutMs = Math.min(requestedTimeoutMs, maxTimeoutMs);
    const maxOutputChars = this.maxShellOutputChars;

    const shellFile =
      process.platform === "win32"
        ? "powershell.exe"
        : fs.existsSync("/bin/zsh")
          ? "/bin/zsh"
          : fs.existsSync("/bin/bash")
            ? "/bin/bash"
            : "/bin/sh";
    const shellArgs =
      process.platform === "win32"
        ? ["-NoProfile", "-Command", command]
        : shellFile.endsWith("/sh")
          ? ["-c", command]
          : ["-lc", command];
    const cwd = probe.cwd ?? this.#options.workspaceRoot;

    return new Promise<ProbeExecutionResult>((resolve) => {
      execFile(
        shellFile,
        shellArgs,
        {
          ...(cwd ? { cwd } : {}),
          timeout: effectiveTimeoutMs,
          maxBuffer: Math.max(4 * 1024 * 1024, maxOutputChars * 8),
          encoding: "utf8",
          windowsHide: true,
          ...(ctx.signal ? { signal: ctx.signal } : {}),
        },
        (error, rawStdout, rawStderr) => {
          const fullStdout = typeof rawStdout === "string" ? rawStdout : "";
          const fullStderr = typeof rawStderr === "string" ? rawStderr : "";
          const stdoutTruncated = fullStdout.length > maxOutputChars;
          const stderrTruncated = fullStderr.length > maxOutputChars;
          const truncated = stdoutTruncated || stderrTruncated;
          const stdout = stdoutTruncated
            ? fullStdout.slice(0, maxOutputChars)
            : fullStdout;
          const stderr = stderrTruncated
            ? fullStderr.slice(0, maxOutputChars)
            : fullStderr;

          if (!error) {
            resolve({
              ok: true,
              kind: "shell",
              summary:
                stdout.trim().length > 0
                  ? stdout.trim().slice(0, 512)
                  : "Shell command completed with exit code 0.",
              data: {
                command,
                exitCode: 0,
                timedOut: false,
                truncated,
                stdout,
                stderr,
              },
            });
            return;
          }

          const execErr = error as NodeJS.ErrnoException & {
            readonly killed?: boolean;
            readonly signal?: NodeJS.Signals | null;
            readonly code?: number | string;
          };
          const aborted = ctx.signal?.aborted === true;
          const timedOut =
            !aborted &&
            (execErr.killed === true ||
              execErr.code === "ETIMEDOUT" ||
              execErr.signal === "SIGTERM");
          const exitCode =
            typeof execErr.code === "number" ? execErr.code : null;
          const reason = aborted
            ? "aborted"
            : timedOut
              ? "shell_timeout"
              : "shell_nonzero_exit";

          resolve({
            ok: false,
            kind: "shell",
            reason,
            summary: timedOut
              ? `Shell command timed out after ${String(effectiveTimeoutMs)}ms.`
              : aborted
                ? "Shell command cancelled."
                : `Shell command exited with code ${String(exitCode ?? execErr.code ?? "error")}.`,
            data: {
              command,
              exitCode,
              timedOut,
              truncated,
              stdout,
              stderr,
              error: execErr.message,
            },
          });
        },
      );
    });
  }

  async #runTimeline(
    probe: TimelineProbe,
    signal?: AbortSignal,
  ): Promise<ProbeExecutionResult> {
    if (!this.#options.timelineRecall) {
      return {
        ok: false,
        kind: "timeline",
        reason: "timeline_recall_unavailable",
        summary: "Timeline recall probe is not configured.",
      };
    }
    const output = await this.#options.timelineRecall(probe, signal);
    return {
      ok: true,
      kind: "timeline",
      summary: output.summary,
      data: output.entries ? { entries: output.entries } : undefined,
      images: output.images,
    };
  }

  async #runAxTree(
    probe: AxTreeProbe,
    signal?: AbortSignal,
  ): Promise<ProbeExecutionResult> {
    if (!this.#options.axQuery) {
      return {
        ok: false,
        kind: "ax_tree",
        reason: "ax_query_unavailable",
        summary: "Accessibility tree probe is not configured.",
      };
    }
    const output = await this.#options.axQuery(probe, signal);
    return {
      ok: true,
      kind: "ax_tree",
      summary: output.summary,
      data: output.elements ? { elements: output.elements } : undefined,
    };
  }

  async #runRoiZoom(
    probe: RoiZoomProbe,
    signal?: AbortSignal,
  ): Promise<ProbeExecutionResult> {
    if (!this.#options.roiZoom) {
      return {
        ok: false,
        kind: "roi_zoom",
        reason: "roi_zoom_unavailable",
        summary: "ROI zoom probe is not configured.",
      };
    }
    const output = await this.#options.roiZoom(probe, signal);
    return {
      ok: true,
      kind: "roi_zoom",
      summary: output.summary,
      data: {
        x: probe.x,
        y: probe.y,
        width: output.width ?? probe.width,
        height: output.height ?? probe.height,
      },
      images: output.image ? [output.image] : undefined,
    };
  }

  async #runFileStat(
    probe: FileStatProbe,
    ctx: ProbeExecutionContext,
  ): Promise<ProbeExecutionResult> {
    if (ctx.isProactiveWatchTurn === true) {
      return {
        ok: false,
        kind: "file_stat",
        blocked: true,
        reason: "probes_disabled_in_watch_mode",
        summary:
          "Blocked: filesystem probes are disabled during proactive watch turns.",
      };
    }

    if (!this.#options.workspaceRoot) {
      return {
        ok: false,
        kind: "file_stat",
        blocked: true,
        reason: "workspace_root_unavailable",
        summary: "Blocked: no workspace root configured for file_stat.",
      };
    }

    let realRoot: string;
    try {
      realRoot = fs.realpathSync(this.#options.workspaceRoot);
    } catch {
      return {
        ok: false,
        kind: "file_stat",
        blocked: true,
        reason: "workspace_root_unavailable",
        summary: "Blocked: configured workspace root does not exist.",
      };
    }

    const rawRelativePath = probe.relativePath.trim();
    if (hasPathTraversalOrAbsolute(rawRelativePath)) {
      return {
        ok: false,
        kind: "file_stat",
        blocked: true,
        reason: "path_traversal_blocked",
        summary: `Blocked: path "${rawRelativePath}" escapes workspace boundaries.`,
      };
    }

    const requestedSegments = splitCrossPlatformSegments(rawRelativePath);
    const requestedSensitive = findSensitiveSecretMatch(requestedSegments);
    if (requestedSensitive !== undefined) {
      return {
        ok: false,
        kind: "file_stat",
        blocked: true,
        reason: "sensitive_path_blocked",
        summary: `Blocked: access to sensitive path component "${requestedSensitive}" is forbidden.`,
      };
    }

    const normalizedRel = requestedSegments.join(path.sep);
    const candidatePath = path.resolve(realRoot, normalizedRel);
    if (!isPathInsideRoot(realRoot, candidatePath)) {
      return {
        ok: false,
        kind: "file_stat",
        blocked: true,
        reason: "path_traversal_blocked",
        summary: `Blocked: resolved path escapes workspace root.`,
      };
    }

    let realTargetPath: string;
    try {
      realTargetPath = fs.realpathSync(candidatePath);
    } catch (error) {
      // Check if candidatePath is a dangling symlink attempting to escape or hit a secret.
      try {
        const lstat = fs.lstatSync(candidatePath);
        if (lstat.isSymbolicLink()) {
          const linkTarget = fs.readlinkSync(candidatePath);
          const resolvedLink = path.resolve(
            path.dirname(candidatePath),
            linkTarget,
          );
          if (!isPathInsideRoot(realRoot, resolvedLink)) {
            return {
              ok: false,
              kind: "file_stat",
              blocked: true,
              reason: "symlink_escape_blocked",
              summary:
                "Blocked: symbolic link points outside the workspace root.",
            };
          }
        }
      } catch {
        // Not a symlink; fall through to standard not_found handling.
      }

      const code = (error as NodeJS.ErrnoException | undefined)?.code;
      if (code === "ENOENT" || code === "ENOTDIR") {
        return {
          ok: false,
          kind: "file_stat",
          blocked: false,
          reason: "not_found",
          summary: `Path "${rawRelativePath}" does not exist in workspace.`,
        };
      }
      return {
        ok: false,
        kind: "file_stat",
        blocked: true,
        reason: "realpath_failed",
        summary: `Blocked: failed to resolve path "${rawRelativePath}".`,
      };
    }

    if (!isPathInsideRoot(realRoot, realTargetPath)) {
      return {
        ok: false,
        kind: "file_stat",
        blocked: true,
        reason: "symlink_escape_blocked",
        summary: "Blocked: symbolic link escapes outside the workspace root.",
      };
    }

    const realRel = path.relative(realRoot, realTargetPath);
    const realSegments = splitCrossPlatformSegments(realRel);
    const resolvedSensitive = findSensitiveSecretMatch(realSegments);
    if (resolvedSensitive !== undefined) {
      return {
        ok: false,
        kind: "file_stat",
        blocked: true,
        reason: "sensitive_path_blocked",
        summary: `Blocked: resolved target references sensitive path component "${resolvedSensitive}".`,
      };
    }

    const stat = await fsPromises.stat(realTargetPath);
    if (stat.isDirectory()) {
      const dirents = await fsPromises.readdir(realTargetPath, {
        withFileTypes: true,
      });
      const visibleEntries = dirents
        .filter((d) => findSensitiveSecretMatch([d.name]) === undefined)
        .map((d) => ({
          name: d.name,
          type: d.isDirectory()
            ? "dir"
            : d.isSymbolicLink()
              ? "symlink"
              : "file",
        }))
        .sort((a, b) => a.name.localeCompare(b.name));
      const truncated = visibleEntries.length > MAX_DIR_ENTRIES;
      const entries = visibleEntries.slice(0, MAX_DIR_ENTRIES);
      return {
        ok: true,
        kind: "file_stat",
        summary: `Directory "${rawRelativePath}" (${entries.length} entries${truncated ? ", truncated" : ""}).`,
        data: {
          relativePath: realRel || ".",
          type: "directory",
          mtimeIso: stat.mtime.toISOString(),
          entries,
          truncated,
        },
      };
    }

    if (!stat.isFile()) {
      return {
        ok: false,
        kind: "file_stat",
        blocked: true,
        reason: "unsupported_file_type",
        summary: `Blocked: "${rawRelativePath}" is not a regular file or directory.`,
      };
    }

    const requestedBytes =
      probe.maxBytes !== undefined && Number.isFinite(probe.maxBytes)
        ? Math.max(1, Math.floor(probe.maxBytes))
        : MAX_FILE_STAT_BYTES;
    const effectiveMaxBytes = Math.min(requestedBytes, MAX_FILE_STAT_BYTES);
    const bytesToRead = Math.min(stat.size, effectiveMaxBytes);

    let content = "";
    let bytesRead = 0;
    if (bytesToRead > 0) {
      const buffer = Buffer.alloc(bytesToRead);
      const handle = await fsPromises.open(realTargetPath, "r");
      try {
        const readResult = await handle.read(buffer, 0, bytesToRead, 0);
        bytesRead = readResult.bytesRead;
        content = buffer.subarray(0, bytesRead).toString("utf8");
      } finally {
        await handle.close();
      }
    }

    const truncated = stat.size > effectiveMaxBytes;
    return {
      ok: true,
      kind: "file_stat",
      summary: `File "${rawRelativePath}" (${stat.size} bytes, read ${bytesRead} bytes${truncated ? ", truncated" : ""}).`,
      data: {
        relativePath: realRel,
        type: "file",
        sizeBytes: stat.size,
        bytesRead,
        truncated,
        mtimeIso: stat.mtime.toISOString(),
        content,
      },
    };
  }
}
