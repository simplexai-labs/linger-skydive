import { createInterface } from "node:readline";

// The test host receives exactly one private line via a pipe, never argv or env.
// Do not forward credentials on redirects or include response bodies in errors.
export async function compatibleEndpoint() {
  const { PRACTICE_BASE_URL: baseUrl, PRACTICE_MODEL: model } = process.env;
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
