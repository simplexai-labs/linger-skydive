import { execFile } from "node:child_process";
import fs from "node:fs";
import fsPromises from "node:fs/promises";
import os from "node:os";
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

const FORK_BOMB_PATTERNS: readonly RegExp[] = [
  /:\s*\(\s*\)\s*\{\s*:\s*\|\s*:\s*&\s*\}\s*;\s*:/,
  /\b([a-zA-Z0-9_.:]+)\s*\(\s*\)\s*\{\s*\1\s*\|\s*\1\s*&\s*\}\s*;?\s*\1\b/,
];

const SHELL_WRAPPER_BINS = new Set([
  "sudo",
  "env",
  "nohup",
  "nice",
  "time",
  "command",
  "builtin",
  "exec",
  "doas",
]);

const SUBSHELL_BINS = new Set([
  "sh",
  "bash",
  "zsh",
  "dash",
  "ksh",
  "pwsh",
  "powershell",
  "powershell.exe",
  "cmd",
  "cmd.exe",
]);

function stripMatchingQuotes(token: string): string {
  if (
    token.length >= 2 &&
    ((token.startsWith('"') && token.endsWith('"')) ||
      (token.startsWith("'") && token.endsWith("'")))
  ) {
    return token.slice(1, -1);
  }
  return token;
}

function splitUnquotedShellSegments(command: string): string[] {
  const segments: string[] = [];
  let current = "";
  let quote: "'" | '"' | undefined;
  let escaped = false;

  const pushCurrent = (): void => {
    const trimmed = current.trim();
    if (trimmed.length > 0) segments.push(trimmed);
    current = "";
  };

  for (let i = 0; i < command.length; i += 1) {
    const ch = command[i]!;
    if (escaped) {
      current += ch;
      escaped = false;
      continue;
    }
    if (ch === "\\" && quote !== "'") {
      current += ch;
      escaped = true;
      continue;
    }
    if (quote) {
      current += ch;
      if (ch === quote) quote = undefined;
      continue;
    }
    if (ch === "'" || ch === '"') {
      quote = ch;
      current += ch;
      continue;
    }
    if (ch === ";" || ch === "\n" || ch === "|" || ch === "`") {
      pushCurrent();
      continue;
    }
    if (ch === "&") {
      pushCurrent();
      if (command[i + 1] === "&") i += 1;
      continue;
    }
    if (ch === "$" && command[i + 1] === "(") {
      pushCurrent();
      i += 1;
      continue;
    }
    if (ch === ")") {
      pushCurrent();
      continue;
    }
    current += ch;
  }
  pushCurrent();
  return segments;
}

function tokenizeShellSegment(segment: string): string[] {
  const tokens: string[] = [];
  let current = "";
  let quote: "'" | '"' | undefined;
  let escaped = false;

  for (let i = 0; i < segment.length; i += 1) {
    const ch = segment[i]!;
    if (escaped) {
      current += ch;
      escaped = false;
      continue;
    }
    if (ch === "\\" && quote !== "'") {
      escaped = true;
      continue;
    }
    if (quote) {
      if (ch === quote) {
        quote = undefined;
      } else {
        current += ch;
      }
      continue;
    }
    if (ch === "'" || ch === '"') {
      quote = ch;
      continue;
    }
    if (/\s/.test(ch)) {
      if (current.length > 0) {
        tokens.push(current);
        current = "";
      }
      continue;
    }
    current += ch;
  }
  if (current.length > 0) {
    tokens.push(current);
  }
  return tokens;
}

function unwrapCommandTokens(tokens: readonly string[]): {
  readonly bin: string;
  readonly args: readonly string[];
} | undefined {
  let idx = 0;
  while (idx < tokens.length) {
    const raw = stripMatchingQuotes(tokens[idx] ?? "").trim();
    if (!raw) {
      idx += 1;
      continue;
    }
    // Skip leading VAR=value assignments.
    if (/^[a-zA-Z_][a-zA-Z0-9_]*=/.test(raw)) {
      idx += 1;
      continue;
    }
    const base = raw.replace(/^.*[/\\]/, "").toLowerCase();
    if (SHELL_WRAPPER_BINS.has(base)) {
      idx += 1;
      // Consume wrapper flags (e.g. `sudo -n -u root`, `nice -n 10`).
      while (idx < tokens.length) {
        const flag = tokens[idx] ?? "";
        if (!flag.startsWith("-") || flag === "--") {
          if (flag === "--") idx += 1;
          break;
        }
        if (
          base === "sudo" &&
          (flag === "-u" || flag === "-g" || flag === "-C" || flag === "-p")
        ) {
          idx += 2;
          continue;
        }
        if (base === "nice" && flag === "-n") {
          idx += 2;
          continue;
        }
        idx += 1;
      }
      continue;
    }
    return {
      bin: base,
      args: tokens.slice(idx + 1).map(stripMatchingQuotes),
    };
  }
  return undefined;
}

function isCatastrophicRmTarget(rawTarget: string): boolean {
  const target = stripMatchingQuotes(rawTarget).trim();
  if (!target) return false;
  // Root filesystem targets: `/`, `//`, `/*`, `//*`, `/..`
  if (/^\/+(?:\*+|\.\.)?$/.test(target)) return true;
  // Home directory targets: `~`, `~/`, `~/*`, `$HOME`, `$HOME/`, `$HOME/*`, `${HOME}`, `${HOME}/*`
  if (/^(?:~|\$HOME|\$\{HOME\})(?:\/+\*?|\/)?$/i.test(target)) return true;
  // Top-level system user home roots: `/Users`, `/Users/*`, `/home`, `/home/*`
  if (/^\/(?:Users|home)(?:\/+\*?|\/)?$/.test(target)) return true;
  return false;
}

function isCatastrophicWindowsTarget(rawTarget: string): boolean {
  const target = stripMatchingQuotes(rawTarget).trim();
  if (!target) return false;
  // Drive roots (`C:\`, `C:\*`, `C:/`, `\`, `\*`).
  if (/^(?:[a-zA-Z]:)?[\\/]+(?:\*+|\.\.)?$/.test(target)) return true;
  if (/^[a-zA-Z]:\*?$/.test(target)) return true;
  // Windows user/system roots (`C:\Users`, `C:\Users\Alice`, `C:\Windows`, `C:\Program Files`).
  if (
    /^[a-zA-Z]:[\\/](?:windows|program files|program files \(x86\)|programdata)(?:[\\/]+\*?|[\\/])?$/i.test(
      target,
    )
  ) {
    return true;
  }
  if (
    /^[a-zA-Z]:[\\/]users(?:[\\/][^\\/*]+)?(?:[\\/]+\*?|[\\/])?$/i.test(target)
  ) {
    return true;
  }
  // Home / profile environment variables (`~`, `$HOME`, `$env:USERPROFILE`, `%USERPROFILE%`, `%SYSTEMDRIVE%`, `%HOMEDRIVE%`).
  if (
    /^(?:~|\$HOME|\$\{HOME\}|\$env:(?:USERPROFILE|HOMEDRIVE|SYSTEMDRIVE|SYSTEMROOT|WINDIR)|%(?:USERPROFILE|HOMEDRIVE|SYSTEMDRIVE|SYSTEMROOT|WINDIR)%)(?:[\\/]+\*?|[\\/])?$/i.test(
      target,
    )
  ) {
    return true;
  }
  return false;
}

function splitWindowsShellSegments(command: string): string[] {
  const segments: string[] = [];
  let current = "";
  let quote: "'" | '"' | undefined;

  const pushCurrent = (): void => {
    const trimmed = current.trim();
    if (trimmed.length > 0) segments.push(trimmed);
    current = "";
  };

  for (let i = 0; i < command.length; i += 1) {
    const ch = command[i]!;
    if (quote) {
      current += ch;
      if (ch === quote) quote = undefined;
      continue;
    }
    if (ch === "'" || ch === '"') {
      quote = ch;
      current += ch;
      continue;
    }
    if (ch === ";" || ch === "\n" || ch === "|") {
      pushCurrent();
      continue;
    }
    if (ch === "&") {
      pushCurrent();
      if (command[i + 1] === "&") i += 1;
      continue;
    }
    current += ch;
  }
  pushCurrent();
  return segments;
}

/**
 * Windows-aware tokenizer where `\` is preserved as a path separator (e.g.
 * `C:\Users\Alice` or `"C:\"`) rather than consumed as a POSIX escape char.
 */
function tokenizeWindowsShellSegment(segment: string): string[] {
  const tokens: string[] = [];
  let current = "";
  let quote: "'" | '"' | undefined;

  for (let i = 0; i < segment.length; i += 1) {
    const ch = segment[i]!;
    if (quote) {
      if (ch === '"' && quote === '"' && segment[i + 1] === '"') {
        current += '"';
        i += 1;
        continue;
      }
      if (ch === quote) {
        quote = undefined;
      } else {
        current += ch;
      }
      continue;
    }
    if (ch === "'" || ch === '"') {
      quote = ch;
      continue;
    }
    if (/\s/.test(ch)) {
      if (current.length > 0) {
        tokens.push(current);
        current = "";
      }
      continue;
    }
    current += ch;
  }
  if (current.length > 0) {
    tokens.push(current);
  }
  return tokens;
}

function hasWindowsSlashSwitch(arg: string, letter: string): boolean {
  const trimmed = arg.trim();
  if (!trimmed.startsWith("/")) return false;
  const switches = trimmed
    .split("/")
    .filter((part) => part.length > 0)
    .map((part) => part.toLowerCase());
  return switches.some(
    (sw) => sw === letter.toLowerCase() || /^[sqfqa]+$/.test(sw) && sw.includes(letter.toLowerCase()),
  );
}

/**
 * Unwraps redundant `cmd /c ...` or `cmd.exe /d /s /c "..."` wrappers on
 * Windows so commands emitted by models reading Windows shell hints execute
 * cleanly inside `powershell.exe -NoProfile -Command` without double-quoting bugs.
 */
export function normalizeShellCommandForPlatform(
  command: string,
  platform: NodeJS.Platform = process.platform,
): string {
  const trimmed = command.trim();
  if (platform !== "win32" || !trimmed) return trimmed;

  const match =
    /^(?:cmd(?:\.exe)?)\s+(?:\/[dDsSqQ]\s+)*\/[cC]\s+([\s\S]+)$/.exec(trimmed);
  if (!match?.[1]) return trimmed;

  const inner = match[1].trim();
  if (
    inner.length >= 2 &&
    ((inner.startsWith('"') &&
      inner.endsWith('"') &&
      !inner.slice(1, -1).includes('"')) ||
      (inner.startsWith("'") &&
        inner.endsWith("'") &&
        !inner.slice(1, -1).includes("'")))
  ) {
    return inner.slice(1, -1).trim();
  }
  return inner;
}

/**
 * Decodes raw process output bytes, preferring strict UTF-8 and falling back
 * to GBK (`cp936`) on Windows so localized Chinese `cmd.exe` / console output
 * never turns into mojibake replacement characters.
 */
export function decodeShellOutputBytes(
  raw: Uint8Array | Buffer | string | null | undefined,
  platform: NodeJS.Platform = process.platform,
): string {
  if (raw === null || raw === undefined) return "";
  if (typeof raw === "string") return raw;
  if (raw.byteLength === 0) return "";
  try {
    return new TextDecoder("utf-8", { fatal: true }).decode(raw);
  } catch {
    if (platform === "win32") {
      try {
        return new TextDecoder("gbk", { fatal: false }).decode(raw);
      } catch {
        // Fall through to non-fatal UTF-8 replacement decoding.
      }
    }
    return new TextDecoder("utf-8", { fatal: false }).decode(raw);
  }
}

function inspectTokenizedCommand(
  bin: string,
  args: readonly string[],
  depth: number,
): string | undefined {
  // Inspect nested `sh -c "..."`, `bash -lc "..."`, `powershell -Command "..."`, `cmd /c "..."`.
  if (SUBSHELL_BINS.has(bin)) {
    for (let i = 0; i < args.length; i += 1) {
      const arg = args[i] ?? "";
      const lower = arg.toLowerCase();
      if (
        /^-[a-z]*c[a-z]*$/i.test(arg) ||
        lower === "-command" ||
        lower === "/c" ||
        hasWindowsSlashSwitch(arg, "c")
      ) {
        const rest =
          lower === "/c" || hasWindowsSlashSwitch(arg, "c")
            ? args.slice(i + 1).join(" ")
            : (args[i + 1] ?? "");
        if (rest) {
          const nestedMatch = findDangerousShellPattern(rest, depth + 1);
          if (nestedMatch) return nestedMatch;
        }
      }
    }
    return undefined;
  }

  // 1. Recursive root/home deletion (POSIX `rm` & PowerShell `Remove-Item` / aliases).
  if (
    bin === "rm" ||
    bin === "remove-item" ||
    bin === "ri" ||
    bin === "rmdir" ||
    bin === "rd" ||
    bin === "del" ||
    bin === "erase"
  ) {
    let isPosixOrPsRecursive = false;
    let isWindowsSlashRecursive = false;
    let endOfFlags = false;
    const targets: string[] = [];

    for (let i = 0; i < args.length; i += 1) {
      const arg = args[i] ?? "";
      if (!endOfFlags && arg === "--") {
        endOfFlags = true;
        continue;
      }
      if (!endOfFlags && arg.startsWith("--")) {
        const lowerFlag = arg.toLowerCase();
        if (
          bin === "rm" &&
          (lowerFlag === "--no-preserve-root" ||
            lowerFlag.startsWith("--no-preserve-root="))
        ) {
          return "rm_no_preserve_root";
        }
        if (lowerFlag === "--recursive") {
          isPosixOrPsRecursive = true;
        }
        continue;
      }
      if (!endOfFlags && arg.startsWith("-") && arg.length > 1) {
        if (
          /^-(?:r|rec|recurse)(?::\$true)?$/i.test(arg) ||
          (bin === "rm" && /^-[a-zA-Z]*r[a-zA-Z]*$/i.test(arg))
        ) {
          isPosixOrPsRecursive = true;
          continue;
        }
        if (/^-(?:path|literalpath)$/i.test(arg)) {
          const nextTarget = args[i + 1];
          if (nextTarget !== undefined) {
            targets.push(nextTarget);
            i += 1;
          }
          continue;
        }
        continue;
      }
      if (
        !endOfFlags &&
        (bin === "rd" || bin === "rmdir" || bin === "del" || bin === "erase") &&
        arg.startsWith("/") &&
        /^\/[a-zA-Z/]+$/.test(arg) &&
        !isCatastrophicRmTarget(arg)
      ) {
        if (hasWindowsSlashSwitch(arg, "s")) {
          isWindowsSlashRecursive = true;
        }
        continue;
      }
      targets.push(arg);
    }

    const hasCatastrophicTarget = targets.some(
      (t) => isCatastrophicRmTarget(t) || isCatastrophicWindowsTarget(t),
    );
    if (isWindowsSlashRecursive && hasCatastrophicTarget) {
      return bin === "del" || bin === "erase"
        ? "windows_del_recursive_root_or_home"
        : "windows_rmdir_recursive_root_or_home";
    }
    if (isPosixOrPsRecursive && hasCatastrophicTarget) {
      return bin === "rm" && targets.some(isCatastrophicRmTarget)
        ? "rm_recursive_root_or_home"
        : "powershell_remove_item_root_or_home";
    }
  }

  // 2. Filesystem / raw disk wipe (`mkfs`, `dd ... of=/dev/...`, `diskutil eraseDisk/partitionDisk`, `format ...`).
  if (
    bin === "mkfs" ||
    bin.startsWith("mkfs.") ||
    bin === "newfs" ||
    bin.startsWith("newfs_")
  ) {
    return "mkfs_filesystem_wipe";
  }

  if (bin === "dd") {
    for (const arg of args) {
      if (
        /^of=\/dev\/(?!null$|zero$|stdout$|stderr$|fd\/)/i.test(arg.trim())
      ) {
        return "dd_raw_device_write";
      }
    }
  }

  if (bin === "diskutil") {
    const sub = (args[0] ?? "").toLowerCase();
    const sub2 = (args[1] ?? "").toLowerCase();
    if (
      sub === "erasedisk" ||
      sub === "erasevolume" ||
      sub === "eraseoptical" ||
      sub === "partitiondisk" ||
      sub === "zerodisk" ||
      sub === "randomdisk" ||
      sub === "secureerase" ||
      (sub === "apfs" &&
        (sub2 === "deletecontainer" || sub2 === "erasevolume"))
    ) {
      return `diskutil_${sub}`;
    }
  }

  if ((bin === "format" || bin === "format.com") && args.length > 0) {
    const firstNonFlag =
      args.find((a) => !a.startsWith("-") && !a.startsWith("/")) ??
      args[0] ??
      "";
    if (
      /^[a-zA-Z]:/.test(firstNonFlag) ||
      firstNonFlag.startsWith("/dev/") ||
      firstNonFlag.startsWith("\\\\.\\") ||
      args.some((a) => /^\/(?:fs|q|p|x)(?::|\b|$)/i.test(a))
    ) {
      return "format_disk";
    }
  }

  // 3. System power / halt (`shutdown`, `reboot`, `halt`, `poweroff`, `init 0`, `init 6`).
  if (
    bin === "shutdown" ||
    bin === "reboot" ||
    bin === "halt" ||
    bin === "poweroff"
  ) {
    return `system_${bin}`;
  }

  if (bin === "init" || bin === "telinit") {
    const runlevel = args.find((a) => !a.startsWith("-"));
    if (runlevel === "0" || runlevel === "6") {
      return `init_${runlevel}`;
    }
  }

  return undefined;
}

/**
 * Inspects a shell command string before execution and returns a descriptive
 * pattern identifier when the command matches a catastrophic destructive
 * operation (spec §19.5), or `undefined` when safe to execute.
 */
export function findDangerousShellPattern(
  command: string,
  depth = 0,
): string | undefined {
  if (depth > 4) return undefined;
  const trimmed = command.trim();
  if (!trimmed) return undefined;

  for (const bombPattern of FORK_BOMB_PATTERNS) {
    if (bombPattern.test(trimmed)) {
      return "fork_bomb";
    }
  }

  // Pass 1: POSIX escape-aware tokenization.
  for (const segment of splitUnquotedShellSegments(trimmed)) {
    const tokens = tokenizeShellSegment(segment);
    const unwrapped = unwrapCommandTokens(tokens);
    if (!unwrapped) continue;
    const hit = inspectTokenizedCommand(unwrapped.bin, unwrapped.args, depth);
    if (hit) return hit;
  }

  // Pass 2: Windows backslash-preserving tokenization (catches `C:\Users`, `"C:\"`, `cmd /c`).
  for (const segment of splitWindowsShellSegments(trimmed)) {
    const tokens = tokenizeWindowsShellSegment(segment);
    const unwrapped = unwrapCommandTokens(tokens);
    if (!unwrapped) continue;
    const hit = inspectTokenizedCommand(unwrapped.bin, unwrapped.args, depth);
    if (hit) return hit;
  }

  return undefined;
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

    const rawCommand = probe.command.trim();
    if (rawCommand.length === 0) {
      return {
        ok: false,
        kind: "shell",
        blocked: false,
        reason: "empty_shell_command",
        summary: "Shell probe command must not be empty.",
      };
    }

    const command = normalizeShellCommandForPlatform(
      rawCommand,
      process.platform,
    );
    const dangerousPattern =
      findDangerousShellPattern(rawCommand) ??
      findDangerousShellPattern(command);
    if (dangerousPattern !== undefined) {
      return {
        ok: false,
        kind: "shell",
        blocked: true,
        reason: "dangerous_shell_command",
        summary: `Blocked catastrophic shell command (${dangerousPattern}).`,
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

    const isCmdExeSyntax =
      process.platform === "win32" &&
      (/^(?:dir|type|copy|move|where|ver|set|findstr|tasklist)\b/i.test(
        command,
      ) &&
        !/\[Console\]|Get-|Select-|Where-Object|ForEach-Object|\$env:/i.test(
          command,
        ));
    const shellFile =
      process.platform === "win32"
        ? isCmdExeSyntax
          ? "cmd.exe"
          : "powershell.exe"
        : fs.existsSync("/bin/zsh")
          ? "/bin/zsh"
          : fs.existsSync("/bin/bash")
            ? "/bin/bash"
            : "/bin/sh";
    const shellArgs =
      process.platform === "win32"
        ? isCmdExeSyntax
          ? ["/d", "/c", command]
          : ["-NoProfile", "-Command", command]
        : shellFile.endsWith("/sh")
          ? ["-c", command]
          : ["-lc", command];
    const cwd = probe.cwd ?? this.#options.workspaceRoot ?? os.homedir();

    return new Promise<ProbeExecutionResult>((resolve) => {
      execFile(
        shellFile,
        shellArgs,
        {
          ...(cwd ? { cwd } : {}),
          timeout: effectiveTimeoutMs,
          maxBuffer: Math.max(4 * 1024 * 1024, maxOutputChars * 8),
          encoding: "buffer",
          windowsHide: true,
          ...(ctx.signal ? { signal: ctx.signal } : {}),
        },
        (error, rawStdout, rawStderr) => {
          const fullStdout = decodeShellOutputBytes(
            rawStdout,
            process.platform,
          );
          const fullStderr = decodeShellOutputBytes(
            rawStderr,
            process.platform,
          );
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
