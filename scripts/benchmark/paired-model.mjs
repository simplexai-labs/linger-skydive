// Offline desktop evaluations only. Both backends receive the same task,
// image and fenced history. Never expose a live desktop or a tool method.
import { createHash } from "node:crypto";
import {
  OpenAICompatibleModelAdapter,
  buildFencedPlannerPrompt,
} from "../../packages/core/dist/index.js";
import { benchmarkEndpoint } from "../preview/compatible.mjs";
import { terraPracticeClient } from "../preview/terra-practice.mjs";

export const digest = (bytes) =>
  createHash("sha256").update(bytes).digest("hex");

function requireMatch(ok) {
  if (!ok) throw new Error("benchmark_protocol_mismatch");
}

const terra = "gpt-6.1-terra";
export function pairedModel(dir, backend, onTrial, transport) {
  requireMatch(backend === "terra" || backend === "qwen4");
  const local = backend === "qwen4";
  const endpoint = local ? (transport ?? benchmarkEndpoint(dir)) : undefined;
  const client = local ? undefined : (transport ?? terraPracticeClient(dir));
  const model = local ? endpoint.model : terra;
  return {
    id: "paired-" + backend,
    provider: local ? "openai-compatible" : "codex-cli",
    model,
    supportsVision: true,
    async *planStream(input, signal) {
      requireMatch(
        input.coordinateSpace === "norm1000" &&
          input.mode === "drive" &&
          input.frameJpeg?.length &&
          !input.inspectJpeg &&
          !input.roiJpeg,
      );
      const { system, user } = buildFencedPlannerPrompt(input);
      const image =
        "data:image/jpeg;base64," +
        Buffer.from(input.frameJpeg).toString("base64");
      const t = performance.now();
      const elapsed = () => Math.round(performance.now() - t);
      const metric = {
        backend,
        model,
        space: "norm1000",
        image_sha256: digest(input.frameJpeg),
        prompt_sha256: digest(JSON.stringify([system, user])),
        first_delta_ms: null,
        first_visible_ms: null,
        finish_reason: null,
        provider_retries: 0,
        error: null,
      };
      const signals = [
        AbortSignal.timeout(65000),
        signal,
        input.taskSignal,
        input.generationSignal,
      ].filter(Boolean);
      const deadline = AbortSignal.any(signals);
      let thread,
        sent = false;
      const usage = (u) => {
        input.onUsage?.(u);
        metric.first_delta_ms ??= u.rawFirstDeltaMs ?? u.ttftMs ?? null;
        metric.finish_reason ??= u.finishReason ?? null;
        metric.input_tokens = u.inputTokens ?? null;
        metric.output_tokens = u.outputTokens ?? null;
      };
      try {
        deadline.throwIfAborted();
        let stream;
        if (local) {
          const qwen = new OpenAICompatibleModelAdapter({
            model,
            baseUrl: endpoint.baseUrl,
            enableThinking: false,
            maxTokens: 1024,
            fetchFn: (url, init) => {
              const req = JSON.parse(init.body);
              const last = req.messages.at(-1)?.content;
              requireMatch(
                !sent &&
                  req.model === model &&
                  req.stream === true &&
                  req.chat_template_kwargs?.enable_thinking === false &&
                  req.messages[0]?.content === system &&
                  last?.length === 2 &&
                  last[0].image_url?.url === image &&
                  last[1].type === "text",
              );
              if (req.messages.length === 2)
                requireMatch(last[1].text === user);
              // Collapse prior messages into the same untrusted history block
              // used by the one-turn text thread. Keep the adapter's stream parser.
              req.messages = [
                req.messages[0],
                {
                  role: "user",
                  content: [last[0], { type: "text", text: user }],
                },
              ];
              req.temperature = 0;
              req.max_tokens = 1024;
              sent = true;
              return endpoint.fetchFn(url, {
                ...init,
                body: JSON.stringify(req),
              });
            },
          });
          stream = qwen.planStream({ ...input, onUsage: usage }, deadline);
        } else {
          const params = { model, effort: "low", instructions: system };
          thread = await client.startThread(params, true);
          deadline.throwIfAborted();
          sent = true;
          stream = client.runTurn(
            {
              ...params,
              textThreadId: thread,
              inputItems: [
                { type: "image", url: image },
                { type: "text", text: user, text_elements: [] },
              ],
              onProviderRetry: () => {
                metric.provider_retries++;
                input.onProviderRetry?.();
              },
              onRateLimited: () => {
                metric.rate_limited = true;
                input.onRateLimited?.();
              },
              onUsage: usage,
            },
            deadline,
          );
        }
        for await (const part of stream) {
          deadline.throwIfAborted();
          if (part.length) metric.first_visible_ms ??= elapsed();
          yield part;
        }
        deadline.throwIfAborted();
        requireMatch(sent);
        if (!local) {
          metric.finish_reason = "transport_complete";
          metric.first_delta_ms = metric.first_visible_ms;
        }
        if (
          metric.finish_reason === "length" ||
          metric.finish_reason === "content_filter"
        )
          throw new Error("output_limit");
      } catch (e) {
        if (
          input.generationSignal?.aborted &&
          !input.taskSignal?.aborted &&
          !signal?.aborted
        ) {
          metric.finish_reason = "superseded";
          return;
        }
        metric.error = ["length", "content_filter"].includes(
          metric.finish_reason,
        )
          ? "output_limit"
          : e.message === "Invalid reasoning boundary"
            ? "reasoning_boundary"
            : metric.rate_limited
              ? "rate_limit"
              : deadline.aborted
                ? deadline.reason?.name === "TimeoutError"
                  ? "timeout"
                  : "cancelled"
                : /^(?:benchmark_protocol_mismatch|practice_http_\d+|output_limit)$/.test(
                      e.message,
                    )
                  ? e.message
                  : /model[ _-]?busy/i.test(e.message)
                    ? "model_busy"
                    : "transport";
        throw new Error(metric.error);
      } finally {
        if (thread) client.releaseThread(thread);
        metric.completion_ms = elapsed();
        // A consumer may return the stream before the generator's catch runs.
        if (
          !metric.error &&
          input.generationSignal?.aborted &&
          !input.taskSignal?.aborted &&
          !signal?.aborted
        ) {
          metric.finish_reason = "superseded";
        }
        if (!metric.finish_reason && !metric.error) metric.error = "incomplete";
        onTrial(metric);
      }
    },
  };
}
