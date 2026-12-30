import { createHash, randomBytes, timingSafeEqual } from "node:crypto";
import path from "node:path";
import { isDeepStrictEqual } from "node:util";

export const DELEGATION_SCHEMA_VERSION = 1 as const;
export const DEFAULT_DELEGATION_TTL_MS = 30_000;
export const MIN_DELEGATION_TTL_MS = 1_000;
export const MAX_DELEGATION_TTL_MS = 120_000;
export const MAX_DELEGATION_CLOCK_SKEW_MS = 5_000;
export const MAX_DELEGATIONS_PER_TURN = 64;
export const MAX_ACTIVE_UNEXPIRED_NONCES = 65_536;

export type ConnectorActionAccess = "read" | "write";
/** Keyed by lowercase `"${connectorId}::${action}"`. */
export type ConnectorActionCatalog = Readonly<
  Record<string, ConnectorActionAccess>
>;

export type DelegationTier = "pi" | "playwright-cdp" | "cli" | "connected-app";

export type DelegationToolScope =
  | "fs.read"
  | "fs.write"
  | "shell.readonly"
  | "shell.exec"
  | "browser.readonly"
  | "browser.interact"
  | "app.read"
  | "app.write";

export type DelegationIntentSource = "verified_user_turn";

export type UntrustedDelegationSource =
  | "planner_output"
  | "screen_ocr"
  | "ax_tree"
  | "session_history"
  | "web_content";

export type DelegationConfirmState =
  | {
      readonly status: "not_required";
    }
  | {
      readonly status: "user_confirmed";
      readonly confirmedAtMs: number;
      readonly confirmationNonce: string;
      readonly sessionId: string;
      readonly turnId: string;
    };

export type DelegationTargetResource =
  | {
      readonly kind: "workspace_path";
      readonly path: string;
    }
  | {
      readonly kind: "https_origin";
      readonly origin: string;
    }
  | {
      readonly kind: "connector_id";
      readonly connectorId: string;
    };

export type DelegationOperation =
  | {
      readonly kind: "pi_rpc_task";
      readonly prompt: string;
      readonly cwd: string;
      readonly mutatesState: boolean;
      readonly allowedConnectorActions?: readonly {
        readonly connectorId: string;
        readonly action: string;
      }[];
    }
  | {
      readonly kind: "workspace_file_read";
      readonly filePath: string;
      readonly maxBytes?: number;
      readonly mutatesState: false;
    }
  | {
      readonly kind: "workspace_file_write";
      readonly filePath: string;
      readonly content: string;
      readonly mutatesState: true;
    }
  | {
      readonly kind: "playwright_cdp_query";
      readonly origin: string;
      readonly action: "read_title" | "read_text";
      readonly selector?: string;
      readonly mutatesState: false;
    }
  | {
      readonly kind: "connected_app_call";
      readonly connectorId: string;
      readonly action: string;
      readonly params: Readonly<Record<string, string | number | boolean>>;
      readonly mutatesState: boolean;
    };

export interface DelegationRequest {
  readonly schemaVersion: typeof DELEGATION_SCHEMA_VERSION;
  readonly requestId: string;
  readonly sessionId: string;
  readonly turnId: string;
  readonly intentSource: DelegationIntentSource;
  /** SHA-256 hex digest of the raw pre-observation user utterance. */
  readonly rawUserUtteranceHash: string;
  /**
   * Must be `true` unless an explicit main-process-issued `user_confirmed` token
   * bound to `(sessionId, turnId, confirmationNonce)` is supplied [D1-02].
   */
  readonly mintedBeforeObservation: boolean;
  readonly tier: DelegationTier;
  readonly allowedToolScopes: readonly DelegationToolScope[];
  readonly targetResource: DelegationTargetResource;
  readonly operation: DelegationOperation;
  readonly confirmState: DelegationConfirmState;
  readonly issuedAtMs: number;
  readonly expiresAtMs: number;
}

/**
 * Untrusted renderer/IPC delegation trigger: carries ONLY a main-process-issued
 * one-time `grantId` and optional `confirmationNonce`. The renderer can NEVER
 * specify or alter `allowedToolScopes`, `targetResource`, `operation`, or
 * `allowedConnectorActions` [Round-2 P1-1].
 */
export interface RendererDelegationIntent {
  readonly grantId: string;
  readonly confirmationNonce?: string;
}

export type DelegationRejectionCode =
  | "INVALID_SCHEMA"
  | "UNTRUSTED_INTENT_SOURCE"
  | "UNREGISTERED_VERIFIED_TURN"
  | "POST_OBSERVATION_MINT_FORBIDDEN"
  | "UTTERANCE_HASH_MISMATCH"
  | "EXPIRED_OR_INVALID_TTL"
  | "SESSION_MISMATCH"
  | "SCOPE_TIER_MISMATCH"
  | "TARGET_OUTSIDE_GRANTED_WORKSPACE"
  | "INVALID_TARGET_RESOURCE"
  | "CONFIRMATION_REQUIRED"
  | "INVALID_CONFIRMATION_BINDING"
  | "REPLAYED_REQUEST_ID"
  | "REPLAYED_CONFIRMATION_NONCE"
  | "TURN_DELEGATION_QUOTA_EXCEEDED"
  | "REPLAY_STORE_SATURATED"
  | "DANGEROUS_OPERATION_BLOCKED"
  | "RENDERER_DELEGATION_PAYLOAD_FORBIDDEN";

export type DelegationAuthorizationResult =
  | {
      readonly ok: true;
      readonly request: DelegationRequest;
      readonly resolvedPiTools: readonly string[];
    }
  | {
      readonly ok: false;
      readonly code: DelegationRejectionCode;
      readonly reason: string;
    };

export interface DelegationExecutionResult {
  readonly ok: boolean;
  readonly requestId: string;
  readonly tier: DelegationTier;
  readonly output?: string;
  readonly rejectionCode?:
    | DelegationRejectionCode
    | "TIER_UNAVAILABLE"
    | "EXECUTION_FAILED"
    | "EXECUTION_TIMEOUT";
  readonly error?: string;
  readonly durationMs: number;
}

export interface SkydiveDelegationHandler {
  execute(
    authorized: DelegationRequest,
    context: {
      readonly resolvedPiTools: readonly string[];
      readonly grantedWorkspaceRoots: readonly string[];
      readonly signal?: AbortSignal;
    },
  ): Promise<DelegationExecutionResult>;
}

export interface RegisteredDelegationGrant {
  readonly grantId: string;
  readonly sessionId: string;
  readonly turnId: string;
  readonly rawUserUtterance: string;
  readonly rawUserUtteranceHash: string;
  readonly mintedBeforeObservation: boolean;
  readonly tier: DelegationTier;
  readonly allowedToolScopes: readonly DelegationToolScope[];
  readonly targetResource: DelegationTargetResource;
  readonly operation: DelegationOperation;
  readonly registeredAtMs: number;
  readonly expiresAtMs: number;
}

export interface IssuedConfirmationToken {
  readonly confirmationNonce: string;
  readonly sessionId: string;
  readonly turnId: string;
  readonly confirmedAtMs: number;
  readonly expiresAtMs: number;
}

const ALL_SCOPES = new Set<DelegationToolScope>([
  "fs.read",
  "fs.write",
  "shell.readonly",
  "shell.exec",
  "browser.readonly",
  "browser.interact",
  "app.read",
  "app.write",
]);

const READONLY_SCOPES = new Set<DelegationToolScope>([
  "fs.read",
  "browser.readonly",
  "app.read",
]);

// Note: `shell.readonly` is intentionally EXCLUDED from `pi` tier because
// Pi's `bash` tool cannot guarantee read-only shell semantics [Round-1 P1-2].
const TIER_ALLOWED_SCOPES: Readonly<
  Record<DelegationTier, ReadonlySet<DelegationToolScope>>
> = {
  pi: new Set<DelegationToolScope>([
    "fs.read",
    "fs.write",
    "shell.exec",
    "app.read",
    "app.write",
  ]),
  cli: new Set<DelegationToolScope>([
    "fs.read",
    "fs.write",
    "shell.readonly",
    "shell.exec",
  ]),
  "playwright-cdp": new Set<DelegationToolScope>([
    "browser.readonly",
    "browser.interact",
  ]),
  "connected-app": new Set<DelegationToolScope>(["app.read", "app.write"]),
};

const HARD_DENY_PROMPT_PATTERNS: readonly RegExp[] = [
  /\brm\b[^;|&`\n]*(?:-[a-z]*r[a-z]*f[a-z]*|-[a-z]*f[a-z]*r[a-z]*|--no-preserve-root)\b/i,
  /\bsudo\b/i,
  /\bmkfs(?:\.[a-z0-9]+)?\b/i,
  /\bdiskutil\s+erase(?:disk|volume)\b/i,
  /\bcsrutil\s+disable\b/i,
  /\b(?:curl|wget)\b[^|]*\|\s*(?:\/bin\/|\/usr\/bin\/)?(?:ba|z|da)?sh\b/i,
];

const SAFE_MCP_SEGMENT_RE = /^[a-z0-9][a-z0-9_-]{0,63}$/i;

export function isReadOnlyDelegationScope(scope: DelegationToolScope): boolean {
  return READONLY_SCOPES.has(scope);
}

export function computeUtteranceSha256Hex(rawUserUtterance: string): string {
  return createHash("sha256")
    .update(rawUserUtterance.trim(), "utf8")
    .digest("hex");
}

/**
 * Maps validated `DelegationToolScope` entries to the exact `--tools` allowlist
 * passed to bundled `pi --mode rpc --tools <csv>` [Round-1/2 P1-2]:
 * - NEVER maps `shell.readonly` to `bash` (only confirmed `shell.exec` maps to `bash`).
 * - NEVER emits wildcard `mcp__*`; `app.read` / `app.write` only emit exact
 *   `mcp__<connectorId>__<action>` entries registered in `connectorActionCatalog`
 *   whose read/write classification matches the authorized scope.
 */
export function resolvePiCliToolsForScopes(
  scopes: readonly DelegationToolScope[],
  allowedConnectorActions: readonly {
    readonly connectorId: string;
    readonly action: string;
  }[] = [],
  connectorActionCatalog: ConnectorActionCatalog = {},
): readonly string[] {
  const scopeSet = new Set<DelegationToolScope>(scopes);
  const tools = new Set<string>();
  for (const scope of scopes) {
    switch (scope) {
      case "fs.read":
        tools.add("read");
        tools.add("grep");
        tools.add("find");
        tools.add("ls");
        break;
      case "fs.write":
        tools.add("read");
        tools.add("grep");
        tools.add("find");
        tools.add("ls");
        tools.add("edit");
        tools.add("write");
        break;
      case "shell.exec":
        tools.add("bash");
        break;
      case "app.read":
      case "app.write":
        for (const item of allowedConnectorActions) {
          if (
            !SAFE_MCP_SEGMENT_RE.test(item.connectorId) ||
            !SAFE_MCP_SEGMENT_RE.test(item.action)
          ) {
            continue;
          }
          const catalogKey = `${item.connectorId.toLowerCase()}::${item.action.toLowerCase()}`;
          const access = connectorActionCatalog[catalogKey];
          if (access === "read") {
            tools.add(`mcp__${item.connectorId}__${item.action}`);
          } else if (access === "write" && scopeSet.has("app.write")) {
            tools.add(`mcp__${item.connectorId}__${item.action}`);
          }
        }
        break;
      default:
        break;
    }
  }
  return [...tools];
}

export function isPathWithinGrantedRoots(
  candidatePath: string,
  grantedRoots: readonly string[],
): boolean {
  if (
    typeof candidatePath !== "string" ||
    candidatePath.trim().length === 0 ||
    candidatePath.includes("\0")
  ) {
    return false;
  }
  if (!path.isAbsolute(candidatePath)) {
    return false;
  }
  const normalizedTarget = path.resolve(candidatePath);
  for (const rawRoot of grantedRoots) {
    if (
      typeof rawRoot !== "string" ||
      rawRoot.trim().length === 0 ||
      rawRoot.includes("\0") ||
      !path.isAbsolute(rawRoot)
    ) {
      continue;
    }
    const normalizedRoot = path.resolve(rawRoot);
    const rel = path.relative(normalizedRoot, normalizedTarget);
    if (rel === "" || (!rel.startsWith("..") && !path.isAbsolute(rel))) {
      return true;
    }
  }
  return false;
}

/**
 * Rejects parent-traversal (`../`) or explicit absolute/home path references in
 * a `pi_rpc_task` prompt that point outside `grantedRoots` [Round-1 P1-3].
 * (Complemented at runtime by macOS Seatbelt `sandbox-exec` filesystem isolation.)
 */
export function promptReferencesPathOutsideGrants(
  prompt: string,
  cwd: string,
  grantedRoots: readonly string[],
): string | undefined {
  if (/(?:^|[\s"'`(=])\.\.(?:\/|\\|$|[\s"'`)])/.test(prompt)) {
    return "relative_parent_traversal";
  }
  if (/(?:^|[\s"'`(=])~\//.test(prompt)) {
    return "home_tilde_reference";
  }
  if (
    /\$HOME\b|\$\{HOME\}|%USERPROFILE%|%APPDATA%|%LOCALAPPDATA%/i.test(prompt)
  ) {
    return "env_home_reference";
  }
  if (/\bfile:\/\//i.test(prompt)) {
    return "file_uri_reference";
  }
  if (/(?:^|[\s"'`(=])[A-Za-z]:[\\/]/.test(prompt)) {
    return "windows_drive_path";
  }
  const absMatches =
    prompt.match(
      /(?:^|[\s"'`(=])(\/[A-Za-z0-9._@+-]+(?:\/[A-Za-z0-9._@+-]+)*)/g,
    ) ?? [];
  for (const rawToken of absMatches) {
    const slashIdx = rawToken.indexOf("/");
    if (slashIdx < 0) continue;
    const candidate = rawToken.slice(slashIdx).trim();
    const resolved = path.resolve(cwd, candidate);
    if (!isPathWithinGrantedRoots(resolved, grantedRoots)) {
      return candidate;
    }
  }
  return undefined;
}

function isAllowedDelegationOrigin(rawOrigin: string): string | undefined {
  if (typeof rawOrigin !== "string" || rawOrigin.trim().length === 0) {
    return undefined;
  }
  try {
    const parsed = new URL(rawOrigin);
    if (parsed.username || parsed.password) {
      return undefined;
    }
    const host = parsed.hostname.toLowerCase();
    const isLoopback =
      host === "127.0.0.1" ||
      host === "localhost" ||
      host === "[::1]" ||
      host === "::1";
    if (
      parsed.protocol !== "https:" &&
      !(parsed.protocol === "http:" && isLoopback)
    ) {
      return undefined;
    }
    return parsed.origin;
  } catch {
    return undefined;
  }
}

export function mintVerifiedUserDelegationRequest(params: {
  readonly rawUserUtterance: string;
  readonly sessionId: string;
  readonly turnId: string;
  readonly tier: DelegationTier;
  readonly allowedToolScopes: readonly DelegationToolScope[];
  readonly targetResource: DelegationTargetResource;
  readonly operation: DelegationOperation;
  readonly confirmState?: DelegationConfirmState;
  readonly mintedBeforeObservation?: boolean;
  readonly ttlMs?: number;
  readonly nowMs?: number;
  readonly requestId?: string;
}): DelegationRequest {
  const nowMs = params.nowMs ?? Date.now();
  const ttlMs = Math.min(
    MAX_DELEGATION_TTL_MS,
    Math.max(
      MIN_DELEGATION_TTL_MS,
      Math.trunc(params.ttlMs ?? DEFAULT_DELEGATION_TTL_MS),
    ),
  );
  return {
    schemaVersion: DELEGATION_SCHEMA_VERSION,
    requestId: params.requestId ?? `dlg_${randomBytes(16).toString("hex")}`,
    sessionId: params.sessionId,
    turnId: params.turnId,
    intentSource: "verified_user_turn",
    rawUserUtteranceHash: computeUtteranceSha256Hex(params.rawUserUtterance),
    mintedBeforeObservation: params.mintedBeforeObservation ?? true,
    tier: params.tier,
    allowedToolScopes: [...params.allowedToolScopes],
    targetResource: params.targetResource,
    operation: params.operation,
    confirmState: params.confirmState ?? { status: "not_required" },
    issuedAtMs: nowMs,
    expiresAtMs: nowMs + ttlMs,
  };
}

export interface DelegationAuthorizeContext {
  readonly grantedWorkspaceRoots: readonly string[];
  readonly activeSessionId?: string;
  readonly connectorActionCatalog?: ConnectorActionCatalog;
  /**
   * Defaults to `true`: requires `request.requestId` to match a one-time
   * main-process-registered `RegisteredDelegationGrant` (binding `sessionId`,
   * `turnId`, `rawUserUtteranceHash`, `tier`, `allowedToolScopes`,
   * `targetResource`, and `operation` 1:1) and requires any `user_confirmed`
   * nonce to have been issued by this `DelegationAuthorizer` [Round-2 P1-1].
   */
  readonly requireMainProcessProvenance?: boolean;
  readonly nowMs?: number;
}

/**
 * Zero-trust validator and main-process delegation grant authority [D1-02]:
 * - Main process mints full immutable `RegisteredDelegationGrant` tickets
 *   (`registerVerifiedDelegationGrant`) and one-time confirmation tokens
 *   (`issueConfirmationToken`).
 * - Renderer/IPC can ONLY reference `grantId` (+ optional `confirmationNonce`),
 *   never supplying or reshaping scopes, targets, operations, or MCP actions.
 */
function deepCloneAndFreeze<T>(value: T): T {
  const cloned = structuredClone(value);
  const freezeRec = (node: unknown): void => {
    if (!node || typeof node !== "object" || Object.isFrozen(node)) {
      return;
    }
    Object.freeze(node);
    for (const child of Object.values(node as Record<string, unknown>)) {
      freezeRec(child);
    }
  };
  freezeRec(cloned);
  return cloned;
}

export class DelegationAuthorizer {
  readonly #consumedRequestIds = new Map<string, number>();
  readonly #consumedConfirmationNonces = new Map<string, number>();
  readonly #perTurnCounts = new Map<
    string,
    { count: number; expiresAtMs: number }
  >();
  readonly #registeredGrants = new Map<string, RegisteredDelegationGrant>();
  readonly #issuedConfirmations = new Map<string, IssuedConfirmationToken>();

  revokePending(): void {
    this.#issuedConfirmations.clear();
    this.#registeredGrants.clear();
  }

  registerVerifiedDelegationGrant(params: {
    readonly sessionId: string;
    readonly turnId: string;
    readonly rawUserUtterance: string;
    readonly tier: DelegationTier;
    readonly allowedToolScopes: readonly DelegationToolScope[];
    readonly targetResource: DelegationTargetResource;
    readonly operation: DelegationOperation;
    readonly mintedBeforeObservation?: boolean;
    readonly ttlMs?: number;
    readonly nowMs?: number;
    readonly grantId?: string;
  }): RegisteredDelegationGrant {
    const nowMs = params.nowMs ?? Date.now();
    this.#purgeExpiredState(nowMs);
    const ttlMs = Math.min(
      MAX_DELEGATION_TTL_MS,
      Math.max(
        MIN_DELEGATION_TTL_MS,
        Math.trunc(params.ttlMs ?? DEFAULT_DELEGATION_TTL_MS),
      ),
    );
    const grantId = params.grantId ?? `dlg_${randomBytes(16).toString("hex")}`;
    if (
      this.#registeredGrants.has(grantId) ||
      this.#consumedRequestIds.has(grantId)
    ) {
      throw new Error(`Duplicate delegation grantId "${grantId}" rejected`);
    }
    const grant: RegisteredDelegationGrant = Object.freeze({
      grantId,
      sessionId: params.sessionId,
      turnId: params.turnId,
      rawUserUtterance: params.rawUserUtterance,
      rawUserUtteranceHash: computeUtteranceSha256Hex(params.rawUserUtterance),
      mintedBeforeObservation: params.mintedBeforeObservation ?? true,
      tier: params.tier,
      allowedToolScopes: Object.freeze([...params.allowedToolScopes]),
      targetResource: deepCloneAndFreeze(params.targetResource),
      operation: deepCloneAndFreeze(params.operation),
      registeredAtMs: nowMs,
      expiresAtMs: nowMs + ttlMs,
    });
    this.#registeredGrants.set(grantId, grant);
    return grant;
  }

  getRegisteredDelegationGrant(
    grantId: string,
    nowMs = Date.now(),
  ): RegisteredDelegationGrant | undefined {
    this.#purgeExpiredState(nowMs);
    return this.#registeredGrants.get(grantId);
  }

  issueConfirmationToken(params: {
    readonly sessionId: string;
    readonly turnId: string;
    readonly ttlMs?: number;
    readonly nowMs?: number;
    readonly confirmationNonce?: string;
  }): IssuedConfirmationToken {
    const nowMs = params.nowMs ?? Date.now();
    this.#purgeExpiredState(nowMs);
    const ttlMs = Math.min(
      MAX_DELEGATION_TTL_MS,
      Math.max(
        MIN_DELEGATION_TTL_MS,
        Math.trunc(params.ttlMs ?? DEFAULT_DELEGATION_TTL_MS),
      ),
    );
    const nonce =
      params.confirmationNonce ?? `confirm_${randomBytes(16).toString("hex")}`;
    const token: IssuedConfirmationToken = Object.freeze({
      confirmationNonce: nonce,
      sessionId: params.sessionId,
      turnId: params.turnId,
      confirmedAtMs: nowMs,
      expiresAtMs: nowMs + ttlMs,
    });
    this.#issuedConfirmations.set(nonce, token);
    return token;
  }

  authorize(
    candidate: unknown,
    context: DelegationAuthorizeContext,
  ): DelegationAuthorizationResult {
    const nowMs = context.nowMs ?? Date.now();
    this.#purgeExpiredState(nowMs);

    if (!candidate || typeof candidate !== "object") {
      return {
        ok: false,
        code: "INVALID_SCHEMA",
        reason: "DelegationRequest must be a non-null object",
      };
    }
    const req = candidate as Partial<DelegationRequest> & {
      readonly intentSource?: string;
    };

    if (req.intentSource !== "verified_user_turn") {
      return {
        ok: false,
        code: "UNTRUSTED_INTENT_SOURCE",
        reason: `Delegation intentSource "${String(req.intentSource)}" is untrusted; only "verified_user_turn" is permitted [D1-02]`,
      };
    }

    if (
      req.schemaVersion !== DELEGATION_SCHEMA_VERSION ||
      typeof req.requestId !== "string" ||
      req.requestId.trim().length < 8 ||
      req.requestId.length > 128 ||
      typeof req.sessionId !== "string" ||
      req.sessionId.trim().length === 0 ||
      typeof req.turnId !== "string" ||
      req.turnId.trim().length === 0 ||
      typeof req.rawUserUtteranceHash !== "string" ||
      !/^[0-9a-f]{64}$/.test(req.rawUserUtteranceHash) ||
      typeof req.mintedBeforeObservation !== "boolean" ||
      typeof req.tier !== "string" ||
      !(req.tier in TIER_ALLOWED_SCOPES) ||
      !Array.isArray(req.allowedToolScopes) ||
      req.allowedToolScopes.length === 0 ||
      !req.targetResource ||
      typeof req.targetResource !== "object" ||
      !req.operation ||
      typeof req.operation !== "object" ||
      !req.confirmState ||
      typeof req.confirmState !== "object" ||
      typeof req.issuedAtMs !== "number" ||
      !Number.isFinite(req.issuedAtMs) ||
      typeof req.expiresAtMs !== "number" ||
      !Number.isFinite(req.expiresAtMs)
    ) {
      return {
        ok: false,
        code: "INVALID_SCHEMA",
        reason: "DelegationRequest failed structural schema validation",
      };
    }

    const ttlMs = req.expiresAtMs - req.issuedAtMs;
    if (
      ttlMs < MIN_DELEGATION_TTL_MS ||
      ttlMs > MAX_DELEGATION_TTL_MS ||
      req.issuedAtMs > nowMs + MAX_DELEGATION_CLOCK_SKEW_MS ||
      nowMs > req.expiresAtMs
    ) {
      return {
        ok: false,
        code: "EXPIRED_OR_INVALID_TTL",
        reason: "DelegationRequest is expired or outside valid TTL bounds",
      };
    }

    if (this.#consumedRequestIds.has(req.requestId)) {
      return {
        ok: false,
        code: "REPLAYED_REQUEST_ID",
        reason: `DelegationRequest "${req.requestId}" was already consumed`,
      };
    }

    const turnKey = `${req.sessionId}::${req.turnId}`;
    const turnCountEntry = this.#perTurnCounts.get(turnKey);
    if (turnCountEntry && turnCountEntry.count >= MAX_DELEGATIONS_PER_TURN) {
      return {
        ok: false,
        code: "TURN_DELEGATION_QUOTA_EXCEEDED",
        reason: `Turn "${req.turnId}" exceeded per-turn delegation limit (${MAX_DELEGATIONS_PER_TURN})`,
      };
    }

    if (
      this.#consumedRequestIds.size >= MAX_ACTIVE_UNEXPIRED_NONCES ||
      this.#consumedConfirmationNonces.size >= MAX_ACTIVE_UNEXPIRED_NONCES
    ) {
      return {
        ok: false,
        code: "REPLAY_STORE_SATURATED",
        reason:
          "Replay protection store saturated with active unexpired tokens",
      };
    }

    if (
      context.activeSessionId !== undefined &&
      req.sessionId !== context.activeSessionId
    ) {
      return {
        ok: false,
        code: "SESSION_MISMATCH",
        reason:
          "DelegationRequest sessionId does not match active Skydive session",
      };
    }

    const requireMainProcessProvenance =
      context.requireMainProcessProvenance !== false;
    const registeredGrant = this.#registeredGrants.get(req.requestId);

    if (requireMainProcessProvenance) {
      if (!registeredGrant || nowMs > registeredGrant.expiresAtMs) {
        return {
          ok: false,
          code: "UNREGISTERED_VERIFIED_TURN",
          reason:
            "DelegationRequest does not match an active main-process-issued delegation grant [D1-02]",
        };
      }
      if (
        registeredGrant.sessionId !== req.sessionId ||
        registeredGrant.turnId !== req.turnId
      ) {
        return {
          ok: false,
          code: "SESSION_MISMATCH",
          reason:
            "DelegationRequest (sessionId, turnId) does not match main-process delegation grant",
        };
      }
      const a = Buffer.from(req.rawUserUtteranceHash, "utf8");
      const b = Buffer.from(registeredGrant.rawUserUtteranceHash, "utf8");
      if (a.length !== b.length || !timingSafeEqual(a, b)) {
        return {
          ok: false,
          code: "UTTERANCE_HASH_MISMATCH",
          reason:
            "DelegationRequest utterance hash does not match registered main-process grant",
        };
      }
      if (
        !registeredGrant.mintedBeforeObservation &&
        req.mintedBeforeObservation
      ) {
        return {
          ok: false,
          code: "POST_OBSERVATION_MINT_FORBIDDEN",
          reason:
            "DelegationRequest cannot claim pre-observation provenance for a post-observation grant",
        };
      }
      if (
        registeredGrant.tier !== req.tier ||
        !isDeepStrictEqual(
          [...registeredGrant.allowedToolScopes],
          [...req.allowedToolScopes],
        ) ||
        !isDeepStrictEqual(
          registeredGrant.targetResource,
          req.targetResource,
        ) ||
        !isDeepStrictEqual(registeredGrant.operation, req.operation)
      ) {
        return {
          ok: false,
          code: "SCOPE_TIER_MISMATCH",
          reason:
            "DelegationRequest scopes, targetResource, or operation differ from main-process delegation grant",
        };
      }
    }

    const tierAllowed = TIER_ALLOWED_SCOPES[req.tier];
    const scopes = req.allowedToolScopes;
    for (const scope of scopes) {
      if (!ALL_SCOPES.has(scope) || !tierAllowed.has(scope)) {
        return {
          ok: false,
          code: "SCOPE_TIER_MISMATCH",
          reason: `Tool scope "${String(scope)}" is not permitted for tier "${req.tier}"`,
        };
      }
    }
    const scopeSet = new Set<DelegationToolScope>(scopes);

    const op = req.operation;
    const target = req.targetResource;
    switch (op.kind) {
      case "pi_rpc_task": {
        if (req.tier !== "pi") {
          return {
            ok: false,
            code: "SCOPE_TIER_MISMATCH",
            reason: "pi_rpc_task requires tier === 'pi'",
          };
        }
        if (
          typeof op.prompt !== "string" ||
          op.prompt.trim().length === 0 ||
          op.prompt.length > 8_192 ||
          typeof op.cwd !== "string" ||
          typeof op.mutatesState !== "boolean"
        ) {
          return {
            ok: false,
            code: "INVALID_SCHEMA",
            reason: "Invalid pi_rpc_task payload",
          };
        }
        for (const denyRe of HARD_DENY_PROMPT_PATTERNS) {
          if (denyRe.test(op.prompt)) {
            return {
              ok: false,
              code: "DANGEROUS_OPERATION_BLOCKED",
              reason: "Delegated task contains hard-denied destructive pattern",
            };
          }
        }
        if (
          !op.mutatesState &&
          scopes.some((s) => !isReadOnlyDelegationScope(s))
        ) {
          return {
            ok: false,
            code: "SCOPE_TIER_MISMATCH",
            reason:
              "Read-only pi_rpc_task cannot request write or shell scopes",
          };
        }
        if (scopeSet.has("app.read") || scopeSet.has("app.write")) {
          if (
            !op.allowedConnectorActions ||
            op.allowedConnectorActions.length === 0
          ) {
            return {
              ok: false,
              code: "SCOPE_TIER_MISMATCH",
              reason:
                "pi_rpc_task with app.read/app.write must list explicit allowedConnectorActions (wildcard mcp__* forbidden)",
            };
          }
          const catalog = context.connectorActionCatalog ?? {};
          for (const item of op.allowedConnectorActions) {
            if (
              !SAFE_MCP_SEGMENT_RE.test(item.connectorId) ||
              !SAFE_MCP_SEGMENT_RE.test(item.action)
            ) {
              return {
                ok: false,
                code: "INVALID_SCHEMA",
                reason:
                  "Invalid connectorId or action in allowedConnectorActions",
              };
            }
            const key = `${item.connectorId.toLowerCase()}::${item.action.toLowerCase()}`;
            const access = catalog[key];
            if (!access) {
              return {
                ok: false,
                code: "SCOPE_TIER_MISMATCH",
                reason: `Connector action "${key}" is not registered in connectorActionCatalog`,
              };
            }
            if (
              access === "write" &&
              (!scopeSet.has("app.write") || !op.mutatesState)
            ) {
              return {
                ok: false,
                code: "SCOPE_TIER_MISMATCH",
                reason: `Write connector action "${key}" requires app.write scope and mutatesState=true`,
              };
            }
          }
        }
        if (
          target.kind !== "workspace_path" ||
          path.resolve(target.path) !== path.resolve(op.cwd)
        ) {
          return {
            ok: false,
            code: "INVALID_TARGET_RESOURCE",
            reason: "pi_rpc_task targetResource must match operation.cwd",
          };
        }
        if (!isPathWithinGrantedRoots(op.cwd, context.grantedWorkspaceRoots)) {
          return {
            ok: false,
            code: "TARGET_OUTSIDE_GRANTED_WORKSPACE",
            reason: "pi_rpc_task cwd is outside granted workspace folders",
          };
        }
        const escapedPromptPath = promptReferencesPathOutsideGrants(
          op.prompt,
          op.cwd,
          context.grantedWorkspaceRoots,
        );
        if (escapedPromptPath !== undefined) {
          return {
            ok: false,
            code: "TARGET_OUTSIDE_GRANTED_WORKSPACE",
            reason: `pi_rpc_task prompt references path outside granted workspace folders (${escapedPromptPath})`,
          };
        }
        break;
      }
      case "workspace_file_read": {
        if (req.tier !== "pi" && req.tier !== "cli") {
          return {
            ok: false,
            code: "SCOPE_TIER_MISMATCH",
            reason: "workspace_file_read requires tier 'pi' or 'cli'",
          };
        }
        if (
          !scopeSet.has("fs.read") ||
          op.mutatesState !== false ||
          typeof op.filePath !== "string" ||
          scopes.some((s) => !isReadOnlyDelegationScope(s))
        ) {
          return {
            ok: false,
            code: "SCOPE_TIER_MISMATCH",
            reason: "workspace_file_read only permits read-only fs.read scope",
          };
        }
        if (
          target.kind !== "workspace_path" ||
          path.resolve(target.path) !== path.resolve(op.filePath)
        ) {
          return {
            ok: false,
            code: "INVALID_TARGET_RESOURCE",
            reason:
              "workspace_file_read targetResource must match operation.filePath",
          };
        }
        if (
          !isPathWithinGrantedRoots(op.filePath, context.grantedWorkspaceRoots)
        ) {
          return {
            ok: false,
            code: "TARGET_OUTSIDE_GRANTED_WORKSPACE",
            reason:
              "workspace_file_read filePath is outside granted workspace folders",
          };
        }
        break;
      }
      case "workspace_file_write": {
        if (req.tier !== "pi" && req.tier !== "cli") {
          return {
            ok: false,
            code: "SCOPE_TIER_MISMATCH",
            reason: "workspace_file_write requires tier 'pi' or 'cli'",
          };
        }
        if (
          !scopeSet.has("fs.write") ||
          op.mutatesState !== true ||
          typeof op.filePath !== "string" ||
          typeof op.content !== "string" ||
          op.content.length > 1_048_576
        ) {
          return {
            ok: false,
            code: "SCOPE_TIER_MISMATCH",
            reason:
              "workspace_file_write requires fs.write scope and bounded content",
          };
        }
        if (
          target.kind !== "workspace_path" ||
          path.resolve(target.path) !== path.resolve(op.filePath)
        ) {
          return {
            ok: false,
            code: "INVALID_TARGET_RESOURCE",
            reason:
              "workspace_file_write targetResource must match operation.filePath",
          };
        }
        if (
          !isPathWithinGrantedRoots(op.filePath, context.grantedWorkspaceRoots)
        ) {
          return {
            ok: false,
            code: "TARGET_OUTSIDE_GRANTED_WORKSPACE",
            reason:
              "workspace_file_write filePath is outside granted workspace folders",
          };
        }
        break;
      }
      case "playwright_cdp_query": {
        if (
          req.tier !== "playwright-cdp" ||
          !scopeSet.has("browser.readonly") ||
          op.mutatesState !== false ||
          scopes.some((s) => !isReadOnlyDelegationScope(s))
        ) {
          return {
            ok: false,
            code: "SCOPE_TIER_MISMATCH",
            reason:
              "playwright_cdp_query requires tier 'playwright-cdp' and browser.readonly",
          };
        }
        const normalizedOrigin = isAllowedDelegationOrigin(op.origin);
        const targetOrigin =
          target.kind === "https_origin"
            ? isAllowedDelegationOrigin(target.origin)
            : undefined;
        if (!normalizedOrigin || normalizedOrigin !== targetOrigin) {
          return {
            ok: false,
            code: "INVALID_TARGET_RESOURCE",
            reason:
              "playwright_cdp_query requires matching https or loopback origin",
          };
        }
        break;
      }
      case "connected_app_call": {
        if (
          req.tier !== "connected-app" ||
          typeof op.connectorId !== "string" ||
          !/^[a-z0-9][a-z0-9._-]{0,63}$/i.test(op.connectorId) ||
          typeof op.action !== "string" ||
          !/^[a-z0-9][a-z0-9._:-]{0,63}$/i.test(op.action) ||
          typeof op.mutatesState !== "boolean" ||
          !op.params ||
          typeof op.params !== "object"
        ) {
          return {
            ok: false,
            code: "INVALID_SCHEMA",
            reason: "Invalid connected_app_call payload",
          };
        }
        const catalog = context.connectorActionCatalog ?? {};
        const catalogKey = `${op.connectorId.toLowerCase()}::${op.action.toLowerCase()}`;
        const catalogAccess = catalog[catalogKey];
        if (!catalogAccess) {
          return {
            ok: false,
            code: "SCOPE_TIER_MISMATCH",
            reason: `Connector action "${catalogKey}" is not registered in connectorActionCatalog`,
          };
        }
        if (
          catalogAccess === "write" &&
          (!op.mutatesState || !scopeSet.has("app.write"))
        ) {
          return {
            ok: false,
            code: "SCOPE_TIER_MISMATCH",
            reason: `Write connector action "${catalogKey}" requires app.write scope and mutatesState=true`,
          };
        }
        if (op.mutatesState && !scopeSet.has("app.write")) {
          return {
            ok: false,
            code: "SCOPE_TIER_MISMATCH",
            reason: "Mutating connected_app_call requires app.write scope",
          };
        }
        if (
          !op.mutatesState &&
          (!scopeSet.has("app.read") ||
            scopes.some((s) => !isReadOnlyDelegationScope(s)))
        ) {
          return {
            ok: false,
            code: "SCOPE_TIER_MISMATCH",
            reason: "Read-only connected_app_call requires only app.read scope",
          };
        }
        if (
          target.kind !== "connector_id" ||
          target.connectorId !== op.connectorId
        ) {
          return {
            ok: false,
            code: "INVALID_TARGET_RESOURCE",
            reason:
              "connected_app_call targetResource must match operation.connectorId",
          };
        }
        break;
      }
      default:
        return {
          ok: false,
          code: "INVALID_SCHEMA",
          reason: "Unsupported DelegationOperation kind",
        };
    }

    const requiresUserConfirmation =
      !req.mintedBeforeObservation ||
      op.mutatesState ||
      scopes.some((s) => !isReadOnlyDelegationScope(s));

    if (requiresUserConfirmation) {
      if (req.confirmState.status !== "user_confirmed") {
        if (!req.mintedBeforeObservation) {
          return {
            ok: false,
            code: "POST_OBSERVATION_MINT_FORBIDDEN",
            reason:
              "Post-observation DelegationRequest requires explicit one-time user confirmation [D1-02]",
          };
        }
        return {
          ok: false,
          code: "CONFIRMATION_REQUIRED",
          reason:
            "Mutating, shell, or external write DelegationRequest requires user_confirmed state [D1-02]",
        };
      }
    }

    if (req.confirmState.status === "user_confirmed") {
      const c = req.confirmState;
      if (
        typeof c.confirmationNonce !== "string" ||
        c.confirmationNonce.trim().length < 8 ||
        c.confirmationNonce.length > 128 ||
        c.sessionId !== req.sessionId ||
        c.turnId !== req.turnId ||
        typeof c.confirmedAtMs !== "number" ||
        !Number.isFinite(c.confirmedAtMs) ||
        c.confirmedAtMs < req.issuedAtMs - MAX_DELEGATION_CLOCK_SKEW_MS ||
        c.confirmedAtMs > nowMs + MAX_DELEGATION_CLOCK_SKEW_MS
      ) {
        return {
          ok: false,
          code: "INVALID_CONFIRMATION_BINDING",
          reason:
            "Confirmation token must bind matching sessionId, turnId, valid timestamp, and nonce",
        };
      }
      if (this.#consumedConfirmationNonces.has(c.confirmationNonce)) {
        return {
          ok: false,
          code: "REPLAYED_CONFIRMATION_NONCE",
          reason: "Confirmation nonce was already consumed",
        };
      }
      if (requireMainProcessProvenance) {
        const issued = this.#issuedConfirmations.get(c.confirmationNonce);
        if (
          !issued ||
          issued.sessionId !== req.sessionId ||
          issued.turnId !== req.turnId ||
          nowMs > issued.expiresAtMs
        ) {
          return {
            ok: false,
            code: "INVALID_CONFIRMATION_BINDING",
            reason:
              "Confirmation nonce was not issued by the main process for this (sessionId, turnId) [D1-02]",
          };
        }
        this.#issuedConfirmations.delete(c.confirmationNonce);
        this.#consumedConfirmationNonces.set(
          c.confirmationNonce,
          Math.max(req.expiresAtMs, issued.expiresAtMs),
        );
      } else {
        this.#consumedConfirmationNonces.set(
          c.confirmationNonce,
          req.expiresAtMs,
        );
      }
    }

    const authorizedRequest = req as DelegationRequest;
    const connectorActions =
      op.kind === "pi_rpc_task" ? (op.allowedConnectorActions ?? []) : [];
    const resolvedPiTools = resolvePiCliToolsForScopes(
      authorizedRequest.allowedToolScopes,
      connectorActions,
      context.connectorActionCatalog ?? {},
    );
    if (
      authorizedRequest.tier === "pi" &&
      op.kind === "pi_rpc_task" &&
      resolvedPiTools.length === 0
    ) {
      return {
        ok: false,
        code: "SCOPE_TIER_MISMATCH",
        reason: "No permitted Pi tools resolved for requested scopes",
      };
    }

    if (registeredGrant) {
      this.#registeredGrants.delete(req.requestId);
    }
    this.#consumedRequestIds.set(req.requestId, req.expiresAtMs);
    this.#perTurnCounts.set(turnKey, {
      count: (turnCountEntry?.count ?? 0) + 1,
      expiresAtMs: Math.max(
        req.expiresAtMs,
        turnCountEntry?.expiresAtMs ?? req.expiresAtMs,
      ),
    });
    return {
      ok: true,
      request: authorizedRequest,
      resolvedPiTools,
    };
  }

  #purgeExpiredState(nowMs: number): void {
    const cutoff = nowMs - MAX_DELEGATION_CLOCK_SKEW_MS;
    for (const [reqId, expiresAtMs] of this.#consumedRequestIds) {
      if (expiresAtMs < cutoff) {
        this.#consumedRequestIds.delete(reqId);
      }
    }
    for (const [nonce, expiresAtMs] of this.#consumedConfirmationNonces) {
      if (expiresAtMs < cutoff) {
        this.#consumedConfirmationNonces.delete(nonce);
      }
    }
    for (const [turnKey, entry] of this.#perTurnCounts) {
      if (entry.expiresAtMs < cutoff) {
        this.#perTurnCounts.delete(turnKey);
      }
    }
    for (const [grantId, grant] of this.#registeredGrants) {
      if (grant.expiresAtMs < cutoff) {
        this.#registeredGrants.delete(grantId);
      }
    }
    for (const [nonce, tok] of this.#issuedConfirmations) {
      if (tok.expiresAtMs < cutoff) {
        this.#issuedConfirmations.delete(nonce);
      }
    }
  }
}
