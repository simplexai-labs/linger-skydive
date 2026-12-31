import {
  isLoopbackHostname,
  loopbackFetch,
} from "../transport/loopback-http.js";
import {
  activeFollowUpMessages,
  allowLocalRawJev,
  parseActiveFollowUp,
  type IntentInput,
  type JevConnection,
} from "../voice/jev-intent.js";
import {
  isLocalOrPrivateLanBaseUrl,
  type ResolvedLiveModelConfig,
} from "./model-client.js";

/** Local PolyStrata and its LAN gateways usually look like ordinary
 * openai-compatible servers. Only probe the configured API itself, never an
 * inferred port, another provider or a public hostname containing a keyword. */
export function voiceIntentConnection(
  cfg: ResolvedLiveModelConfig,
  env: NodeJS.ProcessEnv = process.env,
): JevConnection | undefined {
  if (
    cfg.transport !== "http" ||
    !cfg.baseUrl ||
    ![
      "openai-compatible",
      "openai",
      "openai-responses",
      "polystrata",
      "local-vllm",
    ].includes(cfg.provider) ||
    cfg.wireProtocol === "anthropic"
  )
    return;
  let base: URL;
  try {
    base = new URL(cfg.baseUrl);
  } catch {
    return;
  }
  if (
    base.username ||
    base.password ||
    base.search ||
    base.hash ||
    !["http:", "https:"].includes(base.protocol)
  )
    return;

  const local = isLocalOrPrivateLanBaseUrl(cfg.baseUrl);
  const hosted = /(^|\.)polystrata\.(ai|dev)$/i.test(base.hostname);
  if (
    !local &&
    !(base.protocol === "https:" && (hosted || cfg.provider === "polystrata"))
  )
    return;
  const path = base.pathname.replace(/\/+$/, "");
  base.pathname = (path.endsWith("/v1") ? path : path + "/v1") + "/classifier";
  const headers = new Headers(cfg.headers);
  if (cfg.apiKey && !headers.has("authorization"))
    headers.set("authorization", "Bearer " + cfg.apiKey);
  return {
    endpoint: base.href,
    model: cfg.model,
    allowUncalibrated: local && allowLocalRawJev(cfg.baseUrl, cfg.model, env),
    headers: Object.fromEntries(headers.entries()),
    fetchFn:
      cfg.fetchFn ??
      (base.protocol === "http:" && isLoopbackHostname(base.hostname)
        ? loopbackFetch
        : fetch),
  };
}

/** Use only the selected local chat endpoint. No images, tools, redirects,
 * provider failover, or mutation of the action stream's session and metrics. */
export function activeFollowUpRouter(cfg: ResolvedLiveModelConfig) {
  if (
    cfg.wireProtocol !== "openai-chat" ||
    !isLocalOrPrivateLanBaseUrl(cfg.baseUrl)
  )
    return;
  const connection = voiceIntentConnection(cfg);
  if (!connection) return;
  const url = cfg.baseUrl.endsWith(cfg.endpointPath)
    ? cfg.baseUrl
    : cfg.baseUrl + cfg.endpointPath;
  let useTemplateKwargs = true;
  return async (input: IntentInput, signal: AbortSignal) => {
    const body = {
      model: cfg.model,
      messages: activeFollowUpMessages(input),
      max_tokens: 12,
      temperature: 0,
      stream: false,
    };
    const post = (withTemplate: boolean) =>
      connection.fetchFn(url, {
        method: "POST",
        redirect: "error",
        signal,
        headers: { ...connection.headers, "content-type": "application/json" },
        body: JSON.stringify(
          withTemplate
            ? { ...body, chat_template_kwargs: { enable_thinking: false } }
            : body,
        ),
      });
    const withTemplate = useTemplateKwargs;
    let response = await post(withTemplate);
    if (withTemplate && (response.status === 400 || response.status === 422)) {
      void response.body?.cancel().catch(() => {});
      signal.throwIfAborted();
      response = await post(false);
      if (response.ok) useTemplateKwargs = false;
    }
    if (!response.ok) {
      void response.body?.cancel().catch(() => {});
      throw new Error("follow_up_unavailable");
    }
    const data = (await response.json()) as {
      choices?: { message?: { content?: unknown } }[];
    };
    return parseActiveFollowUp(data?.choices?.[0]?.message?.content);
  };
}
