import { describe, expect, it } from "vitest";
import { LiveSkydiveHost } from "../packages/core/src/live/host.js";
import type { LiveModel } from "../packages/core/src/live/types.js";
import type { HostToCompanionMessage } from "../packages/core/src/protocol/types.js";
import { createInMemoryCompanionTransportPair } from "../packages/core/src/transport/companion-transport.js";
import {
  buildVoiceTurnSummaryPayload,
  prepareVoiceTurnResponse,
} from "../packages/core/src/voice/realtime-provider.js";

async function startHost(liveModel?: LiveModel) {
  const pair = createInMemoryCompanionTransportPair();
  const host = new LiveSkydiveHost({
    transport: pair.hostTransport,
    dbPath: ":memory:",
    enableLocalScreenCaptureFallback: false,
    settings: { mode: "drive", spokenRepliesEnabled: true },
    params: { reflectMode: "always" },
    liveModel,
  });
  await host.start();
  const companion = pair.createCompanionClient();
  const replies: string[] = [];
  const labels: string[] = [];
  companion.on("message", (msg: HostToCompanionMessage) => {
    if (msg.type === "say") replies.push(msg.data.text);
    if (msg.type === "computer.label.updated") labels.push(msg.data.state);
  });
  companion.connect();
  companion.sendEnvelope("auth", {
    token: host.authToken,
    protocol_version: 1,
    protocol_minor: 1,
    app_version: "test",
    pid: 1234,
    capabilities: ["protocol.v1.1"],
  });
  return { host, replies, labels };
}

describe("internal errors stay out of Skydive replies", () => {
  it.each([
    ["HTTP 503 Internal Server Error", false],
    ["stale_context", false],
    ["review failed", true],
  ] as const)(
    "keeps %s in diagnostics without replacing a reply",
    async (error, afterReply) => {
      const { host, replies, labels } = await startHost({
        async *streamFast() {
          if (!afterReply) throw new Error(error);
          yield 'say "The title is Budget."\ndone "Saved."\n';
        },
        async completeSlow() {
          throw new Error(error);
        },
        async prefill() {},
        async detectMaxModelLen() {
          return 8192;
        },
      });
      try {
        const result = await host.runTurn("Check the document.", {
          maxTurns: 1,
        });
        expect(result).toMatchObject({ ok: false, status: "failed", error });
        expect(host.getStatus().error).toBe(error);
        expect(result.doneSummary).toBeUndefined();
        expect(labels).not.toContain("error");
        expect(labels.at(-1)).toBe("idle");
        const expected = afterReply ? ["The title is Budget."] : [];
        expect(replies).toEqual(expected);
        expect(host.history()[0]?.replies).toEqual(expected);
        const voice = buildVoiceTurnSummaryPayload(result);
        expect(voice.answer).toBe(expected[0]);
        expect(voice).not.toHaveProperty("error");
        expect(prepareVoiceTurnResponse(result).requestReply).toBe(afterReply);
      } finally {
        await host.stop();
      }
    },
  );

  it("keeps voice failures in status without showing an error pill", async () => {
    const { host, replies, labels } = await startHost();
    try {
      await host.reconfigureVoice({
        voiceMode: "xai-live",
        configError: "xai_connect_failed",
      });
      expect(host.getStatus().error).toBe("xai_connect_failed");
      expect(labels).not.toContain("error");
      expect(replies).toEqual([]);
    } finally {
      await host.stop();
    }
  });

  it("keeps rejected handoffs and failed background notes silent", async () => {
    const { host, replies, labels } = await startHost();
    try {
      host.setBackgroundDelegationBridge(async ({ requestId }) => ({
        requestId,
        ok: false,
        rejectionCode: "HOST_DISCONNECTED",
        error: "internal bridge error",
      }));
      const result = await host.runTurn(
        "后台帮我去网页整理资料 https://example.com/docs",
      );
      expect(result).toMatchObject({
        ok: false,
        error: "internal bridge error",
        errorCode: "HOST_DISCONNECTED",
      });
      expect(result.doneSummary).toBeUndefined();
      expect(buildVoiceTurnSummaryPayload(result).answer).toBeUndefined();
      const note = host.injectBackgroundNote({
        kind: "failed",
        summary: "worker_error",
        speak: true,
      });
      expect(note.spoke).toBe(false);
      expect(host.getBackgroundDigests().at(-1)).toContain("worker_error");
      expect(replies).toEqual([]);
      expect(labels).not.toContain("error");
      host.injectBackgroundNote({ kind: "completed", summary: "整理完毕" });
      expect(replies).toEqual(["整理完毕"]);
    } finally {
      await host.stop();
    }
  });
});
