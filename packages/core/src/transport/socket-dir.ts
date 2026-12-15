import { randomBytes, timingSafeEqual } from "node:crypto";
import { chmodSync, lstatSync, mkdirSync, rmSync } from "node:fs";
import path from "node:path";
import { MAX_SOCKET_PATH_BYTES } from "../protocol/types.js";

export interface SocketDirOptions {
  readonly baseDir?: string;
  readonly socketName?: string;
}

export interface SecureSocketLocation {
  readonly dirPath: string;
  readonly socketPath: string;
  readonly ownedByServer: boolean;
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

export function assertValidSocketPathLength(socketPath: string): void {
  const bytes = Buffer.byteLength(socketPath, "utf8");
  if (bytes > MAX_SOCKET_PATH_BYTES) {
    throw new Error(
      `Unix socket path exceeds ${MAX_SOCKET_PATH_BYTES} bytes (${bytes}): ${socketPath}`,
    );
  }
}

export function verifySecureSocketDir(dirPath: string): void {
  const stat = lstatSync(dirPath);
  if (stat.isSymbolicLink()) {
    throw new Error(`Socket directory must not be a symlink: ${dirPath}`);
  }
  if (!stat.isDirectory()) {
    throw new Error(`Socket path parent is not a directory: ${dirPath}`);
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
  if (options.baseDir !== undefined) {
    const baseStat = lstatSync(options.baseDir);
    if (baseStat.isSymbolicLink()) {
      throw new Error(
        `Socket baseDir must not be a symlink: ${options.baseDir}`,
      );
    }
    if (!baseStat.isDirectory()) {
      throw new Error(
        `Socket baseDir is not a directory: ${options.baseDir}`,
      );
    }
  }
  const baseDir = options.baseDir ?? "/tmp";
  const socketName = options.socketName ?? "control.sock";
  const uid =
    typeof process.getuid === "function" ? String(process.getuid()) : "user";
  const suffix = randomBytes(4).toString("hex");
  const dirPath = path.join(baseDir, `linger-skydive-${uid}-${suffix}`);

  mkdirSync(dirPath, { recursive: false, mode: 0o700 });
  chmodSync(dirPath, 0o700);
  verifySecureSocketDir(dirPath);

  const socketPath = path.join(dirPath, socketName);
  assertValidSocketPathLength(socketPath);

  return {
    dirPath,
    socketPath,
    ownedByServer: true,
  };
}

export function prepareExistingSocketPath(socketPath: string): void {
  assertValidSocketPathLength(socketPath);
  const dirPath = path.dirname(socketPath);
  verifySecureSocketDir(dirPath);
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
