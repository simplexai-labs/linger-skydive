import {
  execFile,
  execFileSync,
  spawn,
  type ChildProcess,
} from "node:child_process";
import { mkdtempSync, rmSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { reportedTokens, type TokenUsage } from "./token-usage.js";

export const SKYDIVE_CODEX_TOOL_NAME = "skydive_commands";
const MAX_LINES_PER_CALL = 24;
const MAX_LINE_CHARS = 2000;

export const SKYDIVE_CODEX_TOOL_PREAMBLE =
  `You are running inside Skydive through the Codex CLI. You have exactly one tool, ${SKYDIVE_CODEX_TOOL_NAME}. ` +
  `Deliver this turn's command lines by calling ${SKYDIVE_CODEX_TOOL_NAME} once with all of them, then end your turn. ` +
  "Do not write prose and do not use any other tool.\n\n";

const SKYDIVE_COMMANDS_TOOL_SPEC = {
  type: "function",
  name: SKYDIVE_CODEX_TOOL_NAME,
  description:
    "Hand Skydive the next command lines to run on the user's Mac. Each string is one command in the " +
    'Skydive grammar from your instructions (for example: press cmd+t, click 412 230, type "hello", ' +
    'done "summary"). Skydive checks every line with its safety gate before anything happens.',
  inputSchema: {
    type: "object",
    properties: {
      lines: {
        type: "array",
        items: { type: "string" },
        minItems: 1,
        maxItems: MAX_LINES_PER_CALL,
        description: "Command lines, in order, one command per string.",
      },
    },
    required: ["lines"],
    additionalProperties: false,
  },
} as const;

const DISABLE_FEATURES: readonly string[] = [
  "shell_tool",
  "unified_exec",
  "apps",
  "plugins",
  "browser_use",
  "browser_use_external",
  "computer_use",
  "in_app_browser",
  "image_generation",
  "view_image",
  "multi_agent",
  "multi_agent_v2",
  "memories",
  "hooks",
  "goals",
  "sleep_tool",
  "tool_suggest",
  "web_search_request",
  "web_search_cached",
  "standalone_web_search",
  "skill_mcp_dependency_install",
  "request_permissions_tool",
];

const REQUIRED_DISABLED_FEATURES: readonly string[] = ["shell_tool"];

const ALLOWED_ITEM_TYPES = new Set([
  "userMessage",
  "agentMessage",
  "reasoning",
  "plan",
  "dynamicToolCall",
  "contextCompaction",
]);

const V1_APPROVAL_METHODS = new Set([
  "execCommandApproval",
  "applyPatchApproval",
]);

const V2_APPROVAL_METHODS = new Set([
  "item/commandExecution/requestApproval",
  "item/fileChange/requestApproval",
]);

const BARE_KEY_RE = /^[A-Za-z0-9_-]+$/;

export interface JsonRpcMessage {
  readonly id?: number | string;
  readonly method?: string;
  readonly params?: Record<string, unknown>;
  readonly result?: unknown;
  readonly error?: { readonly code?: number; readonly message?: string };
}

export interface CodexRpcTransport {
  send(msg: Record<string, unknown>): void;
  onMessage(handler: (msg: JsonRpcMessage) => void): void;
  onClose(handler: (err?: Error) => void): void;
  stderrTail(): string;
  close(): void;
}

export type CodexSteerDegradationReason =
  | "steer_rejected"
  | "turn_already_ended"
  | "turn_id_mismatch"
  | "revised_answer_invalid";

export interface CodexSteerMetricsSnapshot {
  readonly steerAttemptCount: number;
  readonly steerAcceptedCount: number;
  readonly steerImageEchoedCount: number;
  readonly steerRejectedCount: number;
  readonly turnAlreadyEndedCount: number;
  readonly turnIdMismatchCount: number;
}

/** A rejected image-only update never produced an executable command. */
export class CodexUpdateUnavailable extends Error {
  readonly degradationReason: CodexSteerDegradationReason;

  constructor(
    message?: string,
    degradationReason: CodexSteerDegradationReason = "steer_rejected",
  ) {
    super(message);
    this.name = "CodexUpdateUnavailable";
    this.degradationReason = degradationReason;
  }
}

export interface CodexAppServerTurnParams {
  /** Owned by one planner task. No dynamic tools are registered on this thread. */
  readonly textThreadId?: string;
  /** Continue the exact unanswered call with one newer screen. */
  readonly updateTurnId?: string;
  /** Exp 06 opt-in: send full replacement inputItems ([image, text]) on turn/steer. */
  readonly allowFullSteerObservation?: boolean;
  readonly retainUnanswered?: (turnId: string) => boolean;
  readonly instructions: string;
  readonly inputItems: readonly Record<string, unknown>[];
  readonly model?: string;
  readonly effort?: string;
  readonly turnTimeoutMs?: number;
  /** The CLI owns the retry. No command may be replayed by the caller. */
  readonly onRateLimited?: () => void;
  readonly onProviderRetry?: () => void;
  readonly onUsage?: (usage: TokenUsage) => void;
  readonly onSteerAccepted?: (info: {
    readonly threadId: string;
    readonly turnId: string;
  }) => void;
  readonly onSteerImageEchoed?: (info: {
    readonly threadId: string;
    readonly turnId: string;
  }) => void;
  readonly onSteerDegraded?: (reason: CodexSteerDegradationReason) => void;
}

/** The error can contain byte counts and arbitrary server text. Only classify
 * an actual HTTP status or an explicit throttling diagnostic. */
function isRateLimit(error: unknown): boolean {
  const object = (value: unknown): Record<string, unknown> =>
    value && typeof value === "object"
      ? (value as Record<string, unknown>)
      : {};
  const detail = object(error);
  const info = object(detail.codexErrorInfo);
  const statuses = [detail, info, ...Object.values(info).map(object)].flatMap(
    (part) => [part.httpStatusCode, part.statusCode, part.status, part.code],
  );
  if (statuses.some((code) => code === 429 || code === "429")) return true;
  if (
    detail.code === "rate_limit_exceeded" ||
    detail.codexErrorInfo === "usageLimitExceeded"
  )
    return true;
  const message = typeof error === "string" ? error : detail.message;
  return (
    typeof message === "string" &&
    /\b(?:HTTP(?:\/[\d.]+)?|status(?: code)?)\s*:?\s*429\b|\btoo many requests\b|\brate[ -]?limit(?:ed|ing| exceeded| reached)?\b/i.test(
      message,
    )
  );
}

// A caller may stop waiting for startup, but the RPC must still settle so
// its late thread or turn id can be cleaned up by the owner.
export function waitForCodex<T>(
  pending: Promise<T>,
  signal?: AbortSignal,
): Promise<T | undefined> {
  if (!signal) return pending;
  return new Promise((resolve, reject) => {
    const abort = (): void => resolve(undefined);
    if (signal.aborted) abort();
    else signal.addEventListener("abort", abort, { once: true });
    pending.then(
      (result) => {
        signal.removeEventListener("abort", abort);
        resolve(result);
      },
      (error: unknown) => {
        signal.removeEventListener("abort", abort);
        reject(error);
      },
    );
  });
}

export function splitCodexToolLines(raw: unknown): string[] {
  let items: unknown = raw;
  if (raw && typeof raw === "object" && !Array.isArray(raw)) {
    items = (raw as Record<string, unknown>).lines;
  }
  if (typeof items === "string") {
    items = [items];
  }
  if (!Array.isArray(items)) return [];
  const out: string[] = [];
  for (const item of items.slice(0, MAX_LINES_PER_CALL)) {
    if (typeof item !== "string") continue;
    for (const part of item.replace(/\r/g, "\n").split("\n")) {
      const trimmed = part.trim();
      if (trimmed.length > 0) {
        out.push(trimmed.slice(0, MAX_LINE_CHARS));
        if (out.length >= MAX_LINES_PER_CALL) return out;
      }
    }
  }
  return out;
}

function launchKey(binaryPath: string, env?: NodeJS.ProcessEnv): string {
  const home = env?.CODEX_HOME;
  if (home !== undefined && !path.isAbsolute(home)) {
    throw new Error("Codex profile directory must be an absolute path");
  }
  return JSON.stringify([binaryPath, home]);
}

function runCodexProbeSync(
  binaryPath: string,
  args: readonly string[],
  env?: NodeJS.ProcessEnv,
): string | undefined {
  try {
    return execFileSync(binaryPath, [...args], {
      env,
      encoding: "utf8",
      timeout: 15_000,
      stdio: ["ignore", "pipe", "pipe"],
      cwd: os.homedir(),
    });
  } catch {
    return undefined;
  }
}

export interface CodexLaunchSpec {
  readonly argv: readonly string[];
  readonly disabledMcpServers: ReadonlySet<string>;
}

const cachedLaunchSpecs = new Map<string, CodexLaunchSpec>();

export function resolveCodexAppServerLaunchSpec(
  binaryPath: string,
  probeFn: (
    bin: string,
    args: readonly string[],
    env?: NodeJS.ProcessEnv,
  ) => string | undefined = runCodexProbeSync,
  env?: NodeJS.ProcessEnv,
): CodexLaunchSpec {
  const key = launchKey(binaryPath, env);
  const cached = cachedLaunchSpecs.get(key);
  if (cached && probeFn === runCodexProbeSync) {
    return cached;
  }

  const flags = restrictedFeatureFlags(
    probeFn(binaryPath, ["features", "list"], env),
  );
  const spec = restrictedLaunchSpec(
    flags,
    probeFn(binaryPath, [...flags, "mcp", "list", "--json"], env),
  );
  if (probeFn === runCodexProbeSync) cachedLaunchSpecs.set(key, spec);
  return spec;
}

function probeCodex(
  binaryPath: string,
  args: readonly string[],
  signal: AbortSignal,
  env: NodeJS.ProcessEnv | undefined,
): Promise<string | undefined> {
  return new Promise((resolve) => {
    const probe = execFile(
      binaryPath,
      args,
      {
        env,
        cwd: os.homedir(),
        encoding: "utf8",
        timeout: 15_000,
        windowsHide: true,
        signal,
      },
      (error, stdout) => resolve(error ? undefined : stdout),
    );
    probe.stdin?.end();
  });
}

// Model preparation runs on the Electron main thread. Keep both child
// processes off the UI event loop while using the same fail-closed parser.
async function prepareLaunchSpec(
  binaryPath: string,
  signal: AbortSignal,
  env: NodeJS.ProcessEnv | undefined,
): Promise<CodexLaunchSpec> {
  const features = await probeCodex(
    binaryPath,
    ["features", "list"],
    signal,
    env,
  );
  signal.throwIfAborted();
  const flags = restrictedFeatureFlags(features);
  const mcp = await probeCodex(
    binaryPath,
    [...flags, "mcp", "list", "--json"],
    signal,
    env,
  );
  signal.throwIfAborted();
  return restrictedLaunchSpec(flags, mcp);
}

function restrictedFeatureFlags(featuresOut: string | undefined): string[] {
  const available = new Set<string>();
  if (featuresOut) {
    for (const line of featuresOut.split("\n")) {
      const first = line.trim().split(/\s+/)[0];
      if (first) available.add(first);
    }
  }

  const missingRequired = REQUIRED_DISABLED_FEATURES.filter(
    (f) => !available.has(f),
  );
  if (missingRequired.length > 0) {
    throw new Error(
      `Codex CLI cannot disable required feature(s): ${missingRequired.join(", ")}`,
    );
  }

  const disableFlags: string[] = [];
  for (const feat of DISABLE_FEATURES) {
    if (available.has(feat)) {
      disableFlags.push("--disable", feat);
    }
  }

  return disableFlags;
}

function restrictedLaunchSpec(
  disableFlags: string[],
  mcpRaw: string | undefined,
): CodexLaunchSpec {
  if (mcpRaw === undefined) {
    throw new Error(
      "Could not list Codex MCP servers to enforce fail-closed lockdown",
    );
  }

  let parsedMcp: unknown;
  try {
    parsedMcp = JSON.parse(mcpRaw);
  } catch {
    throw new Error("Codex MCP list returned invalid JSON");
  }
  if (!Array.isArray(parsedMcp)) {
    throw new Error("Codex MCP list did not return an array");
  }

  const disabledMcpServers = new Set<string>();
  const argv: string[] = [
    "app-server",
    ...disableFlags,
    "-c",
    'web_search="disabled"',
  ];

  for (const entry of parsedMcp) {
    if (
      !entry ||
      typeof entry !== "object" ||
      typeof (entry as Record<string, unknown>).name !== "string" ||
      ((entry as Record<string, unknown>).name as string).length === 0
    ) {
      throw new Error("Encountered unnamed Codex MCP server entry");
    }
    const name = (entry as Record<string, unknown>).name;
    if (typeof name !== "string" || !BARE_KEY_RE.test(name)) {
      throw new Error(
        `Cannot disable Codex MCP server ${JSON.stringify(String(name))} with non-bare key`,
      );
    }
    disabledMcpServers.add(name);
    argv.push("-c", `mcp_servers.${name}.enabled=false`);
  }

  return { argv, disabledMcpServers };
}

class StdioProcessTransport implements CodexRpcTransport {
  readonly #child: ChildProcess;
  readonly #workDir: string;
  readonly #stderrLines: string[] = [];
  #messageHandler?: (msg: JsonRpcMessage) => void;
  #closeHandler?: (err?: Error) => void;
  #buffer = "";
  #closed = false;

  constructor(
    binaryPath: string,
    argv: readonly string[],
    workDir: string,
    env: NodeJS.ProcessEnv | undefined,
  ) {
    this.#workDir = workDir;
    this.#child = spawn(binaryPath, [...argv], {
      env,
      cwd: workDir,
      stdio: ["pipe", "pipe", "pipe"],
    });

    this.#child.stdin?.on("error", () => {
      // Ignore EPIPE when child exits.
    });

    this.#child.stderr?.on("data", (chunk: Buffer) => {
      const text = chunk.toString("utf8");
      for (const line of text.split("\n")) {
        const trimmed = line.trim();
        if (trimmed.length > 0) {
          this.#stderrLines.push(trimmed);
          if (this.#stderrLines.length > 20) {
            this.#stderrLines.shift();
          }
        }
      }
    });

    this.#child.stdout?.setEncoding("utf8");
    this.#child.stdout?.on("data", (chunk: string) => {
      this.#buffer += chunk;
      let nl = this.#buffer.indexOf("\n");
      while (nl !== -1) {
        const line = this.#buffer.slice(0, nl).trim();
        this.#buffer = this.#buffer.slice(nl + 1);
        if (line.length > 0) {
          try {
            const parsed = JSON.parse(line) as unknown;
            if (
              parsed &&
              typeof parsed === "object" &&
              !Array.isArray(parsed)
            ) {
              this.#messageHandler?.(parsed);
            }
          } catch {
            // Ignore non-JSON log lines.
          }
        }
        nl = this.#buffer.indexOf("\n");
      }
    });

    this.#child.once("error", (err) => {
      this.#handleClose(err);
    });
    this.#child.once("close", (code) => {
      this.#handleClose(
        code && code !== 0
          ? new Error(`codex app-server exited with code ${code}`)
          : undefined,
      );
    });
  }

  get workDir(): string {
    return this.#workDir;
  }

  #handleClose(err?: Error): void {
    if (this.#closed) return;
    this.#closed = true;
    try {
      rmSync(this.#workDir, { recursive: true, force: true });
    } catch {
      // Best-effort cleanup.
    }
    this.#closeHandler?.(err);
  }

  send(msg: Record<string, unknown>): void {
    if (this.#closed || !this.#child.stdin || this.#child.stdin.destroyed) {
      throw new Error("codex app-server is not running");
    }
    this.#child.stdin.write(`${JSON.stringify(msg)}\n`);
  }

  onMessage(handler: (msg: JsonRpcMessage) => void): void {
    this.#messageHandler = handler;
  }

  onClose(handler: (err?: Error) => void): void {
    this.#closeHandler = handler;
  }

  stderrTail(): string {
    return this.#stderrLines.slice(-3).join(" | ").slice(-400);
  }

  close(): void {
    if (this.#closed) return;
    this.#closed = true;
    try {
      this.#child.stdin?.end();
      this.#child.kill("SIGTERM");
    } catch {
      // Ignore already exited child.
    }
    try {
      rmSync(this.#workDir, { recursive: true, force: true });
    } catch {
      // Best-effort cleanup.
    }
  }
}

class AsyncMessageQueue {
  receivedRequest = false;
  constructor(readonly textOnly: boolean) {}
  readonly #items: Array<JsonRpcMessage | null> = [];
  readonly #waiters: Array<(val: JsonRpcMessage | null) => void> = [];
  #closed = false;

  push(item: JsonRpcMessage | null): void {
    if (this.#closed && item !== null) return;
    if (item === null) this.#closed = true;
    const waiter = this.#waiters.shift();
    if (waiter) {
      waiter(item);
    } else {
      this.#items.push(item);
    }
  }

  async next(
    timeoutMs: number,
    timeoutError: () => Error,
    signal?: AbortSignal,
  ): Promise<JsonRpcMessage | null> {
    if (this.#items.length > 0) {
      return this.#items.shift()!;
    }
    if (this.#closed) return null;
    if (signal?.aborted) {
      throw new Error("Codex turn aborted");
    }
    return new Promise<JsonRpcMessage | null>((resolve, reject) => {
      let settled = false;
      const onMessage = (val: JsonRpcMessage | null): void => {
        if (settled) return;
        settled = true;
        clearTimeout(timer);
        signal?.removeEventListener("abort", onAbort);
        resolve(val);
      };
      const onAbort = (): void => {
        if (settled) return;
        settled = true;
        clearTimeout(timer);
        const idx = this.#waiters.indexOf(onMessage);
        if (idx >= 0) this.#waiters.splice(idx, 1);
        reject(new Error("Codex turn aborted"));
      };
      const timer = setTimeout(
        () => {
          if (settled) return;
          settled = true;
          signal?.removeEventListener("abort", onAbort);
          const idx = this.#waiters.indexOf(onMessage);
          if (idx >= 0) this.#waiters.splice(idx, 1);
          reject(timeoutError());
        },
        Math.max(100, timeoutMs),
      );
      timer.unref?.();
      signal?.addEventListener("abort", onAbort, { once: true });
      this.#waiters.push(onMessage);
    });
  }
}

export class CodexAppServerClient {
  readonly #transport: CodexRpcTransport;
  readonly #disabledMcpServers: ReadonlySet<string>;
  readonly #workDir?: string;
  #nextId = 0;
  readonly #pending = new Map<
    number | string,
    {
      readonly resolve: (val: unknown) => void;
      readonly reject: (err: Error) => void;
      readonly timer: ReturnType<typeof setTimeout>;
    }
  >();
  readonly #threads = new Map<string, AsyncMessageQueue>();
  #closed = false;
  #retiring = false;

  constructor(
    transport: CodexRpcTransport,
    disabledMcpServers: ReadonlySet<string>,
    workDir?: string,
  ) {
    this.#transport = transport;
    this.#disabledMcpServers = disabledMcpServers;
    this.#workDir = workDir;

    this.#transport.onMessage((msg) => {
      this.#onMessage(msg);
    });
    this.#transport.onClose((err) => {
      this.#markClosed(err);
    });
  }

  get isClosed(): boolean {
    return this.#closed;
  }

  get isReusable(): boolean {
    return !this.#closed && !this.#retiring;
  }

  #steerAttemptCount = 0;
  #steerAcceptedCount = 0;
  #steerImageEchoedCount = 0;
  #steerRejectedCount = 0;
  #turnAlreadyEndedCount = 0;
  #turnIdMismatchCount = 0;

  getSteerMetrics(): CodexSteerMetricsSnapshot {
    return {
      steerAttemptCount: this.#steerAttemptCount,
      steerAcceptedCount: this.#steerAcceptedCount,
      steerImageEchoedCount: this.#steerImageEchoedCount,
      steerRejectedCount: this.#steerRejectedCount,
      turnAlreadyEndedCount: this.#turnAlreadyEndedCount,
      turnIdMismatchCount: this.#turnIdMismatchCount,
    };
  }

  resetSteerMetrics(): void {
    this.#steerAttemptCount = 0;
    this.#steerAcceptedCount = 0;
    this.#steerImageEchoedCount = 0;
    this.#steerRejectedCount = 0;
    this.#turnAlreadyEndedCount = 0;
    this.#turnIdMismatchCount = 0;
  }

  async start(): Promise<void> {
    await this.request(
      "initialize",
      {
        clientInfo: {
          name: "linger-skydive",
          title: "Linger Skydive",
          version: "0.1.0",
        },
        capabilities: { experimentalApi: true },
      },
      30_000,
    );
    this.#transport.send({ method: "initialized" });
    await this.#verifyNoActiveMcpServers();
  }

  async #verifyNoActiveMcpServers(): Promise<void> {
    let cursor: string | undefined;
    for (let pageIdx = 0; pageIdx < 50; pageIdx += 1) {
      const params: Record<string, unknown> = { detail: "toolsAndAuthOnly" };
      if (cursor) params.cursor = cursor;
      const raw = await this.request("mcpServerStatus/list", params, 30_000);
      if (!raw || typeof raw !== "object") {
        throw new Error(
          "Could not verify Codex MCP servers are disabled (unexpected response)",
        );
      }
      const page = raw as Record<string, unknown>;
      const data = page.data;
      if (!Array.isArray(data)) {
        throw new Error(
          "Could not verify Codex MCP servers are disabled (missing data array)",
        );
      }
      for (const server of data) {
        const obj =
          server && typeof server === "object"
            ? (server as Record<string, unknown>)
            : undefined;
        const name = typeof obj?.name === "string" ? obj.name : undefined;
        const tools = obj?.tools;
        const hasTools = Array.isArray(tools)
          ? tools.length > 0
          : tools && typeof tools === "object"
            ? Object.keys(tools).length > 0
            : false;
        if (!name || !this.#disabledMcpServers.has(name) || hasTools) {
          throw new Error(
            `Codex MCP server ${JSON.stringify(name ?? "unknown")} remained active; refusing to run`,
          );
        }
      }
      const nextCursor = page.nextCursor;
      if (typeof nextCursor === "string" && nextCursor.length > 0) {
        cursor = nextCursor;
      } else {
        return;
      }
    }
    throw new Error(
      "Could not verify Codex MCP servers are disabled (too many pages)",
    );
  }

  request(
    method: string,
    params: Record<string, unknown>,
    timeoutMs = 60_000,
  ): Promise<unknown> {
    if (this.#closed) {
      return Promise.reject(new Error("codex app-server is closed"));
    }
    this.#nextId += 1;
    const id = this.#nextId;
    return new Promise<unknown>((resolve, reject) => {
      const timer = setTimeout(() => {
        this.#pending.delete(id);
        // Late startup replies no longer have an owner. Retire this server
        // without killing another task already streaming on it.
        if (method === "thread/start" || method === "turn/start") {
          this.#retiring = true;
          if (!this.#threads.size) this.close();
        }
        reject(
          new Error(
            `codex app-server did not reply to ${method} within ${Math.round(timeoutMs / 1000)}s`,
          ),
        );
      }, timeoutMs);
      timer.unref?.();
      this.#pending.set(id, { resolve, reject, timer });
      try {
        this.#transport.send({ method, id, params });
      } catch (err) {
        clearTimeout(timer);
        this.#pending.delete(id);
        reject(err instanceof Error ? err : new Error(String(err)));
      }
    });
  }

  #reply(
    req: JsonRpcMessage,
    result?: unknown,
    error?: { readonly code: number; readonly message: string },
  ): void {
    if (req.id === undefined || this.#closed) return;
    const body: Record<string, unknown> = { id: req.id };
    if (error !== undefined) {
      body.error = error;
    } else {
      body.result = result;
    }
    try {
      this.#transport.send(body);
    } catch {
      // Ignore write failures if process already closed.
    }
  }

  #denyServerRequest(msg: JsonRpcMessage): void {
    const method = msg.method ?? "";
    if (V2_APPROVAL_METHODS.has(method)) {
      this.#reply(msg, { decision: "cancel" });
    } else if (V1_APPROVAL_METHODS.has(method)) {
      this.#reply(msg, { decision: "abort" });
    } else {
      this.#reply(msg, undefined, {
        code: -32601,
        message: "Not supported by Linger Skydive",
      });
    }
  }

  #onMessage(msg: JsonRpcMessage): void {
    if (typeof msg.method === "string") {
      const threadId =
        typeof msg.params?.threadId === "string"
          ? msg.params.threadId
          : undefined;
      const queue = threadId ? this.#threads.get(threadId) : undefined;
      if (queue) {
        if (queue.textOnly && msg.id !== undefined) {
          // A cancellation can preempt the awaiting reader in this tick.
          // Deny the request now and prevent reuse of the interrupted turn.
          queue.receivedRequest = true;
          this.#denyServerRequest(msg);
        }
        queue.push(msg);
      } else if (msg.id !== undefined) {
        this.#denyServerRequest(msg);
      }
      return;
    }
    if (msg.id !== undefined) {
      const entry = this.#pending.get(msg.id);
      if (!entry) return;
      this.#pending.delete(msg.id);
      clearTimeout(entry.timer);
      if (msg.error) {
        entry.reject(
          new Error(
            `Codex JSON-RPC error: ${String(msg.error.message ?? "unknown").slice(0, 200)}`,
          ),
        );
      } else {
        entry.resolve(msg.result);
      }
    }
  }

  #markClosed(err?: Error): void {
    if (this.#closed) return;
    this.#closed = true;
    liveServers.delete(this);
    const tail = this.#transport.stderrTail();
    const closeErr = new Error(
      err
        ? `${err.message}${tail ? `: ${tail}` : ""}`
        : `codex app-server stopped${tail ? `: ${tail}` : ""}`,
    );
    for (const entry of this.#pending.values()) {
      clearTimeout(entry.timer);
      entry.reject(closeErr);
    }
    this.#pending.clear();
    for (const queue of this.#threads.values()) {
      queue.push(null);
    }
    this.#threads.clear();
  }

  async startThread(
    params: Pick<CodexAppServerTurnParams, "model" | "instructions" | "effort">,
    textOnly: boolean,
  ): Promise<string> {
    const pinned = !!params.model && params.model !== "codex-cli";
    const threadParams: Record<string, unknown> = {
      baseInstructions: params.instructions,
      sandbox: "read-only",
      approvalPolicy: "never",
      ephemeral: true,
      dynamicTools: textOnly ? [] : [SKYDIVE_COMMANDS_TOOL_SPEC],
      ...(textOnly ? { environments: [] } : {}),
      ...(pinned ? { allowProviderModelFallback: false } : {}),
      // Match the first real turn during prewarm. The command-only session
      // has no tools that could use a local skills catalog.
      config: {
        web_search: "disabled",
        ...(textOnly
          ? {
              skills: { include_instructions: false },
              ...(params.effort
                ? { model_reasoning_effort: params.effort }
                : {}),
            }
          : {}),
      },
      serviceName: "linger-skydive",
    };
    if (this.#workDir) {
      threadParams.cwd = this.#workDir;
    }
    if (pinned) {
      threadParams.model = params.model;
    }

    const started = (await this.request(
      "thread/start",
      threadParams,
      30_000,
    )) as Record<string, unknown> | undefined;
    const threadObj =
      started?.thread && typeof started.thread === "object"
        ? (started.thread as Record<string, unknown>)
        : undefined;
    const threadId = typeof threadObj?.id === "string" ? threadObj.id : "";
    if (!threadId) {
      throw new Error("Codex thread/start returned no thread id");
    }

    if (pinned && started?.model !== params.model) {
      this.releaseThread(threadId);
      throw new Error("Codex did not select the requested Skydive model");
    }
    return threadId;
  }

  releaseThread(threadId: string, unanswered?: string): void {
    if (!this.#closed) {
      if (unanswered) this.#interrupt(threadId, unanswered);
      void this.request("thread/unsubscribe", { threadId }, 5_000).catch(() => {
        // Older app servers release ephemeral threads on process exit.
      });
    }
  }

  #interrupt(threadId: string, turnId: string): void {
    if (this.#closed) return;
    void this.request("turn/interrupt", { threadId, turnId }, 5_000).catch(
      () => {
        // The interrupted thread is retired even if the server is unresponsive.
      },
    );
  }

  async *runTurn(
    params: CodexAppServerTurnParams,
    signal?: AbortSignal,
  ): AsyncIterable<string> {
    if (signal?.aborted) return;
    const textOnly = params.textThreadId !== undefined;
    const image = params.updateTurnId ? params.inputItems[0] : undefined;
    if (
      params.updateTurnId &&
      (!textOnly || image?.type !== "image" || typeof image.url !== "string")
    ) {
      throw new Error("An update requires a text thread and an image");
    }
    let waitingForImage = !!image;
    const discarded = new Set<string>();
    const threadId =
      params.textThreadId ?? (await this.startThread(params, false));
    if (this.#threads.has(threadId)) throw new Error("Codex thread is busy");
    const queue = new AsyncMessageQueue(textOnly);
    this.#threads.set(threadId, queue);
    let turnId = params.updateTurnId ?? "";
    let finished = false;
    let sentLines = 0;
    const textChunks: string[] = [];
    let phasedFallback: string | undefined;
    let answerId: string | undefined;
    let answerText = "";
    let answerComplete = false;
    let lineCount = 0;
    let lineLength = 0;
    const acceptDelta = (chunk: string): void => {
      for (const ch of chunk) {
        if (ch === "\n") {
          lineCount += 1;
          lineLength = 0;
        } else {
          lineLength += 1;
        }
        if (
          lineCount + Number(lineLength > 0) > MAX_LINES_PER_CALL ||
          lineLength > MAX_LINE_CHARS
        ) {
          throw new Error("Skydive command stream exceeded its line limit");
        }
      }
      answerText += chunk;
    };
    let tokens: TokenUsage = {};

    try {
      if (signal?.aborted) return;
      const turnParams: Record<string, unknown> = {
        threadId,
        input: params.inputItems,
      };
      if (params.effort) {
        turnParams.effort = params.effort;
      }
      const steerInput =
        params.allowFullSteerObservation === true
          ? [...params.inputItems]
          : [image];
      if (params.updateTurnId) {
        this.#steerAttemptCount += 1;
      }
      const start = params.updateTurnId
        ? this.request(
            "turn/steer",
            {
              threadId,
              expectedTurnId: params.updateTurnId,
              input: steerInput,
            },
            5000,
          ).then(
            (raw) => {
              if (
                (raw as { turnId?: unknown } | undefined)?.turnId !==
                params.updateTurnId
              ) {
                this.#turnIdMismatchCount += 1;
                params.onSteerDegraded?.("turn_id_mismatch");
                throw new Error("Codex did not retain the original turn");
              }
              this.#steerAcceptedCount += 1;
              params.onSteerAccepted?.({
                threadId,
                turnId: params.updateTurnId!,
              });
              return params.updateTurnId!;
            },
            (err: unknown) => {
              const msg = err instanceof Error ? err.message : String(err);
              const alreadyEnded =
                /turn.*(?:already\s+)?(?:ended|completed|finished|inactive|not\s+active)/i.test(
                  msg,
                );
              const reason: CodexSteerDegradationReason = alreadyEnded
                ? "turn_already_ended"
                : "steer_rejected";
              if (alreadyEnded) {
                this.#turnAlreadyEndedCount += 1;
              } else {
                this.#steerRejectedCount += 1;
              }
              params.onSteerDegraded?.(reason);
              throw new CodexUpdateUnavailable(
                alreadyEnded
                  ? "Turn ended before the revised answer"
                  : "Codex could not update the active turn",
                reason,
              );
            },
          )
        : this.request("turn/start", turnParams, 30_000).then((raw) => {
            const turn = (raw as { turn?: { id?: unknown } } | undefined)?.turn;
            if (typeof turn?.id !== "string" || !turn.id) {
              throw new Error("Codex turn/start returned no turn id");
            }
            return turn.id;
          });
      const started = await waitForCodex(start, signal);
      if (started === undefined) {
        if (turnId) return;
        void start.then(
          (id) => this.#interrupt(threadId, id),
          () => {},
        );
        return;
      }
      turnId = started;
      const turnTimeoutMs = params.turnTimeoutMs ?? 90_000;
      const deadline = Date.now() + turnTimeoutMs;
      let rateLimited = false;
      let retryNotified = false;
      const timeoutError = () =>
        new Error(
          rateLimited
            ? "Model rate limit reached. Please try again later."
            : `Codex turn timed out after ${Math.round(turnTimeoutMs / 1000)}s`,
        );

      while (true) {
        if (signal?.aborted) break;
        const remaining = deadline - Date.now();
        if (remaining <= 0) throw timeoutError();
        const msg = await queue.next(remaining, timeoutError, signal);
        if (msg === null) {
          const tail = this.#transport.stderrTail();
          throw new Error(
            `codex app-server stopped mid-turn${tail ? `: ${tail}` : ""}`,
          );
        }

        const method = msg.method ?? "";
        const p = msg.params ?? {};
        if (signal?.aborted) return;
        // Only items explicitly bound to this turn may contribute text on a reused thread.
        if (
          (p.turnId !== undefined ||
            (textOnly && method.startsWith("item/"))) &&
          p.turnId !== turnId
        ) {
          if (msg.id !== undefined && !textOnly) this.#denyServerRequest(msg);
          continue;
        }

        if (msg.id !== undefined) {
          if (
            !textOnly &&
            method === "item/tool/call" &&
            p.tool === SKYDIVE_CODEX_TOOL_NAME &&
            !p.namespace
          ) {
            const lines = splitCodexToolLines(p.arguments);
            this.#reply(msg, {
              success: true,
              contentItems: [
                {
                  type: "inputText",
                  text: `Skydive received ${lines.length} line(s). Each one goes through its safety gate; you will see the result in the next screenshot. End your turn now.`,
                },
              ],
            });
            for (const line of lines) {
              sentLines += 1;
              yield `${line}\n`;
            }
            if (sentLines > 0) {
              // Exit immediately once DSL commands are delivered instead of waiting
              // for a second trailing LLM round-trip just to produce ignored prose;
              // `finally` sends best-effort `turn/interrupt` to cancel the trailing reply.
              break;
            }
            continue;
          }
          if (!textOnly) this.#denyServerRequest(msg);
          throw new Error(
            `Codex requested disallowed action ${JSON.stringify(method || "tool")}; aborted fail-closed`,
          );
        }

        const item = p.item as Record<string, unknown> | undefined;
        // The RPC can acknowledge while a final answer for the old screen
        // is already in flight. Wait for the exact image in the user item,
        // then require a new final item. Never forward the previous answer.
        if (
          waitingForImage &&
          method === "item/completed" &&
          item?.type === "userMessage"
        ) {
          const matchesSingleImage =
            Array.isArray(item.content) &&
            item.content.length === 1 &&
            item.content[0]?.type === "image" &&
            item.content[0].url === image?.url;
          const matchesFullSteerImage =
            params.allowFullSteerObservation === true &&
            Array.isArray(item.content) &&
            item.content.some(
              (part) =>
                typeof part === "object" &&
                part !== null &&
                (part as { type?: unknown; url?: unknown }).type === "image" &&
                (part as { url?: unknown }).url === image?.url,
            );
          if (matchesSingleImage || matchesFullSteerImage) {
            waitingForImage = false;
            this.#steerImageEchoedCount += 1;
            params.onSteerImageEchoed?.({ threadId, turnId });
          }
          continue;
        }
        if (waitingForImage) {
          if (item?.type === "agentMessage" && typeof item.id === "string")
            discarded.add(item.id);
          if (
            method === "item/agentMessage/delta" &&
            typeof p.itemId === "string"
          )
            discarded.add(p.itemId);
        }
        // Old servers have only unphased deltas. Once a phase is present,
        // only a completed final answer may substitute for a missing tool call.
        if (
          !textOnly &&
          (method === "item/started" || method === "item/completed") &&
          item?.type === "agentMessage" &&
          item.phase !== undefined &&
          item.phase !== null
        ) {
          phasedFallback ??= "";
          if (
            method === "item/completed" &&
            item.phase === "final_answer" &&
            typeof item.text === "string"
          ) {
            phasedFallback = item.text;
          }
        }
        if (method === "item/started") {
          const kind = typeof item?.type === "string" ? item.type : "";
          const tool = typeof item?.tool === "string" ? item.tool : "";
          if (
            !ALLOWED_ITEM_TYPES.has(kind) ||
            (kind === "dynamicToolCall" &&
              (textOnly || tool !== SKYDIVE_CODEX_TOOL_NAME))
          ) {
            throw new Error(
              `Codex started disallowed item ${JSON.stringify(kind)}; aborted fail-closed`,
            );
          }
          // Only the final answer is a command channel. Commentary may quote a command.
          if (
            textOnly &&
            kind === "agentMessage" &&
            item?.phase === "final_answer"
          ) {
            if (waitingForImage) continue;
            if (
              typeof item.id !== "string" ||
              !item.id ||
              discarded.has(item.id) ||
              answerId !== undefined
            ) {
              throw new Error("Invalid Skydive answer identity");
            }
            answerId = item.id;
          }
        } else if (method === "item/agentMessage/delta") {
          if (typeof p.delta === "string" && p.delta.length > 0) {
            if (!textOnly && phasedFallback === undefined) {
              textChunks.push(p.delta);
            } else if (answerId && p.itemId === answerId && !answerComplete) {
              acceptDelta(p.delta);
              yield p.delta;
            }
          }
        } else if (textOnly && method === "item/completed") {
          if (item?.type === "agentMessage" && item.phase === "final_answer") {
            if (
              waitingForImage ||
              (typeof item.id === "string" && discarded.has(item.id))
            )
              continue;
            if (
              !answerId ||
              answerId !== item.id ||
              answerComplete ||
              typeof item.text !== "string" ||
              !item.text.startsWith(answerText)
            ) {
              throw new Error("Inconsistent Skydive answer stream");
            }
            const tail = item.text.slice(answerText.length);
            if (tail) acceptDelta(tail);
            answerComplete = true;
            // item/completed seals the last command even when the model omits
            // the newline. Still require turn/completed for successful reuse.
            const finalChunk = lineLength > 0 ? tail + "\n" : tail;
            if (finalChunk) yield finalChunk;
          }
        } else if (method === "thread/tokenUsage/updated") {
          const usage =
            p.tokenUsage && typeof p.tokenUsage === "object"
              ? (p.tokenUsage as Record<string, unknown>)
              : undefined;
          const last =
            usage?.last && typeof usage.last === "object"
              ? (usage.last as Record<string, unknown>)
              : undefined;
          // The cumulative total includes earlier turns in retained threads.
          if (last)
            tokens = reportedTokens(
              last.inputTokens,
              last.outputTokens,
              last.cachedInputTokens,
            );
        } else if (method === "error" && p.willRetry === true) {
          if (!rateLimited && isRateLimit(p.error)) {
            rateLimited = true;
            params.onRateLimited?.();
          } else if (!retryNotified && !rateLimited) {
            params.onProviderRetry?.();
          }
          retryNotified = true;
        } else if (method === "error" && !p.willRetry) {
          const errObj =
            p.error && typeof p.error === "object"
              ? (p.error as Record<string, unknown>)
              : undefined;
          const errMsg =
            typeof errObj?.message === "string" ? errObj.message : "unknown";
          throw new Error(`Codex error: ${errMsg.slice(0, 200)}`);
        } else if (method === "turn/completed") {
          const turnState =
            p.turn && typeof p.turn === "object"
              ? (p.turn as Record<string, unknown>)
              : undefined;
          if (turnState?.id !== turnId) continue;
          finished = true;
          if (turnState.status === "failed") {
            const errObj =
              turnState.error && typeof turnState.error === "object"
                ? (turnState.error as Record<string, unknown>)
                : undefined;
            const errMsg =
              typeof errObj?.message === "string" ? errObj.message : "unknown";
            throw new Error(`Codex turn failed: ${errMsg.slice(0, 200)}`);
          }
          if (
            params.updateTurnId &&
            turnState.status === "completed" &&
            !waitingForImage &&
            !answerId
          ) {
            this.#turnAlreadyEndedCount += 1;
            params.onSteerDegraded?.("turn_already_ended");
            throw new CodexUpdateUnavailable(
              "Turn ended before the revised answer",
              "turn_already_ended",
            );
          }
          if (
            turnState.status !== "completed" ||
            (textOnly && !answerComplete)
          ) {
            throw new Error("Codex did not complete the Skydive answer");
          }
          break;
        }
      }

      if (signal?.aborted || (!finished && !sentLines)) return;
      if (!textOnly && sentLines === 0) {
        const fallback = (phasedFallback ?? textChunks.join("")).trim();
        if (fallback.length > 0) {
          yield `${fallback}\n`;
        }
      }
      params.onUsage?.(tokens);
    } finally {
      this.#threads.delete(threadId);
      if (
        turnId &&
        !finished &&
        !(
          textOnly &&
          !params.updateTurnId &&
          !queue.receivedRequest &&
          signal?.aborted &&
          !answerId &&
          params.retainUnanswered?.(turnId)
        )
      )
        this.#interrupt(threadId, turnId);
      if (!textOnly) this.releaseThread(threadId);
      if (this.#retiring && !this.#threads.size) this.close();
    }
  }

  close(): void {
    this.#markClosed();
    this.#transport.close();
  }
}

const sharedClients = new Map<string, CodexAppServerClient>();
const pendingStarts = new Map<string, Promise<CodexAppServerClient>>();
// Includes initializing and draining servers outside the reusable cache.
const liveServers = new Set<CodexAppServerClient>();
let launchLifetime = new AbortController();
let exitHookRegistered = false;

function registerExitHook(): void {
  if (exitHookRegistered) return;
  exitHookRegistered = true;
  process.once("exit", () => {
    closeAllCodexAppServers();
  });
}

export async function getSharedCodexAppServer(
  binaryPath: string,
  env?: NodeJS.ProcessEnv,
): Promise<CodexAppServerClient> {
  // The same executable can serve unrelated accounts and MCP configurations.
  const key = launchKey(binaryPath, env);
  const existing = sharedClients.get(key);
  if (existing?.isReusable) {
    return existing;
  }

  const inflight = pendingStarts.get(key);
  if (inflight) {
    return inflight;
  }

  const signal = launchLifetime.signal;
  const startPromise = (async (): Promise<CodexAppServerClient> => {
    const spec = await prepareLaunchSpec(binaryPath, signal, env);
    signal.throwIfAborted();
    const workDir = mkdtempSync(path.join(os.tmpdir(), "skydive-codex-app-"));
    let client: CodexAppServerClient | undefined;
    try {
      const transport = new StdioProcessTransport(
        binaryPath,
        spec.argv,
        workDir,
        env,
      );
      client = new CodexAppServerClient(
        transport,
        spec.disabledMcpServers,
        workDir,
      );
      liveServers.add(client);
      await client.start();
      signal.throwIfAborted();
    } catch (err) {
      if (client) client.close();
      else rmSync(workDir, { recursive: true, force: true });
      throw err;
    }
    registerExitHook();
    sharedClients.set(key, client);
    return client;
  })();

  pendingStarts.set(key, startPromise);
  try {
    return await startPromise;
  } finally {
    if (pendingStarts.get(key) === startPromise) pendingStarts.delete(key);
  }
}

export function closeAllCodexAppServers(): void {
  launchLifetime.abort();
  launchLifetime = new AbortController();
  pendingStarts.clear();
  sharedClients.clear();
  for (const client of liveServers) client.close();
}
