import { createInterface } from "node:readline";
import { fstatSync, lstatSync, realpathSync } from "node:fs";
import { join } from "node:path";
import { request } from "node:http";
import { Readable } from "node:stream";

export const qwenPractice = Object.freeze({
  provider: "openai-compatible",
  modelName: "gpu3-qwen4/qwen4-35b-a3b-ud-q4_k_xl",
  baseUrl: "http://192.168.10.118:3425/v1",
});

function requireQwen(backend, selected) {
  if (
    backend !== "qwen4" ||
    selected?.provider !== qwenPractice.provider ||
    selected?.modelName !== qwenPractice.modelName ||
    selected?.baseUrl !== qwenPractice.baseUrl
  )
    throw Error("unexpected_practice_endpoint");
}

// Gate A only. An operator-owned SSH tunnel terminates on the documented
// 118 loopback endpoint. No ambient credentials, fallback or HTTP redirects.
export function sshPracticeEndpoint(lab, backend, selected) {
  requireQwen(backend, selected);
  return pinnedSocket(lab, selected, "qwen4.sock");
}

// Gate B runs on the evaluator host. Its private local forwarding socket
// is separate from the M5 application and cannot be selected by the UI.
export function benchmarkEndpoint(lab) {
  return pinnedSocket(lab, qwenPractice, "q4.sock");
}

function pinnedSocket(lab, selected, file) {
  const socketPath = join(lab, file);
  const check = () => {
    const dir = lstatSync(lab),
      socket = lstatSync(socketPath);
    if (
      realpathSync(lab) !== lab ||
      !dir.isDirectory() ||
      !socket.isSocket() ||
      [dir, socket].some((s) => s.uid !== process.getuid() || s.mode & 0o077)
    )
      throw Error("invalid_practice_socket");
    return socket.ino;
  };
  const inode = check();
  return {
    baseUrl: selected.baseUrl,
    model: selected.modelName,
    async fetchFn(uri, init) {
      if (
        uri !== qwenPractice.baseUrl + "/chat/completions" ||
        init?.method !== "POST" ||
        typeof init.body !== "string" ||
        check() !== inode
      )
        throw Error("unexpected_practice_endpoint");
      const payload = JSON.parse(init.body);
      if (
        payload.model !== qwenPractice.modelName ||
        payload.chat_template_kwargs?.enable_thinking !== false
      )
        throw Error("unexpected_practice_model");
      init.signal?.throwIfAborted();
      return new Promise((resolve, reject) => {
        const req = request(
          {
            socketPath,
            agent: false,
            method: "POST",
            path: "/v1/chat/completions",
            headers: {
              host: "127.0.0.1:3425",
              "content-type": "application/json",
            },
            signal: init.signal,
          },
          (res) => {
            const status = res.statusCode;
            if (status !== 200) {
              res.resume();
              reject(Error("practice_http_" + (status || 0)));
              return;
            }
            resolve(
              new Response(Readable.toWeb(res), {
                status,
                headers: {
                  "content-type":
                    res.headers["content-type"] ?? "text/event-stream",
                },
              }),
            );
          },
        );
        req.on("error", () =>
          reject(init.signal?.reason ?? Error("practice_transport_error")),
        );
        req.end(init.body);
      });
    },
  };
}

// A signed lab host consumes one private input pipe for the pinned service.
// The runner, probe and fixture never read its contents.
let consumed = false;
export async function practiceEndpoint(backend, selected) {
  requireQwen(backend, selected);
  if (consumed) throw Error("practice_pipe_used");
  consumed = true;
  try {
    if (!fstatSync(0).isFIFO()) throw Error("invalid_practice_pipe");
    const endpoint = await compatibleEndpoint({
      baseUrl: selected.baseUrl,
      model: selected.modelName,
    });
    return {
      ...endpoint,
      fetchFn: async (uri, init) => {
        if (uri !== qwenPractice.baseUrl + "/chat/completions")
          throw Error("unexpected_practice_endpoint");
        return endpoint.fetchFn(uri, init);
      },
    };
  } catch {
    throw Error("invalid_practice_pipe");
  }
}

// The test host receives exactly one private line via a pipe, never argv or env.
// Do not forward credentials on redirects or include response bodies in errors.
export async function compatibleEndpoint({
  baseUrl = process.env.PRACTICE_BASE_URL,
  model = process.env.PRACTICE_MODEL,
} = {}) {
  if (!baseUrl || !model || process.stdin.isTTY)
    throw Error("Provide a model, endpoint and private pipe");
  const url = new URL(baseUrl);
  if (
    !["https:", "http:"].includes(url.protocol) ||
    url.username ||
    url.password ||
    url.search ||
    url.hash
  ) {
    throw Error("Use a plain API base URL");
  }
  const input = createInterface({ input: process.stdin, terminal: false });
  let apiKey;
  try {
    for await (const line of input) {
      apiKey = line;
      break;
    }
  } finally {
    input.close();
    process.stdin.pause();
  }
  if (!apiKey || !/^[a-z0-9\-._~+/]+=*$/i.test(apiKey))
    throw Error("Missing or invalid API credential");
  return {
    baseUrl: baseUrl.replace(/\/+$/, ""),
    apiKey,
    model,
    fetchFn: async (uri, init) => {
      if (new URL(uri).origin !== url.origin)
        throw Error("Unexpected model origin");
      return fetch(uri, { ...init, redirect: "error" });
    },
  };
}
