// Test transport only. Keep the Codex login and CLI on their original Mac.
// Only Skydive input text and JPEGs may cross the private SSH socket. Never
// export a raw app-server endpoint, account method, local path or tool call.
import { Agent, createServer, request } from "node:http";
import { lstatSync, realpathSync } from "node:fs";
import { join } from "node:path";
import { randomUUID } from "node:crypto";
import { createInterface } from "node:readline";

const model = "gpt-6.1-terra",
  effort = "low",
  limit = 16 * 1024 * 1024;
function check(value) {
  if (!value) throw new Error("invalid_terra_trial");
}
function privateDir(dir) {
  const d = lstatSync(dir);
  check(
    d.isDirectory() &&
      realpathSync(dir) === dir &&
      d.uid === process.getuid() &&
      !(d.mode & 0o077),
  );
}
function validate(p) {
  check(
    p.model === model &&
      p.effort === effort &&
      typeof p.textOnly === "boolean" &&
      typeof p.instructions === "string" &&
      p.instructions.length > 0 &&
      p.instructions.length <= 65536,
  );
  const items = p.inputItems;
  // Fresh threads and compaction can prepend one untrusted history
  // block. Rebuild every item, with one shared text budget, on both ends.
  check(Array.isArray(items) && items.length >= 1 && items.length <= 4);
  const prefix =
    items.length > 1 && items[0]?.type === "text" ? items[0] : undefined;
  const frames = items.slice(prefix ? 1 : 0, -1);
  const text = items.at(-1);
  check(
    frames.length <= 2 &&
      text?.type === "text" &&
      typeof text.text === "string" &&
      (!prefix || typeof prefix.text === "string") &&
      text.text.length + (prefix?.text.length ?? 0) <= 512 * 1024,
  );
  return {
    model,
    effort,
    instructions: p.instructions,
    turnTimeoutMs: 60000,
    inputItems: [
      ...(prefix
        ? [{ type: "text", text: prefix.text, text_elements: [] }]
        : []),
      ...frames.map((i) => {
        check(
          i?.type === "image" &&
            typeof i.url === "string" &&
            /^data:image\/jpeg;base64,\/9j\/[A-Za-z0-9+/]+=*$/.test(i.url),
        );
        return { type: "image", url: i.url };
      }),
      { type: "text", text: text.text, text_elements: [] },
    ],
  };
}

export function serveTerra(dir, client) {
  privateDir(dir);
  // One private keep-alive connection per command thread. Thread IDs and
  // app-server methods never cross the SSH boundary.
  const sessions = new WeakMap();
  const server = createServer(async (req, res) => {
    const abort = new AbortController();
    res.on("close", () => abort.abort());
    let id;
    try {
      check(
        req.method === "POST" &&
          req.url === "/terra" &&
          req.headers["content-type"] === "application/json",
      );
      let n = 0;
      const blocks = [];
      for await (const block of req) {
        n += block.length;
        check(n <= limit);
        blocks.push(block);
      }
      const p = JSON.parse(Buffer.concat(blocks).toString("utf8"));
      const input = validate(p);
      const send = (event) => {
        if (!res.destroyed) res.write(JSON.stringify(event) + "\n");
      };
      res.writeHead(200, { "content-type": "application/x-ndjson" });
      const active = sessions.get(req.socket);
      check(!p.resume || active);
      if (active) {
        check(
          p.textOnly && p.resume && active.instructions === input.instructions,
        );
        id = active.id;
      } else if (p.textOnly) {
        id = await client.startThread(input, true);
        if (req.socket.destroyed || abort.signal.aborted) {
          client.releaseThread(id);
          return;
        }
        sessions.set(req.socket, { id, instructions: input.instructions });
        req.socket.once("close", () => client.releaseThread(id));
      }
      for await (const piece of client.runTurn(
        {
          ...input,
          textThreadId: id,
          onProviderRetry: () => send({ retry: true }),
          onRateLimited: () => send({ limited: true }),
          onUsage: ({ inputTokens, outputTokens, cachedInputTokens }) =>
            send({ usage: { inputTokens, outputTokens, cachedInputTokens } }),
        },
        abort.signal,
      ))
        send({ piece });
      if (!res.destroyed) res.end('{"complete":true}\n');
    } catch {
      if (!res.headersSent) res.writeHead(400);
      if (!res.destroyed) res.end('{"failed":true}\n');
    }
  });
  server.keepAliveTimeout = 75000;
  server.requestTimeout = 15000;
  server.maxConnections = 3;
  server.listen(join(dir, "terra.sock"));
  return server;
}

export function terraPracticeClient(dir) {
  const path = join(dir, "terra.sock");
  function socket() {
    privateDir(dir);
    const s = lstatSync(path);
    check(s.isSocket() && s.uid === process.getuid() && !(s.mode & 0o077));
    return s;
  }
  const initial = socket();
  const threads = new Map();
  return {
    async startThread(params, textOnly) {
      check(
        textOnly === true && params.model === model && params.effort === effort,
      );
      const id = randomUUID();
      threads.set(id, {
        instructions: params.instructions,
        started: false,
        agent: new Agent({ keepAlive: true, maxSockets: 1, maxFreeSockets: 1 }),
      });
      return id;
    },
    releaseThread(id) {
      threads.get(id)?.agent.destroy();
      threads.delete(id);
    },
    async *runTurn(p, signal) {
      if (signal?.aborted) return;
      const current = socket();
      check(
        initial.dev === current.dev &&
          initial.ino === current.ino &&
          p.updateTurnId === undefined,
      );
      const textOnly = p.textThreadId !== undefined;
      const thread = threads.get(p.textThreadId);
      if (textOnly) check(thread);
      // A text thread emits commands without tools. It can take JPEGs.
      // Codex pins the instructions at thread/start, ignoring the generic
      // tool-mode preamble supplied to subsequent turns.
      const body = JSON.stringify({
        ...validate({
          ...p,
          textOnly,
          instructions: thread ? thread.instructions : p.instructions,
        }),
        textOnly,
        resume: thread?.started,
      });
      check(Buffer.byteLength(body) <= limit);
      const res = await new Promise((resolve, reject) => {
        const r = request(
          {
            socketPath: path,
            path: "/terra",
            agent: thread?.agent ?? false,
            method: "POST",
            signal,
            headers: { "Content-Type": "application/json" },
          },
          resolve,
        );
        r.on("error", reject);
        r.setTimeout(70000, () => r.destroy(new Error("terra_trial_timeout")));
        r.end(body);
      });
      let lines;
      let complete = false;
      const close = () => {
        lines?.close();
        if (!complete) {
          thread?.agent.destroy();
          res.destroy();
        }
      };
      signal?.addEventListener("abort", close, { once: true });
      try {
        if (signal?.aborted) return;
        check(
          res.statusCode === 200 &&
            res.headers["content-type"] === "application/x-ndjson",
        );
        lines = createInterface({ input: res, crlfDelay: Infinity });
        let done = false;
        for await (const line of lines) {
          // HTTP cancellation does not clear lines already queued by readline.
          if (signal?.aborted) return;
          const e = JSON.parse(line);
          check(!done && !e.failed);
          if (typeof e.piece === "string") yield e.piece;
          else if (e.retry) p.onProviderRetry?.();
          else if (e.limited) p.onRateLimited?.();
          else if (e.usage) p.onUsage?.(e.usage);
          else if (e.complete) done = true;
          else throw new Error("terra_trial_failed");
        }
        if (!signal?.aborted) {
          check(done && res.complete);
          complete = true;
          if (thread) thread.started = true;
        }
      } catch (error) {
        if (!signal?.aborted) throw error;
      } finally {
        signal?.removeEventListener("abort", close);
        close();
      }
    },
  };
}
