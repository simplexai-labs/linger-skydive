import { existsSync } from "node:fs";
import { spawn, type ChildProcess } from "node:child_process";
import { resolve } from "node:path";
import type { Readable, Writable } from "node:stream";
import {
  LiveSkydiveHost,
  StdioCompanionTransport,
  createSafeBashRunner,
  type LiveShellRunner,
  type SkydiveCoordinateSpace,
  type SkydiveMode,
} from "@linger-skydive/core";
import { parseServeOptions, serveSettings, serveStorage } from "./commands.js";

const MCP_PROTOCOL_VERSION = "2024-11-05";

export interface JsonRpcRequest {
  readonly jsonrpc?: string;
  readonly id?: string | number | null;
  readonly method: string;
  readonly params?: Record<string, unknown>;
}

export interface JsonRpcResponse {
  readonly jsonrpc: "2.0";
  readonly id: string | number | null;
  readonly result?: unknown;
  readonly error?: {
    readonly code: number;
    readonly message: string;
    readonly data?: unknown;
  };
}

export interface McpToolDefinition {
  readonly name: string;
  readonly description: string;
  readonly inputSchema: Record<string, unknown>;
}

export const SKYDIVE_MCP_TOOLS: readonly McpToolDefinition[] = [
  {
    name: "computer_screenshot",
    description:
      "Capture a privacy-redacted desktop screenshot (or 4K ROI crop) from Linger-Skydive, including active window and accessibility metadata.",
    inputSchema: {
      type: "object",
      properties: {
        roi: {
          type: "array",
          description:
            "Optional [x, y, width, height] crop rectangle in the active coordinate space (0..1000 norm1000 by default) for 1:1 4K fine-control inspection.",
          items: { type: "number" },
          minItems: 4,
          maxItems: 4,
        },
        coordinate_space: {
          type: "string",
          enum: ["norm1000", "pixels"],
          description:
            "Coordinate space for optional roi rectangle (defaults to norm1000).",
        },
      },
      additionalProperties: false,
    },
  },
  {
    name: "computer_action",
    description:
      'Execute a validated Skydive desktop action or overlay annotation (`click X Y`, `double_click X Y`, `right_click X Y`, `move X Y`, `drag X1 Y1 X2 Y2`, `scroll X Y DX DY`, `type "text"`, `press "ctrl+s"`, `wait 500`, `circle X Y R cyan`, `pen X1 Y1 X2 Y2`, `marker X1 Y1 X2 Y2`, `label X Y "text"`, `clear`), or run a multi-step natural-language `goal` through SafetyGate.',
    inputSchema: {
      type: "object",
      properties: {
        command: {
          type: "string",
          description:
            "Single Skydive DSL line using norm1000 coordinates (0..1000), e.g. `click 520 340` or `circle 500 500 80`.",
        },
        goal: {
          type: "string",
          description:
            "Optional multi-step natural-language desktop goal to run via the Fast+Slow VLM loop when `command` is omitted.",
        },
      },
      additionalProperties: false,
    },
  },
  {
    name: "computer_open",
    description:
      "Launch or focus an installed desktop application by display name (e.g. `Calculator`, `Notepad`, `Paint`, `Safari`, `Google Chrome`) or open an `http(s)://` URL.",
    inputSchema: {
      type: "object",
      properties: {
        target: {
          type: "string",
          description: "Application display name or https:// URL to open.",
        },
      },
      required: ["target"],
      additionalProperties: false,
    },
  },
  {
    name: "computer_recall",
    description:
      "Search Linger-Skydive's AES-256-GCM encrypted cross-application timeline (`< 10ms`) by keyword, time window (`14:00-15:00`, `today`, `yesterday`), or request an `overview`.",
    inputSchema: {
      type: "object",
      properties: {
        query: {
          type: "string",
          description:
            "Keyword (e.g. `exchange rate`), time window (`14:00-14:30`, `today`), or `overview`.",
        },
        include_frames: {
          type: "boolean",
          description:
            "When true, decrypts and attaches up to 6 matched keyframe JPEG thumbnails.",
        },
        max_frames: {
          type: "number",
          description: "Maximum keyframes to return (1..6, default 3).",
        },
      },
      required: ["query"],
      additionalProperties: false,
    },
  },
  {
    name: "computer_delegate",
    description:
      "Run a bounded, non-GUI background shell/CLI probe via Linger-Skydive's Heredoc-safe runner (`createSafeBashRunner`) without stealing foreground window focus.",
    inputSchema: {
      type: "object",
      properties: {
        script: {
          type: "string",
          description:
            "POSIX/PowerShell command or script to run in the background.",
        },
        timeout_ms: {
          type: "number",
          description:
            "Execution timeout in milliseconds (500..30000, default 10000).",
        },
      },
      required: ["script"],
      additionalProperties: false,
    },
  },
];

function quoteDslString(raw: string): string {
  return JSON.stringify(raw);
}

export interface McpSessionOptions {
  readonly host: LiveSkydiveHost;
  readonly shellCwd?: string;
  readonly allowShellDelegate?: boolean;
}

export class SkydiveMcpSession {
  readonly #host: LiveSkydiveHost;
  readonly #shellRunner: LiveShellRunner;
  readonly #shellCwd: string | undefined;
  readonly #allowShellDelegate: boolean;

  constructor(options: McpSessionOptions) {
    this.#host = options.host;
    this.#shellCwd = options.shellCwd;
    this.#allowShellDelegate = options.allowShellDelegate ?? true;
    this.#shellRunner = createSafeBashRunner(
      options.shellCwd ? { defaultCwd: options.shellCwd } : {},
    );
  }

  async handleRequest(
    req: JsonRpcRequest,
  ): Promise<JsonRpcResponse | undefined> {
    const hasId = req.id !== undefined;
    const id = req.id ?? null;

    if (!req.method || typeof req.method !== "string") {
      if (!hasId) return undefined;
      return {
        jsonrpc: "2.0",
        id,
        error: { code: -32600, message: "Invalid JSON-RPC request" },
      };
    }

    // Notifications (such as `notifications/initialized`) require no response.
    if (!hasId && req.method.startsWith("notifications/")) {
      return undefined;
    }

    try {
      switch (req.method) {
        case "initialize":
          return {
            jsonrpc: "2.0",
            id,
            result: {
              protocolVersion: MCP_PROTOCOL_VERSION,
              capabilities: {
                tools: {},
              },
              serverInfo: {
                name: "linger-skydive",
                version: "0.2.0",
              },
            },
          };

        case "ping":
          return { jsonrpc: "2.0", id, result: {} };

        case "tools/list":
          return {
            jsonrpc: "2.0",
            id,
            result: {
              tools: SKYDIVE_MCP_TOOLS,
            },
          };

        case "tools/call": {
          const toolName = req.params?.name;
          const rawArgs =
            req.params?.arguments &&
            typeof req.params.arguments === "object" &&
            !Array.isArray(req.params.arguments)
              ? (req.params.arguments as Record<string, unknown>)
              : {};
          if (typeof toolName !== "string") {
            return {
              jsonrpc: "2.0",
              id,
              error: { code: -32602, message: "Missing tool name" },
            };
          }
          const toolResult = await this.#callTool(toolName, rawArgs);
          return {
            jsonrpc: "2.0",
            id,
            result: toolResult,
          };
        }

        default:
          if (!hasId) return undefined;
          return {
            jsonrpc: "2.0",
            id,
            error: {
              code: -32601,
              message: `Method not found: ${req.method}`,
            },
          };
      }
    } catch (error) {
      if (!hasId) return undefined;
      return {
        jsonrpc: "2.0",
        id,
        error: {
          code: -32603,
          message: error instanceof Error ? error.message : String(error),
        },
      };
    }
  }

  async #callTool(
    name: string,
    args: Record<string, unknown>,
  ): Promise<{
    readonly content: ReadonlyArray<Record<string, unknown>>;
    readonly isError?: boolean;
  }> {
    const unavailable = this.#host.executionBlockedReason;
    if (unavailable)
      return {
        isError: true,
        content: [
          {
            type: "text",
            text: JSON.stringify({ ok: false, error: unavailable }),
          },
        ],
      };
    switch (name) {
      case "computer_screenshot": {
        let roi: readonly [number, number, number, number] | undefined;
        if (Array.isArray(args.roi)) {
          if (
            args.roi.length !== 4 ||
            !args.roi.every((v) => typeof v === "number" && Number.isFinite(v))
          ) {
            return {
              isError: true,
              content: [
                { type: "text", text: "Invalid roi: expected [x, y, w, h]" },
              ],
            };
          }
          roi = [
            Number(args.roi[0]),
            Number(args.roi[1]),
            Number(args.roi[2]),
            Number(args.roi[3]),
          ];
        }
        const coordSpace =
          args.coordinate_space === "pixels" ? "pixels" : "norm1000";
        const snap = await this.#host.captureSnapshot({
          ...(roi ? { roi } : {}),
          coordinateSpace: coordSpace,
        });
        if (!snap.ok) {
          return {
            isError: true,
            content: [
              {
                type: "text",
                text: JSON.stringify({ ok: false, error: snap.error }),
              },
            ],
          };
        }
        return {
          content: [
            {
              type: "text",
              text: JSON.stringify({
                ok: true,
                seq: snap.seq,
                width: snap.width,
                height: snap.height,
                source: snap.source,
                frontmostBundleId: snap.frontmostBundleId ?? null,
                cursor: snap.cursor ?? null,
                axElementCount: snap.axElementCount,
                coordinateSpace: "norm1000",
              }),
            },
            {
              type: "image",
              data: snap.jpegBase64,
              mimeType: "image/jpeg",
            },
          ],
        };
      }

      case "computer_action": {
        const command =
          typeof args.command === "string" ? args.command.trim() : "";
        const goal = typeof args.goal === "string" ? args.goal.trim() : "";
        if (!command && !goal) {
          return {
            isError: true,
            content: [
              {
                type: "text",
                text: "Provide either `command` (single Skydive DSL line) or `goal` (multi-step objective).",
              },
            ],
          };
        }
        if (command) {
          if (/[\r\n]/u.test(command)) {
            return {
              isError: true,
              content: [
                {
                  type: "text",
                  text: "`command` must be a single Skydive DSL line without newlines.",
                },
              ],
            };
          }
          const res = await this.#host.executeDirectActionLine(command);
          return {
            ...(res.ok ? {} : { isError: true }),
            content: [{ type: "text", text: JSON.stringify(res) }],
          };
        }
        const turnRes = await this.#host.runTurn(goal, {
          allowPreObservationDelegation: false,
        });
        return {
          ...(turnRes.ok ? {} : { isError: true }),
          content: [
            {
              type: "text",
              text: JSON.stringify({
                ok: turnRes.ok,
                turnId: turnRes.turnId,
                error: turnRes.error ?? turnRes.cancelledReason,
                actionCount: turnRes.records.length,
              }),
            },
          ],
        };
      }

      case "computer_open": {
        const target =
          typeof args.target === "string" ? args.target.trim() : "";
        if (!target) {
          return {
            isError: true,
            content: [{ type: "text", text: "Missing required `target`" }],
          };
        }
        const isUrl = /^https?:\/\//i.test(target);
        const dsl = `${isUrl ? "open_url" : "open_app"} ${quoteDslString(target)}`;
        const res = await this.#host.executeDirectActionLine(dsl);
        return {
          ...(res.ok ? {} : { isError: true }),
          content: [{ type: "text", text: JSON.stringify(res) }],
        };
      }

      case "computer_recall": {
        const query = typeof args.query === "string" ? args.query.trim() : "";
        if (!query) {
          return {
            isError: true,
            content: [{ type: "text", text: "Missing required `query`" }],
          };
        }
        const includeFrames = args.include_frames === true;
        const maxFrames =
          typeof args.max_frames === "number" &&
          Number.isFinite(args.max_frames)
            ? Math.max(1, Math.min(6, Math.round(args.max_frames)))
            : 3;

        const recalled =
          query.toLowerCase() === "overview"
            ? this.#host.recallTimeline("recall_history overview")
            : this.#host.recallTimeline({
                keyword: query,
                maxFrames,
                includeFrameBase64: includeFrames,
              });

        const blocks: Array<Record<string, unknown>> = [
          {
            type: "text",
            text: JSON.stringify({
              ok: true,
              text: recalled.text,
              totalMatchedEntries: recalled.totalMatchedEntries,
              totalMatchedFrames: recalled.totalMatchedFrames,
              entries: recalled.entries,
            }),
          },
        ];
        if (includeFrames) {
          for (const f of recalled.frames) {
            if (f.jpegBase64) {
              blocks.push({
                type: "image",
                data: f.jpegBase64,
                mimeType: "image/jpeg",
              });
            }
          }
        }
        return { content: blocks };
      }

      case "computer_delegate": {
        const execution = this.#host.executionSignal;
        if (!this.#allowShellDelegate) {
          return {
            isError: true,
            content: [
              {
                type: "text",
                text: JSON.stringify({
                  ok: false,
                  error: "delegation_disabled",
                }),
              },
            ],
          };
        }
        const script =
          typeof args.script === "string" ? args.script.trim() : "";
        if (!script) {
          return {
            isError: true,
            content: [{ type: "text", text: "Missing required `script`" }],
          };
        }
        const timeoutMs =
          typeof args.timeout_ms === "number" &&
          Number.isFinite(args.timeout_ms)
            ? Math.max(500, Math.min(30_000, Math.round(args.timeout_ms)))
            : 10_000;
        const execRes = await this.#shellRunner(script, {
          ...(this.#shellCwd ? { cwd: this.#shellCwd } : {}),
          timeoutMs,
          signal: AbortSignal.any([
            execution,
            AbortSignal.timeout(timeoutMs + 500),
          ]),
        });
        if (execution.aborted)
          return {
            isError: true,
            content: [
              {
                type: "text",
                text: JSON.stringify({
                  ok: false,
                  error: this.#host.executionBlockedReason ?? "user_stop",
                }),
              },
            ],
          };
        return {
          ...(execRes.ok ? {} : { isError: true }),
          content: [
            {
              type: "text",
              text: JSON.stringify({
                ok: execRes.ok,
                exitCode: execRes.exitCode ?? null,
                stdout: execRes.stdout ?? "",
                stderr: execRes.stderr ?? "",
                summary: execRes.summary,
              }),
            },
          ],
        };
      }

      default:
        return {
          isError: true,
          content: [{ type: "text", text: `Unknown tool: ${name}` }],
        };
    }
  }
}

/**
 * Attaches a bi-directional MCP stdio wire parser supporting both standard
 * newline-delimited JSON (`2024-11-05` / `2025-03-26`) and `Content-Length:` LSP-style framing.
 */
export function attachMcpStdioStream(
  session: SkydiveMcpSession,
  input: Readable,
  output: Writable,
): { readonly close: () => void } {
  let buf: Buffer<ArrayBufferLike> = Buffer.alloc(0);
  let closed = false;

  const writeResponse = (
    resp: JsonRpcResponse,
    useContentLength: boolean,
  ): void => {
    if (closed) return;
    const json = JSON.stringify(resp);
    if (useContentLength) {
      const byteLen = Buffer.byteLength(json, "utf8");
      output.write(`Content-Length: ${String(byteLen)}\r\n\r\n${json}`);
    } else {
      output.write(`${json}\n`);
    }
  };

  const dispatchRaw = (rawJson: string, useContentLength: boolean): void => {
    const trimmed = rawJson.trim();
    if (!trimmed) return;
    let parsed: unknown;
    try {
      parsed = JSON.parse(trimmed);
    } catch {
      writeResponse(
        {
          jsonrpc: "2.0",
          id: null,
          error: { code: -32700, message: "Parse error" },
        },
        useContentLength,
      );
      return;
    }
    if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
      writeResponse(
        {
          jsonrpc: "2.0",
          id: null,
          error: { code: -32600, message: "Invalid Request" },
        },
        useContentLength,
      );
      return;
    }
    void session.handleRequest(parsed as JsonRpcRequest).then((resp) => {
      if (resp) {
        writeResponse(resp, useContentLength);
      }
    });
  };

  const onData = (chunk: Buffer | string): void => {
    if (closed) return;
    const bytes =
      typeof chunk === "string" ? Buffer.from(chunk, "utf8") : chunk;
    buf = buf.length === 0 ? bytes : Buffer.concat([buf, bytes]);

    while (buf.length > 0 && !closed) {
      // Skip leading blank CR/LF
      while (
        buf.length > 0 &&
        (buf[0] === 0x0a || buf[0] === 0x0d || buf[0] === 0x20)
      ) {
        buf = buf.subarray(1);
      }
      if (buf.length === 0) return;

      const headAscii = buf
        .subarray(0, Math.min(32, buf.length))
        .toString("ascii");
      if (/^content-length:/i.test(headAscii)) {
        const sepIdx = buf.indexOf("\r\n\r\n");
        if (sepIdx < 0) return;
        const headerText = buf.subarray(0, sepIdx).toString("ascii");
        const match = /content-length:\s*(\d+)/i.exec(headerText);
        if (!match) {
          buf = buf.subarray(sepIdx + 4);
          continue;
        }
        const contentLen = Number(match[1]);
        if (
          !Number.isSafeInteger(contentLen) ||
          contentLen < 0 ||
          contentLen > 16 * 1024 * 1024
        ) {
          closed = true;
          return;
        }
        const bodyStart = sepIdx + 4;
        if (buf.length < bodyStart + contentLen) return;
        const jsonBody = buf
          .subarray(bodyStart, bodyStart + contentLen)
          .toString("utf8");
        buf = buf.subarray(bodyStart + contentLen);
        dispatchRaw(jsonBody, true);
        continue;
      }

      const nlIdx = buf.indexOf(0x0a);
      if (nlIdx < 0) return;
      const line = buf.subarray(0, nlIdx).toString("utf8");
      buf = buf.subarray(nlIdx + 1);
      dispatchRaw(line, false);
    }
  };

  input.on("data", onData);
  return {
    close: () => {
      closed = true;
      input.off("data", onData);
    },
  };
}

async function stopOwnedCompanion(child: ChildProcess): Promise<void> {
  if (!child.pid || child.exitCode !== null || child.signalCode !== null)
    return;
  await new Promise<void>((resolveExit, reject) => {
    const finish = (error?: Error): void => {
      clearTimeout(timer);
      child.off("exit", onExit);
      child.off("error", finish);
      if (error) reject(error);
      else resolveExit();
    };
    const onExit = (): void => finish();
    const timer = setTimeout(() => {
      if (child.exitCode === null && child.signalCode === null) {
        child.kill("SIGKILL");
      }
    }, 500);
    child.once("exit", onExit);
    child.once("error", finish);
    child.kill("SIGTERM");
  });
}

export async function runMcpServer(
  argv: readonly string[],
  env: NodeJS.ProcessEnv,
): Promise<void> {
  const opts = parseServeOptions(argv, env);
  const mode: SkydiveMode = opts.mode ?? "drive";
  const coordinateSpace: SkydiveCoordinateSpace = "norm1000";
  const allowShellDelegate = !argv.includes("--no-delegate");

  const winExePath = opts.launchWinHelper
    ? resolve(opts.launchWinHelper)
    : undefined;
  if (winExePath && !existsSync(winExePath)) {
    throw new Error(`Missing Windows helper executable: ${winExePath}`);
  }

  const companionTransport = winExePath
    ? new StdioCompanionTransport({
        executablePath: winExePath,
        args: ["--stdio"],
      })
    : undefined;

  const { settings } = serveSettings(argv, env, opts);
  const storage = serveStorage(env);

  const host = new LiveSkydiveHost({
    ...storage,
    ...(companionTransport
      ? { companionTransport }
      : opts.socketPath
        ? { socketPath: opts.socketPath }
        : {}),
    settings: {
      ...settings,
      mode,
      coordinateSpace,
    },
  });
  host.setProactiveWatchEnabled(argv.includes("--proactive-watch"));

  const endpoint = await host.start();
  let macChild: ChildProcess | undefined;
  if (opts.launchApp) {
    const appExec = resolve(
      opts.launchApp,
      "Contents/MacOS/LingerSkydiveOverlay",
    );
    const altExec = resolve(opts.launchApp, "Contents/MacOS/linger-skydive");
    const chosen = existsSync(altExec) ? altExec : appExec;
    if (!existsSync(chosen)) {
      await host.stop();
      throw new Error(
        `Missing macOS companion executable in ${opts.launchApp}`,
      );
    }
    macChild = spawn(chosen, ["--socket", endpoint], {
      env: { ...env, SKYDIVE_TOKEN: host.authToken },
      stdio: ["ignore", "ignore", "pipe"],
    });
  }

  const session = new SkydiveMcpSession({
    host,
    allowShellDelegate,
  });
  const streamBinding = attachMcpStdioStream(
    session,
    process.stdin,
    process.stdout,
  );

  await new Promise<void>((resolveDone, reject) => {
    let stopping = false;
    const shutdown = (error?: Error): void => {
      if (stopping) return;
      stopping = true;
      streamBinding.close();
      process.stdin.pause();
      const stop = async () => {
        try {
          await host.stop();
        } finally {
          if (macChild) await stopOwnedCompanion(macChild);
        }
        if (error) throw error;
      };
      void stop()
        .finally(() => {
          process.stdin.off("end", shutdown);
          process.stdin.off("close", shutdown);
          process.off("SIGINT", onSignal);
          process.off("SIGTERM", onSignal);
          macChild?.off("error", shutdown);
        })
        .then(resolveDone, reject);
    };
    const onSignal = (): void => shutdown();
    process.stdin.once("end", shutdown);
    process.stdin.once("close", shutdown);
    process.on("SIGINT", onSignal);
    process.on("SIGTERM", onSignal);
    macChild?.on("error", shutdown);
  });
}
