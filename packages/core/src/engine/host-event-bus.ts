import { randomBytes } from "node:crypto";

export const SKYDIVE_HOST_EVENT_SCHEMA_VERSION = 1 as const;
export const DEFAULT_HOST_EVENT_RETENTION_TTL_MS = 300_000;
export const MAX_HOST_EVENT_RETENTION_TTL_MS = 3_600_000;
export const DEFAULT_MAX_RETAINED_HOST_EVENTS = 50;
export const DEFAULT_SNAPSHOT_MAX_BYTES = 64 * 1024;
export const HARD_MAX_SNAPSHOT_BYTES = 256 * 1024;
export const DEFAULT_SNAPSHOT_TTL_MS = 60_000;
const MAX_SUMMARY_CHARS = 500;
const MAX_METADATA_STRING_CHARS = 300;

export type SkydiveHostEventKind =
  | "status.changed"
  | "turn.started"
  | "turn.progress"
  | "turn.completed"
  | "turn.failed"
  | "safety.blocked"
  | "safety.confirm_requested"
  | "safety.confirm_resolved"
  | "delegation.completed"
  | "delegation.rejected";

export type SkydiveSnapshotDropReason =
  | "consent_not_granted"
  | "consent_expired"
  | "room_mismatch"
  | "sensitive_screen"
  | "exceeds_max_bytes";

/**
 * Trusted screen sensitivity classification [Round-1 P1-6]:
 * Missing / `"unknown"` fails CLOSED (`"sensitive_screen"` drop) so unverified
 * frames are never stored as snapshots.
 */
export type SkydiveScreenSensitivity =
  | "verified_non_sensitive"
  | "sensitive"
  | "unknown";

export interface SkydiveSnapshotConsentState {
  readonly granted: boolean;
  readonly consentedAtMs?: number;
  readonly expiresAtMs?: number;
  readonly allowedRoomId?: string;
}

export type SkydiveHostEventMetadataValue = string | number | boolean | null;

/**
 * Sanitized metadata-only event envelope [D3-07, Round-1 P1-7]:
 * Raw JPEG bytes are NEVER embedded on `SkydiveHostEvent` objects returned by
 * `publish()` or `subscribe()`, preventing retained caller references from
 * surviving TTL expiry or consent revocation. Authorized snapshots must be read
 * via `readAuthorizedSnapshotBase64(eventId, { roomId })` from the actively
 * timer-zeroed buffer vault.
 */
export interface SkydiveHostEvent {
  readonly schemaVersion: typeof SKYDIVE_HOST_EVENT_SCHEMA_VERSION;
  readonly eventId: string;
  readonly seq: number;
  readonly kind: SkydiveHostEventKind;
  readonly timestampMs: number;
  readonly retentionTtlMs: number;
  readonly expiresAtMs: number;
  readonly targetRoomId?: string;
  readonly redactionApplied: true;
  readonly snapshotConsent: SkydiveSnapshotConsentState;
  readonly summary: string;
  readonly metadata: Readonly<Record<string, SkydiveHostEventMetadataValue>>;
  readonly hasSnapshot: boolean;
  readonly jpegByteLength?: number;
  readonly snapshotExpiresAtMs?: number;
}

export interface PublishSkydiveHostEventInput {
  readonly kind: SkydiveHostEventKind;
  readonly summary: string;
  readonly metadata?: Readonly<
    Record<string, SkydiveHostEventMetadataValue | undefined>
  >;
  readonly targetRoomId?: string;
  readonly retentionTtlMs?: number;
  readonly rawJpegBytes?: Uint8Array;
  readonly screenSensitivity?: SkydiveScreenSensitivity;
}

export interface SkydiveHostEventBusOptions {
  readonly maxRetainedEvents?: number;
  readonly defaultRetentionTtlMs?: number;
  readonly maxSnapshotBytes?: number;
  readonly snapshotTtlMs?: number;
  readonly now?: () => number;
  readonly extraSecrets?: () => readonly string[];
}

interface StoredSnapshotVaultEntry {
  readonly buffer: Buffer;
  readonly allowedRoomId: string;
  readonly expiresAtMs: number;
  readonly timer: ReturnType<typeof setTimeout>;
}

const SECRET_PATTERNS: readonly RegExp[] = [
  /\bBearer\s+[A-Za-z0-9._~+/=-]{8,}\b/gi,
  /\bsk-ant-[A-Za-z0-9_-]{12,}\b/g,
  /\b(?:sk|rk)_(?:live|test)_[0-9A-Za-z]{16,}\b/g,
  /\b(?:sk|rk|pk|xai)-[A-Za-z0-9_-]{12,}\b/g,
  /\bxox[baprs]-[0-9A-Za-z-]{10,}\b/g,
  /\b(?:ghp|gho|ghu|ghs|ghr)_[A-Za-z0-9]{16,}\b/g,
  /\bgithub_pat_[A-Za-z0-9_]{20,}\b/g,
  /\bglpat-[A-Za-z0-9_-]{16,}\b/g,
  /\bhf_[A-Za-z0-9]{20,}\b/g,
  /\blin_api_[A-Za-z0-9]{20,}\b/g,
  /\b(?:ntn|secret)_[A-Za-z0-9]{20,}\b/g,
  /\b(?:AKIA|ASIA)[0-9A-Z]{16}\b/g,
  /\bAIza[0-9A-Za-z_-]{20,}\b/g,
  /\beyJ[A-Za-z0-9_-]{10,}\.[A-Za-z0-9_-]{10,}\.[A-Za-z0-9_-]{10,}\b/g,
  /([a-zA-Z][a-zA-Z0-9+.-]*:\/\/)([^/\s:@]+):([^/\s@]+)@/g,
];

export function redactSkydiveEventText(
  raw: string,
  extraSecrets: readonly string[] = [],
  maxChars = MAX_SUMMARY_CHARS,
): string {
  let out = "";
  for (let i = 0; i < raw.length; i += 1) {
    const code = raw.charCodeAt(i);
    if (code === 9 || code === 10 || code === 13) {
      out += " ";
    } else if (code >= 32 && code !== 127) {
      out += raw[i];
    }
  }
  out = out.replace(/\s+/g, " ").trim();

  for (let i = 0; i < SECRET_PATTERNS.length; i += 1) {
    const re = SECRET_PATTERNS[i]!;
    if (i === SECRET_PATTERNS.length - 1) {
      out = out.replace(re, "$1[REDACTED]:[REDACTED]@");
    } else {
      out = out.replace(re, "[REDACTED]");
    }
  }

  for (const secret of extraSecrets) {
    const trimmed = secret.trim();
    if (trimmed.length >= 4 && out.includes(trimmed)) {
      out = out.split(trimmed).join("[REDACTED]");
    }
  }

  if (out.length > maxChars) {
    return `${out.slice(0, Math.max(0, maxChars - 1))}…`;
  }
  return out;
}

export class SkydiveHostEventBus {
  readonly #maxRetainedEvents: number;
  readonly #defaultRetentionTtlMs: number;
  readonly #maxSnapshotBytes: number;
  readonly #snapshotTtlMs: number;
  readonly #now: () => number;
  readonly #extraSecrets: (() => readonly string[]) | undefined;
  readonly #listeners = new Set<(event: SkydiveHostEvent) => void>();
  readonly #retained: SkydiveHostEvent[] = [];
  readonly #snapshotVault = new Map<string, StoredSnapshotVaultEntry>();
  #consentExpiryTimer: ReturnType<typeof setTimeout> | undefined;

  #seq = 0;
  #consent: SkydiveSnapshotConsentState = Object.freeze({ granted: false });

  constructor(options: SkydiveHostEventBusOptions = {}) {
    this.#maxRetainedEvents = Math.max(
      1,
      Math.min(
        500,
        Math.trunc(
          options.maxRetainedEvents ?? DEFAULT_MAX_RETAINED_HOST_EVENTS,
        ),
      ),
    );
    this.#defaultRetentionTtlMs = Math.max(
      1_000,
      Math.min(
        MAX_HOST_EVENT_RETENTION_TTL_MS,
        Math.trunc(
          options.defaultRetentionTtlMs ?? DEFAULT_HOST_EVENT_RETENTION_TTL_MS,
        ),
      ),
    );
    this.#maxSnapshotBytes = Math.max(
      1_024,
      Math.min(
        HARD_MAX_SNAPSHOT_BYTES,
        Math.trunc(options.maxSnapshotBytes ?? DEFAULT_SNAPSHOT_MAX_BYTES),
      ),
    );
    this.#snapshotTtlMs = Math.max(
      1_000,
      Math.min(
        MAX_HOST_EVENT_RETENTION_TTL_MS,
        Math.trunc(options.snapshotTtlMs ?? DEFAULT_SNAPSHOT_TTL_MS),
      ),
    );
    this.#now = options.now ?? (() => Date.now());
    this.#extraSecrets = options.extraSecrets;
  }

  dispose(): void {
    this.#clearConsentTimer();
    this.#wipeAllVaultSnapshots("revoked");
    this.#retained.length = 0;
    this.#listeners.clear();
  }

  getSnapshotConsent(nowMs = this.#now()): SkydiveSnapshotConsentState {
    this.#refreshConsentExpiry(nowMs);
    return this.#consent;
  }

  /**
   * Grants or revokes explicit user snapshot consent [D3-07, Round-1 P1-6/7]:
   * - Requires a non-empty `allowedRoomId` when `granted === true` (room-less
   *   global consent is rejected fail-closed!).
   * - Schedules an active timer that zeroes all JPEG buffers in memory upon
   *   consent expiry even if no further bus methods are called.
   */
  setSnapshotConsent(
    options: {
      readonly granted: boolean;
      readonly ttlMs?: number;
      readonly allowedRoomId?: string;
    },
    nowMs = this.#now(),
  ): SkydiveSnapshotConsentState {
    if (!options.granted) {
      this.#clearConsentTimer();
      this.#consent = Object.freeze({ granted: false });
      this.#wipeAllVaultSnapshots("revoked");
      return this.#consent;
    }
    const trimmedRoom = options.allowedRoomId?.trim();
    if (!trimmedRoom) {
      throw new Error(
        "Snapshot consent requires a non-empty allowedRoomId [D3-07]",
      );
    }
    this.#clearConsentTimer();
    const ttlMs = Math.max(
      1_000,
      Math.min(
        MAX_HOST_EVENT_RETENTION_TTL_MS,
        Math.trunc(options.ttlMs ?? this.#defaultRetentionTtlMs),
      ),
    );
    const expiresAtMs = nowMs + ttlMs;
    this.#consent = Object.freeze({
      granted: true,
      consentedAtMs: nowMs,
      expiresAtMs,
      allowedRoomId: trimmedRoom,
    });
    this.#consentExpiryTimer = setTimeout(() => {
      this.#consentExpiryTimer = undefined;
      this.#consent = Object.freeze({ granted: false });
      this.#wipeAllVaultSnapshots("ttl");
    }, ttlMs);
    this.#consentExpiryTimer.unref?.();
    return this.#consent;
  }

  subscribe(listener: (event: SkydiveHostEvent) => void): () => void {
    this.#listeners.add(listener);
    return () => {
      this.#listeners.delete(listener);
    };
  }

  clear(): void {
    this.#wipeAllVaultSnapshots("revoked");
    this.#retained.length = 0;
  }

  purgeExpired(nowMs = this.#now()): void {
    this.#refreshConsentExpiry(nowMs);
    for (const [eventId, entry] of this.#snapshotVault) {
      if (nowMs >= entry.expiresAtMs) {
        this.#evictVaultSnapshot(eventId, "ttl");
      }
    }
    for (let i = this.#retained.length - 1; i >= 0; i -= 1) {
      const ev = this.#retained[i]!;
      if (nowMs >= ev.expiresAtMs) {
        this.#evictVaultSnapshot(ev.eventId, "ttl");
        this.#retained.splice(i, 1);
      }
    }
  }

  getRetainedEvents(
    options: {
      readonly nowMs?: number;
      readonly targetRoomId?: string;
    } = {},
  ): readonly SkydiveHostEvent[] {
    const nowMs = options.nowMs ?? this.#now();
    this.purgeExpired(nowMs);
    if (options.targetRoomId !== undefined) {
      return this.#retained.filter(
        (ev) => ev.targetRoomId === options.targetRoomId,
      );
    }
    return [...this.#retained];
  }

  /**
   * Reads a base64 JPEG snapshot from the actively zeroed buffer vault ONLY if
   * consent is still active, `roomId` matches `allowedRoomId`, and the snapshot
   * TTL has not elapsed [Round-1 P1-7].
   */
  readAuthorizedSnapshotBase64(
    eventId: string,
    options: {
      readonly roomId: string;
      readonly nowMs?: number;
    },
  ): string | undefined {
    const nowMs = options.nowMs ?? this.#now();
    this.purgeExpired(nowMs);
    if (
      !this.#consent.granted ||
      !this.#consent.allowedRoomId ||
      this.#consent.allowedRoomId !== options.roomId
    ) {
      return undefined;
    }
    const entry = this.#snapshotVault.get(eventId);
    if (
      !entry ||
      entry.allowedRoomId !== options.roomId ||
      nowMs >= entry.expiresAtMs
    ) {
      return undefined;
    }
    return entry.buffer.toString("base64");
  }

  publish(
    input: PublishSkydiveHostEventInput,
    nowMs = this.#now(),
  ): SkydiveHostEvent {
    this.purgeExpired(nowMs);
    const extraSecrets = this.#extraSecrets?.() ?? [];
    const retentionTtlMs = Math.max(
      1_000,
      Math.min(
        MAX_HOST_EVENT_RETENTION_TTL_MS,
        Math.trunc(input.retentionTtlMs ?? this.#defaultRetentionTtlMs),
      ),
    );
    const sanitizedMeta: Record<string, SkydiveHostEventMetadataValue> = {};
    if (input.metadata) {
      for (const [key, val] of Object.entries(input.metadata)) {
        if (val === undefined) continue;
        const safeKey = key.slice(0, 64);
        if (typeof val === "string") {
          sanitizedMeta[safeKey] = redactSkydiveEventText(
            val,
            extraSecrets,
            MAX_METADATA_STRING_CHARS,
          );
        } else if (typeof val === "number") {
          sanitizedMeta[safeKey] = Number.isFinite(val) ? val : null;
        } else {
          sanitizedMeta[safeKey] = val;
        }
      }
    }

    const trimmedRoom = input.targetRoomId?.trim() || undefined;
    const eventId = `shev_${randomBytes(12).toString("hex")}`;
    let hasSnapshot = false;
    let jpegByteLength: number | undefined;
    let snapshotExpiresAtMs: number | undefined;

    if (input.rawJpegBytes && input.rawJpegBytes.byteLength > 0) {
      let dropReason: SkydiveSnapshotDropReason | undefined;
      if (!this.#consent.granted) {
        dropReason = "consent_not_granted";
      } else if (
        this.#consent.expiresAtMs !== undefined &&
        nowMs >= this.#consent.expiresAtMs
      ) {
        dropReason = "consent_expired";
      } else if (
        !trimmedRoom ||
        this.#consent.allowedRoomId === undefined ||
        this.#consent.allowedRoomId !== trimmedRoom
      ) {
        dropReason = "room_mismatch";
      } else if (input.screenSensitivity !== "verified_non_sensitive") {
        dropReason = "sensitive_screen";
      } else if (input.rawJpegBytes.byteLength > this.#maxSnapshotBytes) {
        dropReason = "exceeds_max_bytes";
      }

      if (dropReason) {
        sanitizedMeta.snapshotDroppedReason = dropReason;
      } else if (trimmedRoom) {
        const effectiveSnapTtl = Math.min(retentionTtlMs, this.#snapshotTtlMs);
        const copiedBuffer = Buffer.from(input.rawJpegBytes);
        hasSnapshot = true;
        jpegByteLength = copiedBuffer.byteLength;
        snapshotExpiresAtMs = nowMs + effectiveSnapTtl;
        const timer = setTimeout(() => {
          this.#evictVaultSnapshot(eventId, "ttl");
        }, effectiveSnapTtl);
        timer.unref?.();
        this.#snapshotVault.set(eventId, {
          buffer: copiedBuffer,
          allowedRoomId: trimmedRoom,
          expiresAtMs: snapshotExpiresAtMs,
          timer,
        });
      }
    }

    this.#seq += 1;
    const event: SkydiveHostEvent = Object.freeze({
      schemaVersion: SKYDIVE_HOST_EVENT_SCHEMA_VERSION,
      eventId,
      seq: this.#seq,
      kind: input.kind,
      timestampMs: nowMs,
      retentionTtlMs,
      expiresAtMs: nowMs + retentionTtlMs,
      ...(trimmedRoom ? { targetRoomId: trimmedRoom } : {}),
      redactionApplied: true,
      snapshotConsent: this.#consent,
      summary: redactSkydiveEventText(
        input.summary,
        extraSecrets,
        MAX_SUMMARY_CHARS,
      ),
      metadata: Object.freeze(sanitizedMeta),
      hasSnapshot,
      ...(jpegByteLength !== undefined
        ? {
            jpegByteLength,
            snapshotExpiresAtMs,
          }
        : {}),
    });

    this.#retained.push(event);
    while (this.#retained.length > this.#maxRetainedEvents) {
      const evicted = this.#retained.shift();
      if (evicted) {
        this.#evictVaultSnapshot(evicted.eventId, "ttl");
      }
    }

    for (const listener of [...this.#listeners]) {
      try {
        listener(event);
      } catch {
        // Isolate subscriber errors.
      }
    }
    return event;
  }

  #clearConsentTimer(): void {
    if (this.#consentExpiryTimer !== undefined) {
      clearTimeout(this.#consentExpiryTimer);
      this.#consentExpiryTimer = undefined;
    }
  }

  #refreshConsentExpiry(nowMs: number): void {
    if (
      this.#consent.granted &&
      this.#consent.expiresAtMs !== undefined &&
      nowMs >= this.#consent.expiresAtMs
    ) {
      this.#clearConsentTimer();
      this.#consent = Object.freeze({ granted: false });
      this.#wipeAllVaultSnapshots("ttl");
    }
  }

  #evictVaultSnapshot(eventId: string, reason: "ttl" | "revoked"): void {
    const entry = this.#snapshotVault.get(eventId);
    if (entry) {
      clearTimeout(entry.timer);
      entry.buffer.fill(0);
      this.#snapshotVault.delete(eventId);
    }
    const idx = this.#retained.findIndex((ev) => ev.eventId === eventId);
    if (idx >= 0) {
      const ev = this.#retained[idx]!;
      if (ev.hasSnapshot) {
        this.#retained[idx] = Object.freeze({
          schemaVersion: ev.schemaVersion,
          eventId: ev.eventId,
          seq: ev.seq,
          kind: ev.kind,
          timestampMs: ev.timestampMs,
          retentionTtlMs: ev.retentionTtlMs,
          expiresAtMs: ev.expiresAtMs,
          ...(ev.targetRoomId !== undefined
            ? { targetRoomId: ev.targetRoomId }
            : {}),
          redactionApplied: true,
          snapshotConsent: this.#consent,
          summary: ev.summary,
          hasSnapshot: false,
          metadata: Object.freeze({
            ...ev.metadata,
            ...(reason === "ttl"
              ? { snapshotPurgedByTtl: true }
              : { snapshotPurgedByConsentRevoke: true }),
          }),
        });
      }
    }
  }

  #wipeAllVaultSnapshots(reason: "ttl" | "revoked"): void {
    for (const eventId of [...this.#snapshotVault.keys()]) {
      this.#evictVaultSnapshot(eventId, reason);
    }
  }
}
