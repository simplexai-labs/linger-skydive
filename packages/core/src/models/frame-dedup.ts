import { createHash } from "node:crypto";
import type {
  ChatWireContentPart,
  ChatWireImagePart,
  ChatWireImageUrl,
  ChatWireMessage,
} from "../context/prefix-ledger.js";

export const LINGER_BLOB_PREFIX = "linger-blob://";
const BLOB_KEY_HEX_LEN = 24;
const BLOB_KEY_RE = /^[0-9a-f]{24}$/;
const DATA_IMAGE_PREFIX = "data:image/";

export function computeFrameBlobKey(dataUrl: string): string {
  return createHash("sha256")
    .update(dataUrl)
    .digest("hex")
    .slice(0, BLOB_KEY_HEX_LEN);
}

export function isValidFrameBlobKey(key: string): boolean {
  return BLOB_KEY_RE.test(key);
}

export interface DedupCompressResult {
  readonly messages: ChatWireMessage[];
  readonly uploadedKeys: readonly string[];
  readonly reusedKeys: readonly string[];
}

export class FrameDedupMissingKeysError extends Error {
  readonly status = 409;
  readonly missingKeys: readonly string[];

  constructor(missingKeys: readonly string[], message?: string) {
    super(
      message ??
        `Server missing frame dedup keys (${String(missingKeys.length)}): ${missingKeys.join(", ")}`,
    );
    this.name = "FrameDedupMissingKeysError";
    this.missingKeys = [...missingKeys];
  }
}

function extractMissingKeysFrom409(value: unknown): readonly string[] | null {
  if (typeof value !== "object" || value === null) return null;
  const record = value as Record<string, unknown>;
  const status =
    typeof record.status === "number"
      ? record.status
      : typeof record.statusCode === "number"
        ? record.statusCode
        : undefined;
  if (status !== 409) return null;

  const direct = record.missingKeys ?? record.missing_keys;
  if (Array.isArray(direct)) {
    const keys = direct.filter(
      (item): item is string => typeof item === "string" && item.length > 0,
    );
    if (keys.length > 0) return keys;
  }

  const body = record.body;
  if (typeof body === "object" && body !== null) {
    const bodyRec = body as Record<string, unknown>;
    const nested = bodyRec.missingKeys ?? bodyRec.missing_keys;
    if (Array.isArray(nested)) {
      const keys = nested.filter(
        (item): item is string => typeof item === "string" && item.length > 0,
      );
      if (keys.length > 0) return keys;
    }
  }

  return null;
}

function toKeySet(
  forceKeys?: ReadonlySet<string> | readonly string[],
): ReadonlySet<string> {
  if (!forceKeys) return new Set<string>();
  return forceKeys instanceof Set ? forceKeys : new Set<string>(forceKeys);
}

/**
 * Per-session SHA-256 content-addressed image deduplication client for
 * self-hosted or tunnel inference gateways.
 */
export class FrameDedupClient {
  private readonly confirmedKeys = new Set<string>();

  get confirmedCount(): number {
    return this.confirmedKeys.size;
  }

  hasKey(key: string): boolean {
    return this.confirmedKeys.has(key);
  }

  /**
   * Produces a new message array where already-uploaded data:image/... URLs are
   * replaced with linger-blob://<sha24>, and newly uploaded images carry blob_key.
   * Never mutates input messages.
   */
  compressMessages(
    messages: readonly ChatWireMessage[],
    forceKeys?: ReadonlySet<string> | readonly string[],
  ): DedupCompressResult {
    const forceSet = toKeySet(forceKeys);
    const uploadedKeys: string[] = [];
    const uploadedSet = new Set<string>();
    const reusedKeys: string[] = [];
    const reusedSet = new Set<string>();
    const seenInBatch = new Set<string>();

    const outMessages: ChatWireMessage[] = messages.map((msg) => {
      if (typeof msg.content === "string") {
        return { role: msg.role, content: msg.content };
      }

      const nextParts: ChatWireContentPart[] = msg.content.map((part) => {
        if (part.type !== "image_url") {
          return { type: "text", text: part.text };
        }

        const url = part.image_url.url;
        if (!url.startsWith(DATA_IMAGE_PREFIX)) {
          return {
            type: "image_url",
            image_url: { ...part.image_url },
          };
        }

        const key = computeFrameBlobKey(url);
        const alreadyConfirmed =
          this.confirmedKeys.has(key) && !forceSet.has(key);

        if (alreadyConfirmed || seenInBatch.has(key)) {
          if (!reusedSet.has(key)) {
            reusedSet.add(key);
            reusedKeys.push(key);
          }
          const imageUrl: ChatWireImageUrl = {
            url: `${LINGER_BLOB_PREFIX}${key}`,
            ...(part.image_url.detail !== undefined
              ? { detail: part.image_url.detail }
              : {}),
          };
          return {
            type: "image_url",
            image_url: imageUrl,
          };
        }

        seenInBatch.add(key);
        if (!uploadedSet.has(key)) {
          uploadedSet.add(key);
          uploadedKeys.push(key);
        }

        const imageUrl: ChatWireImageUrl = {
          url,
          blob_key: key,
          ...(part.image_url.detail !== undefined
            ? { detail: part.image_url.detail }
            : {}),
        };
        return {
          type: "image_url",
          image_url: imageUrl,
        };
      });

      return {
        role: msg.role,
        content: nextParts,
      };
    });

    return {
      messages: outMessages,
      uploadedKeys,
      reusedKeys,
    };
  }

  confirmUploaded(keys: Iterable<string>): void {
    for (const key of keys) {
      if (key.length > 0) {
        this.confirmedKeys.add(key);
      }
    }
  }

  invalidateKeys(missingKeys: Iterable<string>): void {
    for (const key of missingKeys) {
      this.confirmedKeys.delete(key);
    }
  }

  reset(): void {
    this.confirmedKeys.clear();
  }

  /**
   * Executes an inference request with deduplicated frames.
   * On a 409 missing-keys error or response, invalidates ONLY the missing keys
   * and retries once with only those frames re-hydrated.
   */
  async executeWithDedupRetry<T>(
    messages: readonly ChatWireMessage[],
    sendFn: (
      compressedMessages: ChatWireMessage[],
      attempt: number,
    ) => Promise<T>,
  ): Promise<T> {
    const first = this.compressMessages(messages);
    let missingKeys: readonly string[] | null;

    try {
      const response = await sendFn(first.messages, 0);
      missingKeys = extractMissingKeysFrom409(response);
      if (!missingKeys) {
        this.confirmUploaded(first.uploadedKeys);
        return response;
      }
    } catch (err: unknown) {
      missingKeys = extractMissingKeysFrom409(err);
      if (!missingKeys) {
        throw err;
      }
    }

    // Invalidate ONLY the missing keys; other confirmed keys remain deduplicated.
    this.invalidateKeys(missingKeys);
    const retry = this.compressMessages(messages, new Set(missingKeys));
    const retryResponse = await sendFn(retry.messages, 1);
    const retryMissing = extractMissingKeysFrom409(retryResponse);
    if (!retryMissing) {
      this.confirmUploaded(retry.uploadedKeys);
    }
    return retryResponse;
  }
}

export interface SessionBlobCacheOptions {
  readonly maxSessions?: number;
  readonly maxImagesPerSession?: number;
  readonly sessionTtlMs?: number;
  readonly nowMs?: () => number;
}

interface SessionBlobBucket {
  lastAccessMs: number;
  readonly blobs: Map<string, string>;
}

const DEFAULT_MAX_SESSIONS = 64;
const DEFAULT_MAX_IMAGES_PER_SESSION = 128;
const DEFAULT_SESSION_TTL_MS = 30 * 60 * 1000;

/**
 * Server/middleware-side per-session LRU image blob store with strict session isolation.
 */
export class SessionBlobCache {
  private readonly maxSessions: number;
  private readonly maxImagesPerSession: number;
  private readonly sessionTtlMs: number;
  private readonly nowMs: () => number;
  private readonly sessions = new Map<string, SessionBlobBucket>();

  constructor(options: SessionBlobCacheOptions = {}) {
    this.maxSessions = Math.max(
      1,
      Math.floor(options.maxSessions ?? DEFAULT_MAX_SESSIONS),
    );
    this.maxImagesPerSession = Math.max(
      1,
      Math.floor(options.maxImagesPerSession ?? DEFAULT_MAX_IMAGES_PER_SESSION),
    );
    this.sessionTtlMs = Math.max(
      1,
      Math.floor(options.sessionTtlMs ?? DEFAULT_SESSION_TTL_MS),
    );
    this.nowMs = options.nowMs ?? (() => Date.now());
  }

  get sessionCount(): number {
    this.pruneExpired();
    return this.sessions.size;
  }

  sessionImageCount(sessionId: string): number {
    const bucket = this.getValidBucket(sessionId, false);
    return bucket ? bucket.blobs.size : 0;
  }

  put(sessionId: string, key: string, dataUrl: string): void {
    if (sessionId.length === 0 || key.length === 0) return;
    const now = this.nowMs();
    this.pruneExpired(now);

    let bucket = this.sessions.get(sessionId);
    if (!bucket) {
      while (this.sessions.size >= this.maxSessions) {
        const oldestSession = this.sessions.keys().next().value;
        if (oldestSession === undefined) break;
        this.sessions.delete(oldestSession);
      }
      bucket = { lastAccessMs: now, blobs: new Map<string, string>() };
      this.sessions.set(sessionId, bucket);
    } else {
      // Promote session to MRU.
      this.sessions.delete(sessionId);
      bucket.lastAccessMs = now;
      this.sessions.set(sessionId, bucket);
    }

    // Promote or insert blob key as MRU within this session.
    if (bucket.blobs.has(key)) {
      bucket.blobs.delete(key);
    }
    bucket.blobs.set(key, dataUrl);

    while (bucket.blobs.size > this.maxImagesPerSession) {
      const oldestKey = bucket.blobs.keys().next().value;
      if (oldestKey === undefined) break;
      bucket.blobs.delete(oldestKey);
    }
  }

  get(sessionId: string, key: string): string | undefined {
    const bucket = this.getValidBucket(sessionId, true);
    if (!bucket) return undefined;
    const dataUrl = bucket.blobs.get(key);
    if (dataUrl === undefined) return undefined;

    // Promote key to MRU within this session.
    bucket.blobs.delete(key);
    bucket.blobs.set(key, dataUrl);
    return dataUrl;
  }

  deleteSession(sessionId: string): void {
    this.sessions.delete(sessionId);
  }

  clear(): void {
    this.sessions.clear();
  }

  pruneExpired(now = this.nowMs()): number {
    let removed = 0;
    for (const [sessionId, bucket] of this.sessions) {
      if (now - bucket.lastAccessMs > this.sessionTtlMs) {
        this.sessions.delete(sessionId);
        removed += 1;
      }
    }
    return removed;
  }

  private getValidBucket(
    sessionId: string,
    touch: boolean,
  ): SessionBlobBucket | undefined {
    const bucket = this.sessions.get(sessionId);
    if (!bucket) return undefined;
    const now = this.nowMs();
    if (now - bucket.lastAccessMs > this.sessionTtlMs) {
      this.sessions.delete(sessionId);
      return undefined;
    }
    if (touch) {
      this.sessions.delete(sessionId);
      bucket.lastAccessMs = now;
      this.sessions.set(sessionId, bucket);
    }
    return bucket;
  }
}

export interface DedupRequestBody {
  readonly messages: readonly ChatWireMessage[];
  readonly [key: string]: unknown;
}

export interface HydrateDedupSuccess<T extends DedupRequestBody> {
  readonly ok: true;
  readonly body: T;
  readonly hydratedCount: number;
  readonly storedCount: number;
}

export interface HydrateDedupMissing {
  readonly ok: false;
  readonly status: 409;
  readonly missingKeys: readonly string[];
}

export type HydrateDedupResult<T extends DedupRequestBody = DedupRequestBody> =
  | HydrateDedupSuccess<T>
  | HydrateDedupMissing;

function stripBlobKey(
  imageUrl: ChatWireImageUrl,
  url: string,
): ChatWireImagePart {
  return {
    type: "image_url",
    image_url: {
      url,
      ...(imageUrl.detail !== undefined ? { detail: imageUrl.detail } : {}),
    },
  };
}

/**
 * Hydrates a deduplicated chat request body for a specific session, verifying
 * content-addressed SHA-256 keys and expanding linger-blob://<sha24> references
 * back to the exact original data:image/... bytes.
 */
export function hydrateDedupRequest<T extends DedupRequestBody>(
  cache: SessionBlobCache,
  sessionId: string,
  body: T,
): HydrateDedupResult<T> {
  let storedCount = 0;

  // Pass 1: store all inline data:image/... payloads under their verified SHA-256 key.
  for (const msg of body.messages) {
    if (typeof msg.content === "string") continue;
    for (const part of msg.content) {
      if (part.type !== "image_url") continue;
      const url = part.image_url.url;
      if (url.startsWith(DATA_IMAGE_PREFIX)) {
        const verifiedKey = computeFrameBlobKey(url);
        cache.put(sessionId, verifiedKey, url);
        storedCount += 1;
      }
    }
  }

  // Pass 2: expand all linger-blob://<sha24> references strictly within sessionId.
  const missingKeys: string[] = [];
  const missingSet = new Set<string>();
  let hydratedCount = 0;

  const hydratedMessages: ChatWireMessage[] = body.messages.map((msg) => {
    if (typeof msg.content === "string") {
      return { role: msg.role, content: msg.content };
    }

    const parts: ChatWireContentPart[] = msg.content.map((part) => {
      if (part.type !== "image_url") {
        return { type: "text", text: part.text };
      }

      const url = part.image_url.url;
      if (url.startsWith(LINGER_BLOB_PREFIX)) {
        const key = url.slice(LINGER_BLOB_PREFIX.length);
        const resolved = isValidFrameBlobKey(key)
          ? cache.get(sessionId, key)
          : undefined;
        if (resolved === undefined) {
          if (!missingSet.has(key)) {
            missingSet.add(key);
            missingKeys.push(key);
          }
          return {
            type: "image_url",
            image_url: { ...part.image_url },
          };
        }
        hydratedCount += 1;
        return stripBlobKey(part.image_url, resolved);
      }

      if (url.startsWith(DATA_IMAGE_PREFIX)) {
        return stripBlobKey(part.image_url, url);
      }

      return {
        type: "image_url",
        image_url: { ...part.image_url },
      };
    });

    return {
      role: msg.role,
      content: parts,
    };
  });

  if (missingKeys.length > 0) {
    return {
      ok: false,
      status: 409,
      missingKeys,
    };
  }

  return {
    ok: true,
    body: {
      ...body,
      messages: hydratedMessages,
    },
    hydratedCount,
    storedCount,
  };
}
