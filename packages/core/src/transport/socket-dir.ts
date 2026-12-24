import { randomBytes, randomUUID, timingSafeEqual } from "node:crypto";
import {
  chmodSync,
  lstatSync,
  mkdirSync,
  readFileSync,
  readdirSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { MAX_SOCKET_PATH_BYTES } from "../protocol/types.js";

export const SOCKET_OWNER_METADATA_FILE = "owner.json";
export const WINDOWS_NAMED_PIPE_PREFIX = "\\\\.\\pipe\\";
const MAX_WINDOWS_NAMED_PIPE_CHARS = 256;
const UNMARKED_STALE_MIN_AGE_MS = 30_000;

export function isWindowsNamedPipePath(socketPath: string): boolean {
  return socketPath.startsWith(WINDOWS_NAMED_PIPE_PREFIX);
}

export function buildWindowsNamedPipePath(
  sessionId: string,
  socketName = "control.sock",
  randomSuffix = randomBytes(4).toString("hex"),
): string {
  const sanitizedSession =
    sessionId.replace(/[^a-zA-Z0-9_-]/g, "").slice(0, 32) || "session";
  const baseName = socketName
    .replace(/\.sock$/i, "")
    .replace(/[^a-zA-Z0-9_-]/g, "")
    .slice(0, 24);
  const channelSegment =
    baseName && baseName !== "control" ? `${baseName}-` : "";
  const sanitizedSuffix =
    randomSuffix.replace(/[^a-zA-Z0-9_-]/g, "").slice(0, 16) ||
    randomBytes(4).toString("hex");
  return `${WINDOWS_NAMED_PIPE_PREFIX}linger-skydive-${channelSegment}${sanitizedSession}-${sanitizedSuffix}`;
}

export function defaultSocketBaseDir(
  platform: NodeJS.Platform = process.platform,
): string {
  const sysTmp = tmpdir();
  if (platform === "win32") {
    return sysTmp;
  }
  const worstCase = path.join(
    sysTmp,
    "linger-skydive-999999-ffffffff",
    "settings.sock",
  );
  if (Buffer.byteLength(worstCase, "utf8") <= MAX_SOCKET_PATH_BYTES) {
    return sysTmp;
  }
  return "/tmp";
}

export interface SocketDirOwnerMetadata {
  readonly pid: number;
  readonly uid?: number;
  readonly startedAtWallMs: number;
  readonly sessionId: string;
}

export interface SocketDirOptions {
  readonly baseDir?: string;
  readonly socketName?: string;
  readonly sessionId?: string;
  readonly ownerPid?: number;
  readonly startedAtWallMs?: number;
  readonly cleanupStale?: boolean;
  readonly platform?: NodeJS.Platform;
}

export interface SecureSocketLocation {
  readonly dirPath: string;
  readonly socketPath: string;
  readonly ownedByServer: boolean;
  readonly owner?: SocketDirOwnerMetadata;
}

export interface CleanupStaleSocketDirsOptions {
  readonly baseDir?: string;
  readonly currentPid?: number;
  readonly nowWallMs?: number;
  readonly isProcessAlive?: (pid: number) => boolean;
}

function defaultIsProcessAlive(pid: number): boolean {
  if (!Number.isInteger(pid) || pid <= 0) return false;
  try {
    process.kill(pid, 0);
    return true;
  } catch (error) {
    return (error as NodeJS.ErrnoException).code === "EPERM";
  }
}

/**
 * Idempotently removes orphaned `linger-skydive-<uid>-*` socket directories
 * left behind by crashed processes (`SIGKILL`), while never touching symlinks,
 * directories owned by other UIDs, or directories belonging to live PIDs [D4-07].
 */
export function cleanupStaleSkydiveSocketDirs(
  options: CleanupStaleSocketDirsOptions = {},
): readonly string[] {
  const baseDir = options.baseDir ?? defaultSocketBaseDir();
  const currentPid = options.currentPid ?? process.pid;
  const nowWallMs = options.nowWallMs ?? Date.now();
  const isAlive = options.isProcessAlive ?? defaultIsProcessAlive;
  const currentUid =
    typeof process.getuid === "function" ? process.getuid() : undefined;
  const uidSegment = currentUid !== undefined ? String(currentUid) : "user";
  const prefix = `linger-skydive-${uidSegment}-`;

  let entries: string[];
  try {
    const baseStat = lstatSync(baseDir);
    if (baseStat.isSymbolicLink() || !baseStat.isDirectory()) {
      return [];
    }
    entries = readdirSync(baseDir);
  } catch {
    return [];
  }

  const removed: string[] = [];
  for (const name of entries) {
    if (!name.startsWith(prefix)) continue;
    const candidateDir = path.join(baseDir, name);
    try {
      const stat = lstatSync(candidateDir);
      if (stat.isSymbolicLink() || !stat.isDirectory()) continue;
      if (currentUid !== undefined && stat.uid !== currentUid) continue;

      const ownerPath = path.join(candidateDir, SOCKET_OWNER_METADATA_FILE);
      let shouldRemove = false;
      try {
        const ownerStat = lstatSync(ownerPath);
        if (!ownerStat.isSymbolicLink() && ownerStat.isFile()) {
          const parsed = JSON.parse(
            readFileSync(ownerPath, "utf8"),
          ) as Partial<SocketDirOwnerMetadata>;
          if (
            typeof parsed.pid === "number" &&
            Number.isInteger(parsed.pid) &&
            parsed.pid > 0
          ) {
            if (parsed.pid !== currentPid && !isAlive(parsed.pid)) {
              shouldRemove = true;
            }
          }
        }
      } catch (err) {
        if ((err as NodeJS.ErrnoException).code === "ENOENT") {
          // Legacy directory without owner.json: only clean up if old enough
          // not to race with an in-progress startup and contains no live socket.
          if (nowWallMs - stat.mtimeMs >= UNMARKED_STALE_MIN_AGE_MS) {
            // Never remove legacy unmarked directories unless explicitly abandoned
            // without a socket file.
            const sockPath = path.join(candidateDir, "control.sock");
            try {
              lstatSync(sockPath);
            } catch (sockErr) {
              if ((sockErr as NodeJS.ErrnoException).code === "ENOENT") {
                shouldRemove = true;
              }
            }
          }
        }
      }

      if (shouldRemove) {
        rmSync(candidateDir, { recursive: true, force: true });
        removed.push(candidateDir);
      }
    } catch {
      // Best-effort per-entry cleanup; never fail startup on transient races.
    }
  }
  return removed;
}

export function generateAuthToken(): string {
  return randomBytes(32).toString("hex");
}

export function verifyAuthToken(
  expectedHex: string,
  candidateHex: string,
): boolean {
  if (
    expectedHex.length === 0 ||
    candidateHex.length === 0 ||
    expectedHex.length !== candidateHex.length
  ) {
    return false;
  }
  const expectedBuf = Buffer.from(expectedHex, "utf8");
  const candidateBuf = Buffer.from(candidateHex, "utf8");
  if (expectedBuf.byteLength !== candidateBuf.byteLength) {
    return false;
  }
  return timingSafeEqual(expectedBuf, candidateBuf);
}

export function assertValidSocketPathLength(
  socketPath: string,
  platform: NodeJS.Platform = process.platform,
): void {
  if (platform === "win32" || isWindowsNamedPipePath(socketPath)) {
    if (isWindowsNamedPipePath(socketPath)) {
      const pipeName = socketPath.slice(WINDOWS_NAMED_PIPE_PREFIX.length);
      if (pipeName.length === 0 || pipeName.includes("\\")) {
        throw new Error(`Invalid Windows named pipe path: ${socketPath}`);
      }
      if (socketPath.length > MAX_WINDOWS_NAMED_PIPE_CHARS) {
        throw new Error(
          `Windows named pipe path exceeds ${MAX_WINDOWS_NAMED_PIPE_CHARS} characters (${socketPath.length}): ${socketPath}`,
        );
      }
    }
    return;
  }
  const bytes = Buffer.byteLength(socketPath, "utf8");
  if (bytes > MAX_SOCKET_PATH_BYTES) {
    throw new Error(
      `Unix socket path exceeds ${MAX_SOCKET_PATH_BYTES} bytes (${bytes}): ${socketPath}`,
    );
  }
}

export function verifySecureSocketDir(
  dirPath: string,
  platform: NodeJS.Platform = process.platform,
): void {
  const stat = lstatSync(dirPath);
  if (stat.isSymbolicLink()) {
    throw new Error(`Socket directory must not be a symlink: ${dirPath}`);
  }
  if (!stat.isDirectory()) {
    throw new Error(`Socket path parent is not a directory: ${dirPath}`);
  }
  if (platform === "win32") {
    return;
  }
  const currentUid =
    typeof process.getuid === "function" ? process.getuid() : undefined;
  if (currentUid !== undefined && stat.uid !== currentUid) {
    throw new Error(
      `Socket directory ${dirPath} owned by uid ${stat.uid}, expected ${currentUid}`,
    );
  }
  const mode = stat.mode & 0o777;
  if (mode !== 0o700) {
    throw new Error(
      `Socket directory ${dirPath} has insecure mode ${mode.toString(8)}, expected 700`,
    );
  }
}

export function createSecureSocketDir(
  options: SocketDirOptions = {},
): SecureSocketLocation {
  const platform = options.platform ?? process.platform;
  if (options.baseDir !== undefined) {
    const baseStat = lstatSync(options.baseDir);
    if (baseStat.isSymbolicLink()) {
      throw new Error(
        `Socket baseDir must not be a symlink: ${options.baseDir}`,
      );
    }
    if (!baseStat.isDirectory()) {
      throw new Error(`Socket baseDir is not a directory: ${options.baseDir}`);
    }
  }
  const baseDir = options.baseDir ?? defaultSocketBaseDir(platform);
  if (options.cleanupStale !== false) {
    cleanupStaleSkydiveSocketDirs({
      baseDir,
      currentPid: options.ownerPid ?? process.pid,
      nowWallMs: options.startedAtWallMs ?? Date.now(),
    });
  }
  const socketName = options.socketName ?? "control.sock";
  const currentUid =
    platform !== "win32" && typeof process.getuid === "function"
      ? process.getuid()
      : undefined;
  const uid = currentUid !== undefined ? String(currentUid) : "user";
  const suffix = randomBytes(4).toString("hex");
  const dirPath = path.join(baseDir, `linger-skydive-${uid}-${suffix}`);

  mkdirSync(dirPath, { recursive: false, mode: 0o700 });
  if (platform !== "win32") {
    chmodSync(dirPath, 0o700);
  }
  verifySecureSocketDir(dirPath, platform);

  const owner: SocketDirOwnerMetadata = {
    pid: options.ownerPid ?? process.pid,
    ...(currentUid !== undefined ? { uid: currentUid } : {}),
    startedAtWallMs: options.startedAtWallMs ?? Date.now(),
    sessionId: options.sessionId ?? randomUUID(),
  };
  writeFileSync(
    path.join(dirPath, SOCKET_OWNER_METADATA_FILE),
    JSON.stringify(owner),
    { mode: 0o600 },
  );

  const socketPath =
    platform === "win32"
      ? buildWindowsNamedPipePath(owner.sessionId, socketName, suffix)
      : path.join(dirPath, socketName);
  assertValidSocketPathLength(socketPath, platform);

  return {
    dirPath,
    socketPath,
    ownedByServer: true,
    owner,
  };
}

export function prepareExistingSocketPath(
  socketPath: string,
  platform: NodeJS.Platform = process.platform,
): void {
  if (platform === "win32" || isWindowsNamedPipePath(socketPath)) {
    assertValidSocketPathLength(socketPath, platform);
    return;
  }
  assertValidSocketPathLength(socketPath, platform);
  const dirPath = path.dirname(socketPath);
  verifySecureSocketDir(dirPath, platform);
  try {
    const existing = lstatSync(socketPath);
    if (existing.isSymbolicLink() || !existing.isSocket()) {
      throw new Error(`Refusing to unlink non-socket path at ${socketPath}`);
    }
    rmSync(socketPath, { force: true });
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== "ENOENT") {
      throw error;
    }
  }
}
