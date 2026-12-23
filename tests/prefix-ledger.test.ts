import { describe, expect, it } from "vitest";
import {
  PrefixLedger,
  estimateTextTokens,
  type ChatWireMessage,
  type LedgerFrameRef,
} from "../packages/core/src/context/prefix-ledger.js";

function makeFrame(
  seq: number,
  timestampMs = 1_700_000_000_000 + seq * 1000,
): LedgerFrameRef {
  return {
    seq,
    dataUrl: `data:image/jpeg;base64,FRAME_${String(seq)}_PAYLOAD_DATA`,
    width: 1280,
    height: 720,
    timestampMs,
    mimeType: "image/jpeg",
  };
}

describe("estimateTextTokens", () => {
  it("estimates empty, ASCII, and CJK text deterministically", () => {
    expect(estimateTextTokens("")).toBe(0);

    const ascii = "a".repeat(400);
    const asciiTokens = estimateTextTokens(ascii);
    expect(asciiTokens).toBeGreaterThanOrEqual(100);
    expect(asciiTokens).toBeLessThanOrEqual(110);

    const cjk = "你好世界".repeat(25); // 100 CJK chars -> ~120 tokens + overhead
    const cjkTokens = estimateTextTokens(cjk);
    expect(cjkTokens).toBeGreaterThanOrEqual(120);
    expect(cjkTokens).toBeLessThanOrEqual(130);
    expect(cjkTokens).toBeGreaterThan(asciiTokens);
  });
});

describe("PrefixLedger", () => {
  it("preserves a byte-identical prefix while below hard watermark (prefixEpoch === 0)", () => {
    let now = 1_700_000_000_000;
    const ledger = new PrefixLedger("You are Skydive.", {
      maxTokens: 65_536,
      reserveOutputTokens: 4096,
      nowMs: () => now,
    });

    const evicted1 = ledger.appendUser("Open Calculator", {
      frames: [makeFrame(1, now)],
      timestampMs: now,
    });
    expect(evicted1).toBe(false);
    const snap1 = JSON.stringify(ledger.buildMessages());

    now += 1000;
    ledger.appendAssistant('open "Calculator"', { timestampMs: now });
    const msgsAfterReply1 = ledger.buildMessages();
    expect(JSON.stringify(msgsAfterReply1.slice(0, 2))).toBe(snap1);

    now += 1000;
    const evicted2 = ledger.appendUser("Press 7 + 5", {
      frames: [makeFrame(2, now)],
      timestampMs: now,
    });
    expect(evicted2).toBe(false);
    const msgsAfterUser2 = ledger.buildMessages();
    expect(JSON.stringify(msgsAfterUser2.slice(0, 3))).toBe(
      JSON.stringify(msgsAfterReply1),
    );

    const stats = ledger.stats();
    expect(stats.prefixEpoch).toBe(0);
    expect(stats.evictionEvents).toBe(0);
    expect(stats.evictedTurns).toBe(0);
    expect(stats.needsPrefill).toBe(false);
    expect(stats.attachedImages).toBe(2);
    expect(stats.keptTurns).toBe(3);
  });

  it("enforces strict user/assistant alternation on interrupted user turns", () => {
    const ledger = new PrefixLedger("System prompt");
    ledger.appendUser("First request", { timestampMs: 1000 });
    ledger.appendUser("Barge-in second request", { timestampMs: 2000 });
    ledger.appendAssistant("done", { timestampMs: 3000 });

    const messages = ledger.buildMessages();
    expect(messages.map((m) => m.role)).toEqual([
      "system",
      "user",
      "assistant",
      "user",
      "assistant",
    ]);
    expect(messages[2]?.content).toBe("(interrupted before reply)");
    expect(ledger.stats().prefixEpoch).toBe(0);
  });

  it("performs hysteresis block eviction down to targetRatio with locked pinned prefix and compact vault summary", () => {
    let now = 1_700_000_000_000;
    const ledger = new PrefixLedger("System lock.", {
      maxTokens: 6000,
      reserveOutputTokens: 1000, // inputBudget = 5000, hard = 4500, target = 2500
      hardWatermarkRatio: 0.9,
      idleWatermarkRatio: 0.85,
      targetRatio: 0.5,
      imageTokenEstimate: 900,
      maxSummaryChars: 900,
      nowMs: () => now,
    });

    // Pin the very first pair.
    ledger.appendUser("Pinned onboarding instruction", {
      pinned: true,
      timestampMs: now,
    });
    ledger.appendAssistant("Pinned onboarding reply", {
      pinned: true,
      timestampMs: now + 100,
    });

    // Add 4 unpinned image turns (~915 tokens each -> 4*915 = 3660, plus 5th pushes past 4500).
    let triggered = false;
    for (let i = 1; i <= 5; i += 1) {
      now += 1000;
      const didEvict = ledger.appendUser(`Step ${String(i)} action`, {
        frames: [makeFrame(i, now)],
        timestampMs: now,
      });
      if (didEvict) {
        triggered = true;
      }
      if (i < 5) {
        now += 500;
        ledger.appendAssistant(`click ${String(i)} 100`, { timestampMs: now });
      }
    }

    expect(triggered).toBe(true);
    const stats = ledger.stats();
    expect(stats.prefixEpoch).toBe(1);
    expect(stats.evictionEvents).toBe(1);
    expect(stats.evictedTurns).toBeGreaterThanOrEqual(4);
    expect(stats.needsPrefill).toBe(true);
    expect(stats.estimatedTokens).toBeLessThanOrEqual(
      Math.floor(0.5 * stats.inputBudget) + 300,
    );

    const messages = ledger.buildMessages();
    // Message 0 is systemPrompt, Messages 1-2 are pinned prefix, Messages 3-4 are compact summary pair.
    expect(messages[0]).toEqual({ role: "system", content: "System lock." });
    expect(messages[1]).toEqual({
      role: "user",
      content: "Pinned onboarding instruction",
    });
    expect(messages[2]).toEqual({
      role: "assistant",
      content: "Pinned onboarding reply",
    });
    expect(messages[3]?.role).toBe("user");
    expect(typeof messages[3]?.content).toBe("string");
    const summaryContent = messages[3]?.content as string;
    expect(summaryContent).toContain("local encrypted timeline vault");
    expect(summaryContent.length).toBeLessThanOrEqual(900);
    expect(messages[4]?.role).toBe("assistant");

    // Verify strict user/assistant alternation after eviction.
    for (let i = 1; i < messages.length; i += 1) {
      const expectedRole = i % 2 === 1 ? "user" : "assistant";
      expect(messages[i]?.role).toBe(expectedRole);
    }

    // Trigger a SECOND eviction and verify only ONE merged summary pair exists right after pinned zone.
    ledger.appendAssistant("click 5 100", { timestampMs: now + 500 });
    for (let i = 6; i <= 10; i += 1) {
      now += 1000;
      ledger.appendUser(`Step ${String(i)} action`, {
        frames: [makeFrame(i, now)],
        timestampMs: now,
      });
      ledger.appendAssistant(`click ${String(i)} 100`, {
        timestampMs: now + 500,
      });
    }
    expect(ledger.stats().evictionEvents).toBeGreaterThanOrEqual(2);
    const summaryTurns = ledger.turns.filter(
      (t) => t.tag === "evicted_summary",
    );
    expect(summaryTurns).toHaveLength(1);
    expect(ledger.turns[2]?.tag).toBe("evicted_summary");
  });

  it("supports idle rollover above idleWatermarkRatio and prefill warmup lifecycle", async () => {
    let now = 1_700_000_000_000;
    const ledger = new PrefixLedger("System prompt", {
      maxTokens: 6000,
      reserveOutputTokens: 1000, // inputBudget = 5000, idle = 4250, hard = 4500, target = 2500
      hardWatermarkRatio: 0.9,
      idleWatermarkRatio: 0.85,
      targetRatio: 0.5,
      imageTokenEstimate: 1050,
      nowMs: () => now,
    });

    // 4 image turns = ~4200-4300 tokens: lands between idleWatermark (4250) and hardWatermark (4500).
    for (let i = 1; i <= 4; i += 1) {
      now += 1000;
      const evicted = ledger.appendUser(`Turn ${String(i)} payload text`, {
        frames: [makeFrame(i, now)],
        timestampMs: now,
      });
      expect(evicted).toBe(false);
      // While waiting for assistant reply, shouldIdleRollover MUST be false.
      expect(ledger.shouldIdleRollover()).toBe(false);
      now += 500;
      ledger.appendAssistant(`Reply ${String(i)}`, { timestampMs: now });
    }

    expect(ledger.stats().prefixEpoch).toBe(0);
    expect(ledger.shouldIdleRollover()).toBe(true);

    const rolled = ledger.rolloverIfIdle();
    expect(rolled).toBe(true);
    expect(ledger.stats().prefixEpoch).toBe(1);
    expect(ledger.stats().needsPrefill).toBe(true);
    expect(ledger.shouldIdleRollover()).toBe(false);

    // Warm prefill runs once and clears needsPrefill.
    const prefillPayloads: ChatWireMessage[][] = [];
    const didWarm = await ledger.warmPrefill(async (msgs) => {
      now += 42;
      prefillPayloads.push(msgs);
    });
    expect(didWarm).toBe(true);
    expect(prefillPayloads).toHaveLength(1);
    expect(ledger.stats().needsPrefill).toBe(false);
    expect(ledger.stats().prefillCount).toBe(1);
    expect(ledger.stats().lastPrefillMs).toBe(42);

    // Calling warmPrefill again while clean is a no-op.
    const didWarmAgain = await ledger.warmPrefill(async () => {
      throw new Error("should not be called");
    });
    expect(didWarmAgain).toBe(false);
  });

  it("keeps needsPrefill true if warmPrefill runner rejects", async () => {
    const ledger = new PrefixLedger("System", {
      maxTokens: 5000,
      reserveOutputTokens: 1000,
      imageTokenEstimate: 1500,
    });
    ledger.appendUser("u1", { frames: [makeFrame(1)] });
    ledger.appendAssistant("a1");
    ledger.appendUser("u2", { frames: [makeFrame(2)] });
    ledger.appendAssistant("a2");
    ledger.appendUser("u3", { frames: [makeFrame(3)] });
    expect(ledger.stats().needsPrefill).toBe(true);

    await expect(
      ledger.warmPrefill(async () => {
        throw new Error("prefill failed");
      }),
    ).rejects.toThrow("prefill failed");
    expect(ledger.stats().needsPrefill).toBe(true);
    expect(ledger.stats().prefillCount).toBe(0);
  });

  it("buildEphemeralView leaves ledger turns and prefixEpoch 100% untouched", () => {
    const ledger = new PrefixLedger("System");
    ledger.appendUser("Hello", { timestampMs: 1000 });
    ledger.appendAssistant("Hi there", { timestampMs: 2000 });

    const beforeMessages = JSON.stringify(ledger.buildMessages());
    const beforeStats = ledger.stats();

    const probe = ledger.buildEphemeralView("Idle screen check", [
      makeFrame(99, 3000),
    ]);
    expect(probe).toHaveLength(4);
    expect(probe[3]?.role).toBe("user");
    expect(Array.isArray(probe[3]?.content)).toBe(true);

    expect(JSON.stringify(ledger.buildMessages())).toBe(beforeMessages);
    expect(ledger.stats()).toEqual(beforeStats);
    expect(ledger.prefixEpoch).toBe(0);
  });

  it("prunes older inline images while keeping recent frames and optional initial frame", () => {
    const ledger = new PrefixLedger("System", {
      keepInitialFrame: true,
    });
    for (let i = 1; i <= 5; i += 1) {
      ledger.appendUser(`Frame turn ${String(i)}`, {
        frames: [makeFrame(i)],
        timestampMs: 1000 * i,
      });
      ledger.appendAssistant(`Ack ${String(i)}`, {
        timestampMs: 1000 * i + 50,
      });
    }

    expect(ledger.stats().attachedImages).toBe(5);
    expect(ledger.prefixEpoch).toBe(0);

    // Keep most recent 2 frames (seq 4, 5) + initial frame (seq 1) -> prunes seq 2 and 3.
    const pruned = ledger.pruneOlderImages(2);
    expect(pruned).toBe(2);
    expect(ledger.stats().attachedImages).toBe(3);
    expect(ledger.prefixEpoch).toBe(1);
    expect(ledger.stats().needsPrefill).toBe(true);

    // Turn for seq 2 and seq 3 have archived text markers and no inline data URLs.
    expect(ledger.turns[2]?.text).toContain("[archived frame seq=2]");
    expect(ledger.turns[4]?.text).toContain("[archived frame seq=3]");
    expect(ledger.turns[0]?.frames[0]?.dataUrl).toContain("FRAME_1");
    expect(ledger.turns[6]?.frames[0]?.dataUrl).toContain("FRAME_4");
    expect(ledger.turns[8]?.frames[0]?.dataUrl).toContain("FRAME_5");

    // Re-running pruneOlderImages(2) is idempotent.
    const prunedAgain = ledger.pruneOlderImages(2);
    expect(prunedAgain).toBe(0);
    expect(ledger.prefixEpoch).toBe(1);
  });

  it("clamps effective max model length when serverMaxLen >= 4096 and ignores invalid/too-small values", () => {
    const ledger = new PrefixLedger("System", {
      maxTokens: 131_072,
      reserveOutputTokens: 4096,
    });
    expect(ledger.stats().effectiveMaxTokens).toBe(131_072);
    expect(ledger.stats().inputBudget).toBe(126_976);

    // Null / undefined / < 4096 ignored.
    expect(ledger.clampMaxModelLen(null)).toBe(131_072);
    expect(ledger.clampMaxModelLen(undefined)).toBe(131_072);
    expect(ledger.clampMaxModelLen(2048)).toBe(131_072);
    expect(ledger.clampMaxModelLen(Number.NaN)).toBe(131_072);

    // Clamps to server limit when smaller than configured.
    expect(ledger.clampMaxModelLen(32_768)).toBe(32_768);
    expect(ledger.stats().effectiveMaxTokens).toBe(32_768);
    expect(ledger.stats().inputBudget).toBe(28_672);

    // Does not exceed configured maxTokens.
    expect(ledger.clampMaxModelLen(262_144)).toBe(131_072);
    expect(ledger.stats().effectiveMaxTokens).toBe(131_072);
  });

  it("records prompt & cached token usage across OpenAI, vLLM, and TokenUsage schemas", () => {
    const ledger = new PrefixLedger("System");

    // OpenAI / vLLM prompt_tokens_details.cached_tokens
    ledger.recordUsage({
      prompt_tokens: 10_000,
      prompt_tokens_details: { cached_tokens: 8_500 },
    });
    expect(ledger.stats().lastPromptTokens).toBe(10_000);
    expect(ledger.stats().lastCachedTokens).toBe(8_500);
    expect(ledger.stats().cacheHitRatio).toBeCloseTo(0.85, 5);

    // DeepSeek / vLLM prompt_cache_hit_tokens
    ledger.recordUsage({
      prompt_tokens: 4_000,
      prompt_cache_hit_tokens: 3_000,
    });
    expect(ledger.stats().lastPromptTokens).toBe(4_000);
    expect(ledger.stats().lastCachedTokens).toBe(3_000);
    expect(ledger.stats().cacheHitRatio).toBeCloseTo(0.75, 5);

    // Skydive TokenUsage format with out-of-range cached clamped safely.
    ledger.recordUsage({
      inputTokens: 1_000,
      cachedInputTokens: 1_500,
    });
    expect(ledger.stats().lastPromptTokens).toBe(1_000);
    expect(ledger.stats().lastCachedTokens).toBe(1_000);
    expect(ledger.stats().cacheHitRatio).toBe(1);
  });

  it("protects initial turns covered by pinPrefixTokens during eviction", () => {
    const ledger = new PrefixLedger("System", {
      maxTokens: 5000,
      reserveOutputTokens: 1000, // inputBudget = 4000, hard = 3600, target = 2000
      pinPrefixTokens: 900,
      imageTokenEstimate: 900,
    });

    // Pair 0 (~920 tokens) is covered by pinPrefixTokens and must never be evicted.
    ledger.appendUser("Initial pinned context", { frames: [makeFrame(1)] });
    ledger.appendAssistant("Initial pinned reply");

    for (let i = 2; i <= 6; i += 1) {
      ledger.appendUser(`Step ${String(i)}`, { frames: [makeFrame(i)] });
      ledger.appendAssistant(`Ack ${String(i)}`);
    }

    expect(ledger.stats().evictionEvents).toBeGreaterThanOrEqual(1);
    expect(ledger.turns[0]?.text).toBe("Initial pinned context");
    expect(ledger.turns[1]?.text).toBe("Initial pinned reply");
    expect(ledger.turns[2]?.tag).toBe("evicted_summary");
  });
});
