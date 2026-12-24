import { describe, expect, it } from "vitest";
import {
  LEDGER_SUMMARY_ACK_TAG,
  LEDGER_SUMMARY_TAG,
  LiveLedger,
  estimateLiveTextTokens,
  type LedgerImage,
} from "./ledger.js";
import { resolveLiveParams } from "./params.js";

function makeImage(seq: number, ts = 1_000_000 + seq * 100): LedgerImage {
  return {
    seq,
    ts,
    width: 1280,
    height: 800,
    dataUrl: `data:image/jpeg;base64,img_${String(seq)}`,
  };
}

describe("LiveLedger", () => {
  it("estimates ASCII and CJK text tokens plus fixed image budget", () => {
    expect(estimateLiveTextTokens("abcd")).toBe(Math.ceil(4 / 3.5));
    expect(estimateLiveTextTokens("\u4f60\u597d\u4e16\u754c")).toBe(4);
    expect(estimateLiveTextTokens("\u4f60\u597dabcd")).toBe(Math.ceil(2 + 4 / 3.5));

    const ledger = new LiveLedger({
      systemPrompt: "System prompt",
    });
    const baseTokens = ledger.estimateTokens();
    ledger.appendUser("Click button", [makeImage(1), makeImage(2)]);
    expect(ledger.estimateTokens()).toBe(
      baseTokens + estimateLiveTextTokens("Click button") + 2 * 900,
    );
  });

  it("clamps context window to advertised max_model_len and preserves wire prefix identity", () => {
    const ledger = new LiveLedger({
      systemPrompt: "Shared system prompt",
      reserveOutputTokens: 1000,
    });
    expect(ledger.contextWindow).toBe(131_072);
    // Larger advertised max_model_len (e.g. 256K vLLM) stays bounded to 128K active window.
    ledger.setMaxModelLen(262_144);
    expect(ledger.contextWindow).toBe(131_072);
    // Smaller advertised max_model_len clamps below 128K.
    ledger.setMaxModelLen(32_768);
    expect(ledger.contextWindow).toBe(32_768);
    expect(ledger.inputBudget).toBe(31_768);

    ledger.appendUser("First request", [makeImage(1)], { pinned: true });
    ledger.appendAssistant("click 10 20");
    const snap1 = ledger.messages();

    ledger.appendUser("Continuation", [makeImage(2)]);
    ledger.appendAssistant('done "ok"');
    const snap2 = ledger.messages();

    expect(snap1).toHaveLength(3);
    expect(snap2).toHaveLength(5);
    expect(snap2[0]).toBe(snap1[0]);
    expect(snap2[1]).toBe(snap1[1]);
    expect(snap2[2]).toBe(snap1[2]);
  });

  it("supports ephemeral user turns without mutating committed turns on discard", () => {
    const ledger = new LiveLedger({
      systemPrompt: "Shared system prompt",
    });
    ledger.appendUser("Task 1", [makeImage(1)], { pinned: true });
    ledger.appendAssistant('say "Ready"\ndone "ok"');
    const before = JSON.stringify(ledger.messages());

    const withEphemeral = ledger.messagesWithEphemeralUser(
      "Watch probe",
      [makeImage(2)],
      "watch",
    );
    expect(withEphemeral).toHaveLength(4);
    expect(ledger.hasPendingEphemeral).toBe(true);
    expect(JSON.stringify(ledger.messages())).toBe(before);

    ledger.discardEphemeral();
    expect(ledger.hasPendingEphemeral).toBe(false);
    expect(JSON.stringify(ledger.messages())).toBe(before);

    ledger.messagesWithEphemeralUser("Watch alert", [makeImage(3)], "watch");
    expect(ledger.commitEphemeral()).toBe(true);
    expect(ledger.messages()).toHaveLength(4);
  });

  it("evicts at 0.90 down to <= 0.50 keeping pinned prefix intact and a single summary pair (spec §16.1 case 10)", () => {
    let now = 1_700_000_000_000;
    const params = resolveLiveParams({
      contextWindowTokens: 12_000,
      slowMaxTokens: 2_000,
      evictHighRatio: 0.9,
      rolloverIdleRatio: 0.85,
      evictTargetRatio: 0.5,
      imageTokenEstimate: 900,
    });
    const ledger = new LiveLedger({
      systemPrompt: "System prompt for eviction test.",
      params,
      reserveOutputTokens: 2_000,
      clock: () => now,
    });
    // inputBudget = 12_000 - 2_000 = 10_000. High = 9_000, Target = 5_000.
    expect(ledger.inputBudget).toBe(10_000);

    // Pinned opening pair of first task (~920 tokens).
    ledger.appendUser(
      "User request (text): Open browser",
      [makeImage(1, now)],
      { pinned: true, tag: "first_task" },
    );
    now += 200;
    ledger.appendAssistant('open_app "Safari"', { tag: "fast_action" });

    expect(ledger.turns[0]?.pinned).toBe(true);
    expect(ledger.turns[1]?.pinned).toBe(true);

    // Add unpinned turns while staying below 0.90 * 10_000 = 9_000.
    for (let i = 2; i <= 8; i += 1) {
      now += 500;
      ledger.appendUser(
        `Goal: Open browser\nStep: ${String(i)}/36`,
        [makeImage(i, now)],
      );
      now += 100;
      ledger.appendAssistant(`click ${String(i * 10)} ${String(i * 20)}`);
      expect(ledger.evictIfNeeded()).toBe(false);
    }
    expect(ledger.evictions).toBe(0);

    // Push past 9_000 tokens (>= 0.90 * budget).
    for (let i = 9; i <= 11; i += 1) {
      now += 500;
      ledger.appendUser(
        `Goal: Open browser\nStep: ${String(i)}/36`,
        [makeImage(i, now)],
      );
      now += 100;
      ledger.appendAssistant(`click ${String(i * 10)} ${String(i * 20)}`);
    }
    expect(ledger.estimateTokens()).toBeGreaterThanOrEqual(9_000);

    const didEvict = ledger.evictIfNeeded();
    expect(didEvict).toBe(true);
    expect(ledger.evictions).toBe(1);
    expect(ledger.estimateTokens()).toBeLessThanOrEqual(5_000);

    // Verify pinned zone (turns 0 and 1) is intact with its initial screenshot.
    expect(ledger.turns[0]?.pinned).toBe(true);
    expect(ledger.turns[0]?.text).toContain("Open browser");
    expect(ledger.turns[0]?.images).toHaveLength(1);
    expect(ledger.turns[0]?.images[0]?.seq).toBe(1);
    expect(ledger.turns[1]?.pinned).toBe(true);
    expect(ledger.turns[1]?.text).toBe('open_app "Safari"');

    // Verify strictly ONE summary pair right after the pinned zone, with zero images.
    const summaryTurns = ledger.turns.filter(
      (t) => t.tag === LEDGER_SUMMARY_TAG,
    );
    const summaryAckTurns = ledger.turns.filter(
      (t) => t.tag === LEDGER_SUMMARY_ACK_TAG,
    );
    expect(summaryTurns).toHaveLength(1);
    expect(summaryAckTurns).toHaveLength(1);
    expect(ledger.turns[2]?.tag).toBe(LEDGER_SUMMARY_TAG);
    expect(ledger.turns[2]?.images).toHaveLength(0);
    expect(ledger.turns[2]?.text).toContain("click 20 40");
    expect(ledger.turns[3]?.tag).toBe(LEDGER_SUMMARY_ACK_TAG);
    expect(ledger.turns[3]?.images).toHaveLength(0);

    // Push past 0.90 a second time and verify the single summary pair is updated in place.
    for (let i = 12; i <= 18; i += 1) {
      now += 500;
      ledger.appendUser(
        `Goal: Open browser\nStep: ${String(i)}/36`,
        [makeImage(i, now)],
      );
      now += 100;
      ledger.appendAssistant(`scroll 400 400 0 ${String(i * 5)}`);
    }
    expect(ledger.estimateTokens()).toBeGreaterThanOrEqual(9_000);
    expect(ledger.evictIfNeeded()).toBe(true);
    expect(ledger.evictions).toBe(2);
    expect(ledger.estimateTokens()).toBeLessThanOrEqual(5_000);
    expect(
      ledger.turns.filter((t) => t.tag === LEDGER_SUMMARY_TAG),
    ).toHaveLength(1);
    expect(ledger.turns[0]?.pinned).toBe(true);
    expect(ledger.turns[1]?.pinned).toBe(true);
    expect(ledger.turns[2]?.tag).toBe(LEDGER_SUMMARY_TAG);
    expect(ledger.turns[3]?.tag).toBe(LEDGER_SUMMARY_ACK_TAG);
  });

  it("supports idle rollover at 0.85, remote image stripping (>6 -> keep 3 turns), cancel notice, and usage cache ratio", () => {
    const params = resolveLiveParams({
      contextWindowTokens: 12_000,
      slowMaxTokens: 2_000,
    });
    const ledger = new LiveLedger({
      systemPrompt: "System prompt",
      params,
      reserveOutputTokens: 2_000,
    });

    ledger.appendUser("Request 1", [makeImage(1)], { pinned: true });
    ledger.appendAssistant("click 1 1");

    // 8 more image turns -> 9 * 900 = 8100 + text -> put between 8500 and 8999.
    for (let i = 2; i <= 9; i += 1) {
      ledger.appendUser(
        `Goal: test ${"x".repeat(180)}`,
        [makeImage(i)],
      );
      ledger.appendAssistant(`move ${String(i)} ${String(i)}`);
    }
    const tokens = ledger.estimateTokens();
    expect(tokens).toBeGreaterThanOrEqual(8_500);
    expect(tokens).toBeLessThan(9_000);

    // Below 0.90 so evictIfNeeded does not fire, but rolloverIfIdle (>= 0.85) does.
    expect(ledger.evictIfNeeded()).toBe(false);
    expect(ledger.rolloverIfIdle()).toBe(true);
    expect(ledger.needsPrefill).toBe(true);
    expect(ledger.estimateTokens()).toBeLessThanOrEqual(5_000);
    ledger.markPrefilled();
    expect(ledger.needsPrefill).toBe(false);

    // Remote image stripping: add turns until > 6 images are attached.
    for (let i = 20; i <= 26; i += 1) {
      ledger.appendUser(`Turn ${String(i)}`, [makeImage(i)]);
      ledger.appendAssistant("noop");
    }
    expect(ledger.stats().attachedImages).toBeGreaterThan(6);
    const stripped = ledger.stripImagesForRemote(6, 3);
    expect(stripped).toBeGreaterThan(0);
    expect(ledger.stats().attachedImages).toBe(3);

    // User cancel notice + usage tracking.
    ledger.appendCancelNotice("user_stop");
    expect(ledger.lastRole).toBe("assistant");
    expect(ledger.turns[ledger.turns.length - 2]?.text).toContain("user_stop");

    ledger.recordUsage({
      promptTokens: 2000,
      cachedTokens: 1500,
      completionTokens: 50,
    });
    expect(ledger.cacheHitRatio).toBeCloseTo(0.75, 5);
  });

  it("preserves mid-task KV-cache prefix during evictIfNeeded and prunes excess local images only at rolloverIfIdle", () => {
    const ledger = new LiveLedger({
      systemPrompt: "Shared local vLLM system prompt",
      params: resolveLiveParams({
        contextWindowTokens: 48_000,
        localImageStripThreshold: 6,
        localImageKeepTurns: 3,
      }),
    });

    // Pinned opening turn with initial screenshot.
    ledger.appendUser("Initial task", [makeImage(1)], { pinned: true });
    ledger.appendAssistant("click 100 100");
    const pinnedSnap = ledger.messages();

    // Even when attached images exceed localImageStripThreshold mid-task (below 48K token watermark),
    // evictIfNeeded() does NOT strip images so vLLM's active-burst KV-cache prefix stays 100% intact.
    for (let i = 2; i <= 7; i += 1) {
      ledger.appendUser(`Step ${String(i)}`, [makeImage(i)]);
      ledger.appendAssistant(`click ${String(i * 10)} 100`);
      expect(ledger.evictIfNeeded()).toBe(false);
    }
    expect(ledger.prefixEpoch).toBe(0);
    expect(ledger.stats().attachedImages).toBe(7);

    // At end-of-task idle rollover, rolloverIfIdle() prunes older unpinned images down to keepTurns (3) + pinned (1) = 4.
    expect(ledger.rolloverIfIdle()).toBe(true);
    expect(ledger.prefixEpoch).toBe(1);
    expect(ledger.needsPrefill).toBe(true);
    expect(ledger.stats().attachedImages).toBe(4);

    // Pinned opening turn wire object remains byte-identical across idle image pruning.
    const afterPruneSnap = ledger.messages();
    expect(afterPruneSnap[0]).toBe(pinnedSnap[0]);
    expect(afterPruneSnap[1]).toBe(pinnedSnap[1]);
    expect(ledger.turns[0]?.images).toHaveLength(1);
    expect(ledger.turns[0]?.images[0]?.seq).toBe(1);

    // Next turns below threshold do NOT trigger idle pruning.
    ledger.appendUser("Step 8", [makeImage(8)]);
    ledger.appendAssistant("click 80 100");
    expect(ledger.rolloverIfIdle()).toBe(false);
    expect(ledger.prefixEpoch).toBe(1);
    expect(ledger.stats().attachedImages).toBe(5);
  });

  it("supports setSystemPrompt hot-switch without churning prefixEpoch when unchanged and preserves unique facts/img seqs in compacted summaries", () => {
    const ledger = new LiveLedger({
      systemPrompt: "Prompt macOS",
      params: resolveLiveParams({
        contextWindowTokens: 6_000,
        slowMaxTokens: 1_000,
        evictHighRatio: 0.85,
        evictTargetRatio: 0.5,
        imageTokenEstimate: 900,
      }),
      reserveOutputTokens: 1_000,
    });
    ledger.appendUser("User request: order rabbit=bread", [makeImage(1)]);
    ledger.appendAssistant("click 100 100");
    ledger.recordUsage({
      promptTokens: 500,
      cachedTokens: 400,
      completionTokens: 20,
    });

    // Idempotent setSystemPrompt keeps prefixEpoch and cachedTokens intact.
    expect(ledger.setSystemPrompt("Prompt macOS")).toBe(false);
    expect(ledger.prefixEpoch).toBe(0);
    expect(ledger.needsPrefill).toBe(false);
    expect(ledger.lastUsage?.cachedTokens).toBe(400);

    // Changing system prompt bumps prefixEpoch and requests prefill.
    expect(ledger.setSystemPrompt("Prompt Windows")).toBe(true);
    expect(ledger.systemPrompt).toBe("Prompt Windows");
    expect(ledger.prefixEpoch).toBe(1);
    expect(ledger.needsPrefill).toBe(true);
    expect(ledger.lastUsage?.cachedTokens).toBeUndefined();

    // Push past high watermark so turn 1 evicts into summary; verify rabbit=bread and [img seq=1] survive.
    for (let i = 2; i <= 7; i += 1) {
      ledger.appendUser(`Goal: deliver\nLive notes:\n  - cue_${String(i)}`, [
        makeImage(i),
      ]);
      ledger.appendAssistant(`click ${String(i * 20)} 200`);
    }
    expect(ledger.evictIfNeeded()).toBe(true);
    const summaryTurn = ledger.turns.find((t) => t.tag === LEDGER_SUMMARY_TAG);
    expect(summaryTurn?.text).toContain("rabbit=bread");
    expect(summaryTurn?.text).toContain("[img seq=1]");
  });
});
