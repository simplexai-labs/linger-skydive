import { execFileSync, spawn, type ChildProcess } from "node:child_process";
import { mkdtempSync, rmSync } from "node:fs";
import os from "node:os";
import path from "node:path";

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

export interface CodexAppServerTurnParams {
  readonly instructions: string;
  readonly inputItems: readonly Record<string, unknown>[];
  readonly model?: string;
  readonly effort?: string;
  readonly turnTimeoutMs?: number;
  readonly onUsage?: (usage: {
    readonly inputTokens?: number;
    readonly outputTokens?: number;
  }) => void;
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

function runCodexProbeSync(
  binaryPath: string,
  args: readonly string[],
): string | undefined {
  try {
    return execFileSync(binaryPath, [...args], {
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
  ) => string | undefined = runCodexProbeSync,
): CodexLaunchSpec {
  const cached = cachedLaunchSpecs.get(binaryPath);
  if (cached && probeFn === runCodexProbeSync) {
    return cached;
  }

  const featuresOut = probeFn(binaryPath, ["features", "list"]);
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

  const mcpRaw = probeFn(binaryPath, [
    ...disableFlags,
    "mcp",
    "list",
    "--json",
  ]);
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

  const spec: CodexLaunchSpec = { argv, disabledMcpServers };
  if (probeFn === runCodexProbeSync) {
    cachedLaunchSpecs.set(binaryPath, spec);
  }
  return spec;
}

class StdioProcessTransport implements CodexRpcTransport {
  readonly #child: ChildProcess;
  readonly #workDir: string;
  readonly #stderrLines: string[] = [];
  #messageHandler?: (msg: JsonRpcMessage) => void;
  #closeHandler?: (err?: Error) => void;
  #buffer = "";
  #closed = false;

  constructor(binaryPath: string, argv: readonly string[], workDir: string) {
    this.#workDir = workDir;
    this.#child = spawn(binaryPath, [...argv], {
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

    this.#child.stdout?.on("data", (chunk: Buffer) => {
      this.#buffer += chunk.toString("utf8");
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
          reject(
            new Error(
              `Codex turn timed out after ${Math.round(timeoutMs / 1000)}s`,
            ),
          );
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

  async start(): Promise<void> {
    await this.request(
      "initialize",
      {
        clientInfo: {
          name: "open-skydive",
          title: "Open Skydive",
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
        message: "Not supported by Open Skydive",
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

  async *runTurn(
    params: CodexAppServerTurnParams,
    signal?: AbortSignal,
  ): AsyncIterable<string> {
    if (signal?.aborted) return;

    const threadParams: Record<string, unknown> = {
      baseInstructions: params.instructions,
      sandbox: "read-only",
      approvalPolicy: "never",
      ephemeral: true,
      dynamicTools: [SKYDIVE_COMMANDS_TOOL_SPEC],
      config: { web_search: "disabled" },
      serviceName: "open-skydive",
    };
    if (this.#workDir) {
      threadParams.cwd = this.#workDir;
    }
    if (params.model && params.model !== "codex-cli") {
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

    const queue = new AsyncMessageQueue();
    this.#threads.set(threadId, queue);
    let turnId = "";
    let finished = false;
    let sentLines = 0;
    const textChunks: string[] = [];
    let inputTokens: number | undefined;
    let outputTokens: number | undefined;

    try {
      const turnParams: Record<string, unknown> = {
        threadId,
        input: params.inputItems,
      };
      if (params.effort) {
        turnParams.effort = params.effort;
      }
      const turnRes = (await this.request("turn/start", turnParams, 30_000)) as
        | Record<string, unknown>
        | undefined;
      const turnObj =
        turnRes?.turn && typeof turnRes.turn === "object"
          ? (turnRes.turn as Record<string, unknown>)
          : undefined;
      turnId = typeof turnObj?.id === "string" ? turnObj.id : "";

      const turnTimeoutMs = params.turnTimeoutMs ?? 90_000;
      const deadline = Date.now() + turnTimeoutMs;

      while (true) {
        if (signal?.aborted) break;
        const remaining = deadline - Date.now();
        if (remaining <= 0) {
          throw new Error(
            `Codex turn exceeded ${Math.round(turnTimeoutMs / 1000)}s timeout`,
          );
        }
        const msg = await queue.next(remaining, signal);
        if (msg === null) {
          const tail = this.#transport.stderrTail();
          throw new Error(
            `codex app-server stopped mid-turn${tail ? `: ${tail}` : ""}`,
          );
        }

        const method = msg.method ?? "";
        const p = msg.params ?? {};

        if (msg.id !== undefined) {
          if (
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
          this.#denyServerRequest(msg);
          throw new Error(
            `Codex requested disallowed action ${JSON.stringify(method || "tool")}; aborted fail-closed`,
          );
        }

        if (method === "item/started") {
          const item =
            p.item && typeof p.item === "object"
              ? (p.item as Record<string, unknown>)
              : undefined;
          const kind = typeof item?.type === "string" ? item.type : "";
          const tool = typeof item?.tool === "string" ? item.tool : "";
          if (
            !ALLOWED_ITEM_TYPES.has(kind) ||
            (kind === "dynamicToolCall" && tool !== SKYDIVE_CODEX_TOOL_NAME)
          ) {
            throw new Error(
              `Codex started disallowed item ${JSON.stringify(kind)}; aborted fail-closed`,
            );
          }
        } else if (method === "item/agentMessage/delta") {
          if (typeof p.delta === "string" && p.delta.length > 0) {
            textChunks.push(p.delta);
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
          if (typeof last?.inputTokens === "number") {
            inputTokens = last.inputTokens;
          }
          if (typeof last?.outputTokens === "number") {
            outputTokens = last.outputTokens;
          }
        } else if (method === "error" && !p.willRetry) {
          const errObj =
            p.error && typeof p.error === "object"
              ? (p.error as Record<string, unknown>)
              : undefined;
          const errMsg =
            typeof errObj?.message === "string" ? errObj.message : "unknown";
          throw new Error(`Codex error: ${errMsg.slice(0, 200)}`);
        } else if (method === "turn/completed") {
          finished = true;
          const turnState =
            p.turn && typeof p.turn === "object"
              ? (p.turn as Record<string, unknown>)
              : undefined;
          if (turnState?.status === "failed") {
            const errObj =
              turnState.error && typeof turnState.error === "object"
                ? (turnState.error as Record<string, unknown>)
                : undefined;
            const errMsg =
              typeof errObj?.message === "string" ? errObj.message : "unknown";
            throw new Error(`Codex turn failed: ${errMsg.slice(0, 200)}`);
          }
          break;
        }
      }

      if (sentLines === 0) {
        const fallback = textChunks.join("").trim();
        if (fallback.length > 0) {
          yield `${fallback}\n`;
        }
      }
      params.onUsage?.({ inputTokens, outputTokens });
    } finally {
      this.#threads.delete(threadId);
      if (turnId && !finished && !this.#closed) {
        void this.request("turn/interrupt", { threadId, turnId }, 5_000).catch(
          () => {
            // Best-effort interrupt.
          },
        );
      }
    }
  }

  close(): void {
    this.#markClosed();
    this.#transport.close();
  }
}

const sharedClients = new Map<string, CodexAppServerClient>();
const pendingStarts = new Map<string, Promise<CodexAppServerClient>>();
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
): Promise<CodexAppServerClient> {
  const existing = sharedClients.get(binaryPath);
  if (existing && !existing.isClosed) {
    return existing;
  }

  const inflight = pendingStarts.get(binaryPath);
  if (inflight) {
    return inflight;
  }

  const startPromise = (async (): Promise<CodexAppServerClient> => {
    const spec = resolveCodexAppServerLaunchSpec(binaryPath);
    const workDir = mkdtempSync(path.join(os.tmpdir(), "skydive-codex-app-"));
    const transport = new StdioProcessTransport(binaryPath, spec.argv, workDir);
    const client = new CodexAppServerClient(
      transport,
      spec.disabledMcpServers,
      workDir,
    );
    try {
      await client.start();
    } catch (err) {
      client.close();
      throw err;
    }
    registerExitHook();
    sharedClients.set(binaryPath, client);
    return client;
  })();

  pendingStarts.set(binaryPath, startPromise);
  try {
    return await startPromise;
  } finally {
    pendingStarts.delete(binaryPath);
  }
}

export function closeAllCodexAppServers(): void {
  for (const [key, client] of sharedClients.entries()) {
    sharedClients.delete(key);
    client.close();
  }
}
