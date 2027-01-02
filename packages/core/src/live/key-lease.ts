/**
 * Non-blocking async key-state lease controller for `set_keys`.
 *
 * Maintains diff-only sustained (`#leasedKeys`) and timed-pulse (`#pulsedKeys`)
 * key holds with:
 * - `#invalidationGeneration` (bumped on every `clear()` / `releaseAll()` /
 *   invalidation) checked inside `stillValid()` and after every IPC await so
 *   concurrent invalidations never leave a key stranded down;
 * - per-key `#pulseEpoch` so a steady sustained-only tick lets an in-flight
 *   pulse finish its full arc while replacing or re-acquiring a key still
 *   fences stale release timers.
 */

import type {
  ComputerCommandItem,
  MediaFrameMetaData,
} from "../protocol/types.js";
import {
  LIVE_SET_KEYS_DEFAULT_PULSE_MS,
  LIVE_SET_KEYS_DEFAULT_TTL_MS,
  LIVE_SET_KEYS_MAX_PULSE_MS,
  LIVE_SET_KEYS_MAX_TTL_MS,
  LIVE_SET_KEYS_MIN_PULSE_MS,
  LIVE_SET_KEYS_MIN_TTL_MS,
  normalizeSafeControlKey,
} from "./grammar.js";
import type { LiveClock, LiveCommand, LiveLogger } from "./types.js";

const SOFT_REASSERT_INTERVAL_MS = 1_600;
const PULSE_REARM_MIN_HOLD_MS = 280;

export interface ParsedSetKeysRequest {
  readonly desiredKeys: readonly string[];
  readonly pulseKey?: string;
  readonly pulseMs: number;
  readonly ttlMs: number;
}

export function parseSetKeysRequest(
  cmd: LiveCommand,
):
  | { readonly ok: true; readonly request: ParsedSetKeysRequest }
  | { readonly ok: false; readonly error: string } {
  const rawKeys = String(cmd.args.keys ?? "").trim();
  const desiredKeys: string[] = [];
  if (rawKeys.length > 0) {
    for (const part of rawKeys.split("+")) {
      const safe = normalizeSafeControlKey(part);
      if (!safe) {
        return { ok: false, error: "unsupported_control_key" };
      }
      if (!desiredKeys.includes(safe)) desiredKeys.push(safe);
    }
    if (desiredKeys.length > 2) {
      return { ok: false, error: "too_many_keys" };
    }
  }

  const rawPulseKey =
    typeof cmd.args.pulseKey === "string" ? cmd.args.pulseKey.trim() : "";
  const pulseKey = rawPulseKey
    ? normalizeSafeControlKey(rawPulseKey)
    : undefined;
  if (rawPulseKey && !pulseKey) {
    return { ok: false, error: "invalid_pulse" };
  }

  const rawPulseMs = Number(cmd.args.pulseMs ?? LIVE_SET_KEYS_DEFAULT_PULSE_MS);
  const pulseMs = Number.isFinite(rawPulseMs)
    ? Math.min(
        LIVE_SET_KEYS_MAX_PULSE_MS,
        Math.max(LIVE_SET_KEYS_MIN_PULSE_MS, Math.round(rawPulseMs)),
      )
    : LIVE_SET_KEYS_DEFAULT_PULSE_MS;

  const rawTtlMs = Number(cmd.args.ttlMs ?? LIVE_SET_KEYS_DEFAULT_TTL_MS);
  const ttlMs = Number.isFinite(rawTtlMs)
    ? Math.min(
        LIVE_SET_KEYS_MAX_TTL_MS,
        Math.max(LIVE_SET_KEYS_MIN_TTL_MS, Math.round(rawTtlMs)),
      )
    : LIVE_SET_KEYS_DEFAULT_TTL_MS;

  return {
    ok: true,
    request: {
      desiredKeys,
      ...(pulseKey !== undefined ? { pulseKey } : {}),
      pulseMs,
      ttlMs,
    },
  };
}

export interface KeyLeaseStepResult {
  readonly ok: boolean;
  readonly error?: string;
}

export interface AsyncKeyLeaseHost {
  readonly clock: LiveClock;
  readonly logger: LiveLogger;
  readonly getSessionId: () => string;
  readonly isClientConnected: () => boolean;
  readonly isDriveLeaseCurrent: (
    sessionId: string,
    leaseEpoch: number,
    target: MediaFrameMetaData | undefined,
  ) => boolean;
  readonly sendStep: (
    item: ComputerCommandItem,
    signal: AbortSignal,
    timeoutMs: number,
    heldKey: string | undefined,
    stillValid: () => boolean,
  ) => Promise<KeyLeaseStepResult>;
  readonly releaseAllDrive: (force?: boolean) => Promise<void>;
  readonly hasOtherHeldInput: () => boolean;
  readonly onHeldKeyAdded: (key: string) => void;
  readonly onHeldKeyRemoved: (key: string) => void;
}

export interface ExecuteSetKeysParams {
  readonly cmd: LiveCommand;
  readonly sessionId: string;
  readonly leaseEpoch: number;
  readonly target: MediaFrameMetaData | undefined;
  readonly signal: AbortSignal;
  readonly holdTimeoutMs: number;
  readonly releaseTimeoutMs: number;
  readonly isTargetCurrent: () => boolean;
  readonly onBeforeIpc?: () => void;
}

interface KeyLeaseContext {
  readonly sessionId: string;
  readonly leaseEpoch: number;
  readonly capturePid?: number;
  readonly frontmostBundleId?: string;
  readonly displayId?: number;
  readonly frameGen?: number;
}

export class AsyncKeyLeaseController {
  readonly #host: AsyncKeyLeaseHost;
  readonly #leasedKeys = new Set<string>();
  readonly #leasedKeyAssertedAtMs = new Map<string, number>();
  readonly #pulsedKeys = new Set<string>();
  readonly #pulsedKeyStartedAtMs = new Map<string, number>();
  readonly #pulsedKeyTimers = new Map<string, ReturnType<typeof setTimeout>>();
  readonly #pulseEpoch = new Map<string, number>();
  readonly #inFlightPulseReleases = new Map<string, Promise<void>>();
  #invalidationGeneration = 0;
  #leaseTimer: ReturnType<typeof setTimeout> | undefined;
  #context: KeyLeaseContext | undefined;

  constructor(host: AsyncKeyLeaseHost) {
    this.#host = host;
  }

  get activeLeasedKeys(): readonly string[] {
    return [...this.#leasedKeys];
  }

  get trackedKeys(): readonly string[] {
    return [...this.#leasedKeys, ...this.#pulsedKeys];
  }

  get hasActiveLease(): boolean {
    return this.#leasedKeys.size > 0 || this.#pulsedKeys.size > 0;
  }

  clear(): void {
    this.#invalidationGeneration += 1;
    if (this.#leaseTimer !== undefined) {
      clearTimeout(this.#leaseTimer);
      this.#leaseTimer = undefined;
    }
    for (const timer of this.#pulsedKeyTimers.values()) {
      clearTimeout(timer);
    }
    this.#pulsedKeyTimers.clear();
    this.#pulsedKeys.clear();
    this.#pulsedKeyStartedAtMs.clear();
    this.#leasedKeys.clear();
    this.#leasedKeyAssertedAtMs.clear();
    this.#context = undefined;
  }

  shouldReleaseForMeta(
    meta: MediaFrameMetaData,
    secureInputActive: boolean,
  ): boolean {
    return (
      this.#context !== undefined &&
      this.hasActiveLease &&
      (this.#context.capturePid !== meta.capture_pid ||
        this.#context.frontmostBundleId !== meta.frontmost_bundle_id ||
        this.#context.displayId !== meta.display_id ||
        this.#context.frameGen !== meta.frame_gen ||
        secureInputActive)
    );
  }

  async execute(params: ExecuteSetKeysParams): Promise<KeyLeaseStepResult> {
    const parsed = parseSetKeysRequest(params.cmd);
    if (!parsed.ok) {
      return { ok: false, error: parsed.error };
    }
    const { desiredKeys, pulseKey, pulseMs, ttlMs } = parsed.request;

    if (desiredKeys.length === 0 && !pulseKey) {
      const released = this.trackedKeys;
      const ipcSent = released.length > 0 ? 1 : 0;
      if (released.length > 0 || this.#host.hasOtherHeldInput()) {
        await this.#host.releaseAllDrive();
      } else {
        this.clear();
      }
      this.#host.logger.info("skydive.live.async_key_lease", {
        phase: "clear",
        released,
        ipcSent,
      });
      return { ok: true };
    }

    if (!params.isTargetCurrent()) {
      await this.#host.releaseAllDrive();
      return { ok: false, error: "stale_context" };
    }

    if (this.#isDifferentContext(params.sessionId, params.target)) {
      await this.#host.releaseAllDrive();
      if (params.signal.aborted || !params.isTargetCurrent()) {
        return {
          ok: false,
          error: params.signal.aborted ? "aborted" : "stale_context",
        };
      }
    }

    const invGen = this.#invalidationGeneration;
    const stillValid = (): boolean =>
      this.#invalidationGeneration === invGen &&
      !params.signal.aborted &&
      params.isTargetCurrent();

    const diff = this.#planDiff(desiredKeys, pulseKey);
    params.onBeforeIpc?.();

    let ipcSent = 0;
    const stalePulseRes = await this.#releaseKeyList(
      diff.stalePulsedToRelease,
      params,
      stillValid,
      "pulse_release_failed",
      (k) => {
        this.#pulsedKeys.delete(k);
        this.#pulsedKeyStartedAtMs.delete(k);
      },
    );
    ipcSent += stalePulseRes.ipcSent;
    if (!stalePulseRes.ok) return stalePulseRes;

    const releaseRes = await this.#releaseKeyList(
      diff.toRelease,
      params,
      stillValid,
      "release_failed",
      (k) => {
        this.#leasedKeys.delete(k);
        this.#leasedKeyAssertedAtMs.delete(k);
      },
    );
    ipcSent += releaseRes.ipcSent;
    if (!releaseRes.ok) return releaseRes;

    const reassertRes = await this.#reassertKeyList(
      diff.toReassert,
      params,
      stillValid,
    );
    ipcSent += reassertRes.ipcSent;
    if (!reassertRes.ok) return reassertRes;

    const holdRes = await this.#holdKeyList(diff.toHold, params, stillValid);
    ipcSent += holdRes.ipcSent;
    if (!holdRes.ok) return holdRes;

    let firedPulseKey: string | undefined;
    if (pulseKey && !diff.desiredSet.has(pulseKey)) {
      const pulseRes = await this.#applyPulse(
        pulseKey,
        pulseMs,
        invGen,
        params,
        stillValid,
      );
      ipcSent += pulseRes.ipcSent;
      if (!pulseRes.ok) return pulseRes;
      firedPulseKey = pulseKey;
    }

    if (!stillValid()) {
      await this.#host.releaseAllDrive();
      return {
        ok: false,
        error: params.signal.aborted ? "aborted" : "stale_context",
      };
    }

    this.#armWatchdog(
      ttlMs,
      params.sessionId,
      params.leaseEpoch,
      invGen,
      params.target,
    );
    this.#host.logger.info("skydive.live.async_key_lease", {
      phase: "update",
      desired: desiredKeys,
      held: [...this.#leasedKeys],
      added: diff.toHold,
      released: diff.toRelease,
      ...(diff.toReassert.length > 0 ? { reasserted: diff.toReassert } : {}),
      ...(firedPulseKey ? { pulseKey: firedPulseKey, pulseMs } : {}),
      ttlMs,
      ipcSent,
    });
    return { ok: true };
  }

  #bumpPulseEpoch(key: string): number {
    const next = (this.#pulseEpoch.get(key) ?? 0) + 1;
    this.#pulseEpoch.set(key, next);
    return next;
  }

  #isDifferentContext(
    sessionId: string,
    target: MediaFrameMetaData | undefined,
  ): boolean {
    return (
      this.#context !== undefined &&
      (this.#context.sessionId !== sessionId ||
        this.#context.capturePid !== target?.capture_pid ||
        this.#context.frontmostBundleId !== target?.frontmost_bundle_id ||
        this.#context.displayId !== target?.display_id ||
        this.#context.frameGen !== target?.frame_gen)
    );
  }

  #planDiff(
    desiredKeys: readonly string[],
    pulseKey: string | undefined,
  ): {
    readonly desiredSet: Set<string>;
    readonly toRelease: string[];
    readonly stalePulsedToRelease: string[];
    readonly toHold: string[];
    readonly toReassert: string[];
  } {
    const desiredSet = new Set(desiredKeys);
    const nowMs = this.#host.clock();
    const toRelease = [...this.#leasedKeys].filter(
      (k) => !desiredSet.has(k) && !this.#pulsedKeys.has(k),
    );
    // Only replace an existing distinct pulse when a *new* pulseKey is requested.
    // A steady sustained-only tick (`pulseKey === undefined`) must let an
    // in-flight timed pulse (e.g. a 220 ms jump) finish its natural arc.
    const stalePulsedToRelease =
      pulseKey !== undefined
        ? [...this.#pulsedKeys].filter(
            (k) => !desiredSet.has(k) && k !== pulseKey,
          )
        : [];
    for (const k of stalePulsedToRelease) {
      this.#bumpPulseEpoch(k);
      this.#clearPulseTimer(k);
    }

    const toHold: string[] = [];
    const toReassert: string[] = [];
    for (const k of desiredKeys) {
      if (this.#pulsedKeys.has(k)) {
        // Promote an already-down pulsed key into sustained lease without redundant IPC.
        this.#bumpPulseEpoch(k);
        this.#clearPulseTimer(k);
        this.#pulsedKeys.delete(k);
        this.#pulsedKeyStartedAtMs.delete(k);
        this.#leasedKeys.add(k);
        this.#leasedKeyAssertedAtMs.set(k, nowMs);
      } else if (!this.#leasedKeys.has(k)) {
        toHold.push(k);
      } else {
        const lastAssert = this.#leasedKeyAssertedAtMs.get(k) ?? 0;
        if (nowMs - lastAssert >= SOFT_REASSERT_INTERVAL_MS) {
          toReassert.push(k);
        }
      }
    }
    return {
      desiredSet,
      toRelease,
      stalePulsedToRelease,
      toHold,
      toReassert,
    };
  }

  async #releaseKeyList(
    keys: readonly string[],
    params: ExecuteSetKeysParams,
    stillValid: () => boolean,
    fallbackError: string,
    onReleased: (key: string) => void,
  ): Promise<KeyLeaseStepResult & { readonly ipcSent: number }> {
    let ipcSent = 0;
    for (const key of keys) {
      ipcSent += 1;
      const up = await this.#host.sendStep(
        { line: `release ${key}`, verb: "release", args: [key] },
        params.signal,
        params.releaseTimeoutMs,
        undefined,
        stillValid,
      );
      if (!up.ok || !stillValid()) {
        await this.#host.releaseAllDrive();
        return {
          ok: false,
          error: !up.ok
            ? (up.error ?? fallbackError)
            : params.signal.aborted
              ? "aborted"
              : "stale_context",
          ipcSent,
        };
      }
      onReleased(key);
      this.#host.onHeldKeyRemoved(key);
    }
    return { ok: true, ipcSent };
  }

  async #reassertKeyList(
    keys: readonly string[],
    params: ExecuteSetKeysParams,
    stillValid: () => boolean,
  ): Promise<KeyLeaseStepResult & { readonly ipcSent: number }> {
    let ipcSent = 0;
    for (const key of keys) {
      ipcSent += 2;
      const up = await this.#host.sendStep(
        { line: `release ${key}`, verb: "release", args: [key] },
        params.signal,
        params.releaseTimeoutMs,
        undefined,
        stillValid,
      );
      if (!up.ok || !stillValid()) {
        await this.#host.releaseAllDrive();
        return {
          ok: false,
          error: !up.ok
            ? (up.error ?? "reassert_release_failed")
            : params.signal.aborted
              ? "aborted"
              : "stale_context",
          ipcSent,
        };
      }
      this.#leasedKeys.delete(key);
      this.#host.onHeldKeyRemoved(key);

      const down = await this.#host.sendStep(
        { line: `hold ${key}`, verb: "hold", args: [key] },
        params.signal,
        params.holdTimeoutMs,
        key,
        stillValid,
      );
      if (!down.ok || !stillValid()) {
        await this.#host.releaseAllDrive(down.ok);
        return {
          ok: false,
          error: !down.ok
            ? (down.error ?? "reassert_hold_failed")
            : params.signal.aborted
              ? "aborted"
              : "stale_context",
          ipcSent,
        };
      }
      this.#leasedKeys.add(key);
      this.#leasedKeyAssertedAtMs.set(key, this.#host.clock());
      this.#host.onHeldKeyAdded(key);
    }
    return { ok: true, ipcSent };
  }

  async #holdKeyList(
    keys: readonly string[],
    params: ExecuteSetKeysParams,
    stillValid: () => boolean,
  ): Promise<KeyLeaseStepResult & { readonly ipcSent: number }> {
    let ipcSent = 0;
    for (const key of keys) {
      const pendingRelease = this.#inFlightPulseReleases.get(key);
      if (pendingRelease) {
        await pendingRelease;
        if (!stillValid()) {
          await this.#host.releaseAllDrive();
          return {
            ok: false,
            error: params.signal.aborted ? "aborted" : "stale_context",
            ipcSent,
          };
        }
      }
      ipcSent += 1;
      const down = await this.#host.sendStep(
        { line: `hold ${key}`, verb: "hold", args: [key] },
        params.signal,
        params.holdTimeoutMs,
        key,
        stillValid,
      );
      if (!down.ok || !stillValid()) {
        await this.#host.releaseAllDrive(down.ok);
        return {
          ok: false,
          error: !down.ok
            ? (down.error ?? "hold_failed")
            : params.signal.aborted
              ? "aborted"
              : "stale_context",
          ipcSent,
        };
      }
      this.#leasedKeys.add(key);
      this.#leasedKeyAssertedAtMs.set(key, this.#host.clock());
      this.#host.onHeldKeyAdded(key);
    }
    return { ok: true, ipcSent };
  }

  async #applyPulse(
    pulseKey: string,
    pulseMs: number,
    invGen: number,
    params: ExecuteSetKeysParams,
    stillValid: () => boolean,
  ): Promise<KeyLeaseStepResult & { readonly ipcSent: number }> {
    let ipcSent = 0;
    const pendingRelease = this.#inFlightPulseReleases.get(pulseKey);
    if (pendingRelease) {
      await pendingRelease;
      if (!stillValid()) {
        await this.#host.releaseAllDrive();
        return {
          ok: false,
          error: params.signal.aborted ? "aborted" : "stale_context",
          ipcSent,
        };
      }
    }

    const pulseStartedAt = this.#pulsedKeyStartedAtMs.get(pulseKey);
    // Edge-triggered actions (e.g. jump/fire) cannot re-trigger while held
    // across landings. Once held >= 280 ms, release and re-press for a fresh edge.
    if (
      this.#pulsedKeys.has(pulseKey) &&
      pulseStartedAt !== undefined &&
      this.#host.clock() - pulseStartedAt >= PULSE_REARM_MIN_HOLD_MS
    ) {
      this.#clearPulseTimer(pulseKey);
      ipcSent += 1;
      const up = await this.#host.sendStep(
        { line: `release ${pulseKey}`, verb: "release", args: [pulseKey] },
        params.signal,
        params.releaseTimeoutMs,
        undefined,
        stillValid,
      );
      if (!up.ok || !stillValid()) {
        await this.#host.releaseAllDrive();
        return {
          ok: false,
          error: !up.ok
            ? (up.error ?? "pulse_rearm_release_failed")
            : params.signal.aborted
              ? "aborted"
              : "stale_context",
          ipcSent,
        };
      }
      this.#pulsedKeys.delete(pulseKey);
      this.#pulsedKeyStartedAtMs.delete(pulseKey);
      this.#host.onHeldKeyRemoved(pulseKey);
    }

    if (!this.#pulsedKeys.has(pulseKey)) {
      ipcSent += 1;
      const down = await this.#host.sendStep(
        { line: `hold ${pulseKey}`, verb: "hold", args: [pulseKey] },
        params.signal,
        params.holdTimeoutMs,
        pulseKey,
        stillValid,
      );
      if (!down.ok || !stillValid()) {
        await this.#host.releaseAllDrive(down.ok);
        return {
          ok: false,
          error: !down.ok
            ? (down.error ?? "pulse_hold_failed")
            : params.signal.aborted
              ? "aborted"
              : "stale_context",
          ipcSent,
        };
      }
      this.#pulsedKeys.add(pulseKey);
      this.#pulsedKeyStartedAtMs.set(pulseKey, this.#host.clock());
      this.#host.onHeldKeyAdded(pulseKey);
    }

    const pulseEpoch = this.#bumpPulseEpoch(pulseKey);
    this.#clearPulseTimer(pulseKey);
    const pulseTimer = setTimeout(() => {
      if (this.#pulsedKeyTimers.get(pulseKey) === pulseTimer) {
        this.#pulsedKeyTimers.delete(pulseKey);
      }
      void this.#releasePulsedKey(
        pulseKey,
        params.sessionId,
        params.leaseEpoch,
        invGen,
        pulseEpoch,
        params.target,
        params.releaseTimeoutMs,
      );
    }, pulseMs);
    pulseTimer.unref?.();
    this.#pulsedKeyTimers.set(pulseKey, pulseTimer);
    return { ok: true, ipcSent };
  }

  #clearPulseTimer(key: string): void {
    const existing = this.#pulsedKeyTimers.get(key);
    if (existing !== undefined) {
      clearTimeout(existing);
      this.#pulsedKeyTimers.delete(key);
    }
  }

  async #releasePulsedKey(
    pulseKey: string,
    sessionId: string,
    leaseEpoch: number,
    invGen: number,
    expectedPulseEpoch: number,
    target: MediaFrameMetaData | undefined,
    releaseTimeoutMs: number,
  ): Promise<void> {
    if (
      this.#invalidationGeneration !== invGen ||
      this.#pulseEpoch.get(pulseKey) !== expectedPulseEpoch ||
      !this.#pulsedKeys.has(pulseKey) ||
      this.#leasedKeys.has(pulseKey)
    ) {
      return;
    }
    this.#pulsedKeys.delete(pulseKey);
    this.#pulsedKeyStartedAtMs.delete(pulseKey);
    if (
      this.#host.getSessionId() !== sessionId ||
      !this.#host.isClientConnected()
    ) {
      return;
    }
    const stillSameContext = (): boolean =>
      this.#invalidationGeneration === invGen &&
      this.#pulseEpoch.get(pulseKey) === expectedPulseEpoch &&
      this.#host.isDriveLeaseCurrent(sessionId, leaseEpoch, target);
    if (!stillSameContext()) {
      if (
        this.#invalidationGeneration === invGen &&
        this.#pulseEpoch.get(pulseKey) === expectedPulseEpoch
      ) {
        await this.#host.releaseAllDrive();
      }
      return;
    }
    const sendPromise = (async () => {
      const res = await this.#host.sendStep(
        { line: `release ${pulseKey}`, verb: "release", args: [pulseKey] },
        new AbortController().signal,
        releaseTimeoutMs,
        undefined,
        stillSameContext,
      );
      if (
        this.#invalidationGeneration !== invGen ||
        this.#pulseEpoch.get(pulseKey) !== expectedPulseEpoch
      ) {
        return;
      }
      if (res.ok) {
        this.#host.onHeldKeyRemoved(pulseKey);
        if (!this.hasActiveLease) {
          this.#context = undefined;
        }
      } else {
        await this.#host.releaseAllDrive();
      }
    })();
    this.#inFlightPulseReleases.set(pulseKey, sendPromise);
    try {
      await sendPromise;
    } finally {
      if (this.#inFlightPulseReleases.get(pulseKey) === sendPromise) {
        this.#inFlightPulseReleases.delete(pulseKey);
      }
    }
  }

  #armWatchdog(
    ttlMs: number,
    sessionId: string,
    leaseEpoch: number,
    invGen: number,
    target: MediaFrameMetaData | undefined,
  ): void {
    if (this.#leaseTimer !== undefined) {
      clearTimeout(this.#leaseTimer);
      this.#leaseTimer = undefined;
    }
    if (!this.hasActiveLease) {
      this.#context = undefined;
      return;
    }
    this.#context = {
      sessionId,
      leaseEpoch,
      ...(target?.capture_pid !== undefined
        ? { capturePid: target.capture_pid }
        : {}),
      ...(target?.frontmost_bundle_id !== undefined
        ? { frontmostBundleId: target.frontmost_bundle_id }
        : {}),
      ...(target?.display_id !== undefined
        ? { displayId: target.display_id }
        : {}),
      ...(target?.frame_gen !== undefined
        ? { frameGen: target.frame_gen }
        : {}),
    };
    if (this.#leasedKeys.size === 0) {
      return;
    }
    const timer = setTimeout(() => {
      if (
        this.#leaseTimer !== timer ||
        this.#invalidationGeneration !== invGen
      ) {
        return;
      }
      this.#leaseTimer = undefined;
      if (this.#leasedKeys.size === 0) return;
      const released = [...this.#leasedKeys];
      this.#host.logger.info("skydive.live.async_key_lease", {
        phase: "ttl_expired",
        released,
        ttlMs,
      });
      void this.#host.releaseAllDrive();
    }, ttlMs);
    timer.unref?.();
    this.#leaseTimer = timer;
  }
}
