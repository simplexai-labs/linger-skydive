import { describe, expect, it, vi } from "vitest";
import {
  resolveProviderProfile,
  TokenBudgetGuard,
} from "../packages/core/src/models/provider-matrix.js";
import {
  FrameDedupClient,
  FrameDedupMissingKeysError,
  LINGER_BLOB_PREFIX,
  SessionBlobCache,
  computeFrameBlobKey,
  hydrateDedupRequest,
} from "../packages/core/src/models/frame-dedup.js";
import {
  FailoverModelAdapter,
  isDefaultFailoverError,
} from "../packages/core/src/models/failover-adapter.js";
import {
  SkydiveModelError,
  type ModelAdapter,
  type PlannerTurnInput,
} from "../packages/core/src/models/adapters.js";
import type { ChatWireMessage } from "../packages/core/src/context/prefix-ledger.js";

function makePlannerInput(turnId = "turn-1"): PlannerTurnInput {
  return {
    turnId,
    userText: "Click Save",
    mode: "drive",
    coordinateSpace: "norm1000",
  };
}

async function collectStream(
  iterable: AsyncIterable<string>,
): Promise<string[]> {
  const out: string[] = [];
  for await (const chunk of iterable) {
    out.push(chunk);
  }
  return out;
}

describe("ProviderCapabilityMatrix & resolveProviderProfile", () => {
  it("classifies local vLLM loopback, PolyStrata, and cloud providers deterministically", () => {
    const localIpv4 = resolveProviderProfile(
      "openai-compatible",
      "http://127.0.0.1:8000/v1",
    );
    expect(localIpv4.key).toBe("local-vllm");
    expect(localIpv4.prefixCacheMode).toBe("automatic");
    expect(localIpv4.structuredOutputMode).toBe("guided_json");
    expect(localIpv4.allowProactiveWatchByDefault).toBe(true);
    expect(localIpv4.supportsDualTemplatePrefill).toBe(true);

    const localIpv6 = resolveProviderProfile(
      "openai-compatible",
      "http://[::1]:8000/v1",
    );
    expect(localIpv6.key).toBe("local-vllm");

    for (const lanUrl of [
      "http://192.168.10.118:3425/v1",
      "http://10.0.0.8:8000/v1",
      "http://172.16.4.2:8000/v1",
      "http://gpu-server.local:3425/v1",
    ]) {
      const lanProfile = resolveProviderProfile("openai-compatible", lanUrl);
      expect(lanProfile.key).toBe("local-vllm");
      expect(lanProfile.prefixCacheMode).toBe("automatic");
      expect(lanProfile.supportsDualTemplatePrefill).toBe(true);
      expect(lanProfile.allowProactiveWatchByDefault).toBe(true);
      expect(lanProfile.maxInlineFrames).toBe(16);
      expect(lanProfile.pruneImagesAfterTask).toBe(false);
    }

    const publicCompat = resolveProviderProfile(
      "openai-compatible",
      "https://api.thirdparty-inference.example/v1",
    );
    expect(publicCompat.key).toBe("openai-compatible");
    expect(publicCompat.prefixCacheMode).toBe("unverified");
    expect(publicCompat.supportsDualTemplatePrefill).toBe(false);

    const localHost = resolveProviderProfile(
      "openai",
      "http://localhost:11434/v1",
    );
    expect(localHost.key).toBe("local-vllm");

    const polystrata = resolveProviderProfile(
      "openai-compatible",
      "https://infer.polystrata.ai/v1",
    );
    expect(polystrata.key).toBe("polystrata");
    expect(polystrata.supportsDualTemplatePrefill).toBe(true);
    expect(polystrata.allowProactiveWatchByDefault).toBe(true);

    const openai = resolveProviderProfile("openai");
    expect(openai.key).toBe("openai");
    expect(openai.prefixCacheMode).toBe("automatic");
    expect(openai.structuredOutputMode).toBe("json_schema");
    expect(openai.allowProactiveWatchByDefault).toBe(false);
    expect(openai.pruneImagesAfterTask).toBe(true);

    const anthropic = resolveProviderProfile("anthropic");
    expect(anthropic.key).toBe("anthropic");
    expect(anthropic.prefixCacheMode).toBe("explicit_breakpoints");
    expect(anthropic.structuredOutputMode).toBe("tool_use");
    expect(anthropic.allowProactiveWatchByDefault).toBe(false);

    const gemini = resolveProviderProfile("gemini");
    expect(gemini.key).toBe("gemini");
    expect(gemini.structuredOutputMode).toBe("response_schema");

    const codex = resolveProviderProfile("codex-cli");
    expect(codex.key).toBe("codex-cli");
    expect(codex.allowProactiveWatchByDefault).toBe(false);

    // Spoofed path/query containing "localhost" or "polystrata" MUST NOT elevate remote proxy.
    const genericRemote = resolveProviderProfile(
      "openai-compatible",
      "https://proxy.example.com/localhost/polystrata/v1",
    );
    expect(genericRemote.key).toBe("openai-compatible");
    expect(genericRemote.prefixCacheMode).toBe("unverified");
    expect(genericRemote.allowProactiveWatchByDefault).toBe(false);
  });
});

describe("TokenBudgetGuard", () => {
  it("enforces per-task and daily caps with UTC day rollover", () => {
    let now = Date.UTC(2026, 11, 23, 23, 55, 0); // 2026-12-23T23:55:00Z
    const guard = new TokenBudgetGuard({
      taskTokenBudget: 1_000,
      dailyTokenBudget: 2_500,
      nowMs: () => now,
    });

    expect(guard.checkBudget().allowed).toBe(true);
    expect(guard.checkBudget().utcDayKey).toBe("2026-12-23");

    // Task 1 consumes 600, then 400 -> hits task cap.
    expect(guard.recordTokens(600).allowed).toBe(true);
    expect(guard.checkBudget(401).allowed).toBe(false);
    expect(guard.checkBudget(400).allowed).toBe(true);
    const hitTask = guard.recordTokens(400);
    expect(hitTask.allowed).toBe(false);
    expect(hitTask.reason).toBe("task_budget_exceeded");

    // Resetting task clears task counter but preserves daily total (1000).
    guard.resetTask();
    expect(guard.checkBudget().allowed).toBe(true);
    expect(guard.checkBudget().dailyTokensUsed).toBe(1_000);

    // Task 2 consumes 1000 -> daily = 2000.
    guard.recordTokens(1_000);
    guard.resetTask();

    // Task 3 consumes 500 -> hits daily cap (2500) before task cap (1000).
    const hitDaily = guard.recordTokens(500);
    expect(hitDaily.allowed).toBe(false);
    expect(hitDaily.reason).toBe("daily_budget_exceeded");
    expect(hitDaily.dailyTokensUsed).toBe(2_500);

    // Advance clock past UTC midnight -> daily counter resets cleanly.
    now = Date.UTC(2026, 11, 24, 0, 1, 0); // 2026-12-24T00:01:00Z
    guard.resetTask();
    const afterRollover = guard.checkBudget();
    expect(afterRollover.allowed).toBe(true);
    expect(afterRollover.utcDayKey).toBe("2026-12-24");
    expect(afterRollover.dailyTokensUsed).toBe(0);
    expect(afterRollover.taskTokensUsed).toBe(0);
  });

  it("constructs directly from a resolved provider profile", () => {
    const profile = resolveProviderProfile("openai");
    const guard = TokenBudgetGuard.fromProfile(profile);
    const status = guard.checkBudget();
    expect(status.taskTokenBudget).toBe(profile.defaultTaskTokenBudget);
    expect(status.dailyTokenBudget).toBe(profile.defaultDailyTokenBudget);
  });
});

describe("FrameDedupClient & SessionBlobCache", () => {
  const imgA = "data:image/jpeg;base64,IMAGE_A_BYTES_111111";
  const imgB = "data:image/jpeg;base64,IMAGE_B_BYTES_222222";
  const imgC = "data:image/jpeg;base64,IMAGE_C_BYTES_333333";

  function makeMessages(urls: readonly string[]): ChatWireMessage[] {
    return [
      { role: "system", content: "System" },
      {
        role: "user",
        content: [
          { type: "text", text: "Inspect frames" },
          ...urls.map((url) => ({
            type: "image_url" as const,
            image_url: { url },
          })),
        ],
      },
    ];
  }

  it("deduplicates confirmed frames, hydrates exact bytes on server, and isolates concurrent sessions", () => {
    const cache = new SessionBlobCache({
      maxSessions: 4,
      maxImagesPerSession: 8,
      sessionTtlMs: 60_000,
    });
    const clientA = new FrameDedupClient();

    const rawMsgs = makeMessages([imgA, imgB]);
    const first = clientA.compressMessages(rawMsgs);
    expect(first.uploadedKeys).toHaveLength(2);
    expect(first.reusedKeys).toHaveLength(0);

    // Server hydrates session A and stores both frames.
    const hydrated1 = hydrateDedupRequest(cache, "session-A", {
      model: "qwen",
      messages: first.messages,
    });
    expect(hydrated1.ok).toBe(true);
    if (!hydrated1.ok) throw new Error("expected ok");
    expect(hydrated1.storedCount).toBe(2);
    expect(hydrated1.hydratedCount).toBe(0);
    // blob_key must be stripped before upstream forwarding.
    const userParts1 = hydrated1.body.messages[1]?.content;
    expect(Array.isArray(userParts1)).toBe(true);
    if (Array.isArray(userParts1)) {
      const part1 = userParts1[1];
      expect(part1?.type).toBe("image_url");
      if (part1?.type === "image_url") {
        expect(part1.image_url.url).toBe(imgA);
        expect("blob_key" in part1.image_url).toBe(false);
      }
    }

    clientA.confirmUploaded(first.uploadedKeys);

    // Second request from session A sends linger-blob://<sha24> placeholders.
    const second = clientA.compressMessages(makeMessages([imgA, imgB]));
    expect(second.uploadedKeys).toHaveLength(0);
    expect(second.reusedKeys).toEqual([
      computeFrameBlobKey(imgA),
      computeFrameBlobKey(imgB),
    ]);
    const secondParts = second.messages[1]?.content;
    if (Array.isArray(secondParts) && secondParts[1]?.type === "image_url") {
      expect(secondParts[1].image_url.url).toBe(
        `${LINGER_BLOB_PREFIX}${computeFrameBlobKey(imgA)}`,
      );
    }

    // Session A hydrates back to exact original bytes.
    const hydrated2 = hydrateDedupRequest(cache, "session-A", {
      messages: second.messages,
    });
    expect(hydrated2.ok).toBe(true);
    if (hydrated2.ok) {
      expect(hydrated2.hydratedCount).toBe(2);
      const parts = hydrated2.body.messages[1]?.content;
      expect(Array.isArray(parts)).toBe(true);
      if (Array.isArray(parts)) {
        const p1 = parts[1];
        const p2 = parts[2];
        if (p1?.type === "image_url") expect(p1.image_url.url).toBe(imgA);
        if (p2?.type === "image_url") expect(p2.image_url.url).toBe(imgB);
      }
    }

    // SECURITY INVARIANT: Session B MUST NOT be able to hydrate Session A's blobs!
    const crossSession = hydrateDedupRequest(cache, "session-B", {
      messages: second.messages,
    });
    expect(crossSession.ok).toBe(false);
    if (!crossSession.ok) {
      expect(crossSession.status).toBe(409);
      expect(crossSession.missingKeys).toEqual([
        computeFrameBlobKey(imgA),
        computeFrameBlobKey(imgB),
      ]);
    }
  });

  it("handles 409 missing-key LRU eviction by invalidating ONLY missing keys and retrying once", async () => {
    let now = 1_000_000;
    const cache = new SessionBlobCache({
      maxSessions: 4,
      maxImagesPerSession: 2, // Only 2 images fit per session -> inserting imgC evicts imgA.
      sessionTtlMs: 60_000,
      nowMs: () => now,
    });
    const client = new FrameDedupClient();

    // Upload imgA, imgB, then imgC -> client thinks all 3 are confirmed,
    // but server LRU evicted imgA!
    const keyA = computeFrameBlobKey(imgA);
    const keyB = computeFrameBlobKey(imgB);
    const keyC = computeFrameBlobKey(imgC);

    await client.executeWithDedupRetry(
      makeMessages([imgA, imgB]),
      async (msgs) => {
        const res = hydrateDedupRequest(cache, "s1", { messages: msgs });
        if (!res.ok) throw new FrameDedupMissingKeysError(res.missingKeys);
        return res;
      },
    );

    now += 100;
    await client.executeWithDedupRetry(makeMessages([imgC]), async (msgs) => {
      const res = hydrateDedupRequest(cache, "s1", { messages: msgs });
      if (!res.ok) throw new FrameDedupMissingKeysError(res.missingKeys);
      return res;
    });

    // Server now holds [imgB, imgC]; imgA was evicted.
    expect(cache.get("s1", keyA)).toBeUndefined();
    expect(cache.get("s1", keyB)).toBe(imgB);
    expect(cache.get("s1", keyC)).toBe(imgC);

    // Now send [imgA, imgB]: attempt 0 sends both as linger-blob://, server returns 409 missing [keyA].
    // Client MUST invalidate ONLY keyA (keeping keyB deduplicated!) and retry once.
    const seenAttempts: Array<{
      readonly attempt: number;
      readonly urls: readonly string[];
    }> = [];

    const finalRes = await client.executeWithDedupRetry(
      makeMessages([imgA, imgB]),
      async (msgs, attempt) => {
        const parts = msgs[1]?.content;
        const urls = Array.isArray(parts)
          ? parts
              .filter((p) => p.type === "image_url")
              .map((p) => p.image_url.url)
          : [];
        seenAttempts.push({ attempt, urls });

        const hydrated = hydrateDedupRequest(cache, "s1", { messages: msgs });
        if (!hydrated.ok) {
          throw new FrameDedupMissingKeysError(hydrated.missingKeys);
        }
        return hydrated;
      },
    );

    expect(finalRes.ok).toBe(true);
    expect(seenAttempts).toHaveLength(2);
    // Attempt 0 sent placeholders for both A and B.
    expect(seenAttempts[0]?.urls).toEqual([
      `${LINGER_BLOB_PREFIX}${keyA}`,
      `${LINGER_BLOB_PREFIX}${keyB}`,
    ]);
    // Attempt 1 re-hydrated ONLY imgA, keeping imgB deduplicated!
    expect(seenAttempts[1]?.urls).toEqual([
      imgA,
      `${LINGER_BLOB_PREFIX}${keyB}`,
    ]);
    expect(client.hasKey(keyA)).toBe(true);
    expect(client.hasKey(keyB)).toBe(true);
  });

  it("evicts expired sessions on TTL and oldest sessions when maxSessions is reached", () => {
    let now = 10_000;
    const cache = new SessionBlobCache({
      maxSessions: 2,
      maxImagesPerSession: 4,
      sessionTtlMs: 5_000,
      nowMs: () => now,
    });

    const keyA = computeFrameBlobKey(imgA);
    cache.put("s1", keyA, imgA);
    now += 100;
    cache.put("s2", keyA, imgA);
    now += 100;
    // Inserting s3 evicts LRU s1.
    cache.put("s3", keyA, imgA);
    expect(cache.get("s1", keyA)).toBeUndefined();
    expect(cache.get("s2", keyA)).toBe(imgA);
    expect(cache.get("s3", keyA)).toBe(imgA);

    // Advance past TTL -> all sessions expire.
    now += 10_000;
    expect(cache.get("s2", keyA)).toBeUndefined();
    expect(cache.sessionCount).toBe(0);
  });

  it("retries strictly once on returned 409 response payloads and resets cleanly", async () => {
    const client = new FrameDedupClient();
    const keyA = computeFrameBlobKey(imgA);
    client.confirmUploaded([keyA]);

    let calls = 0;
    const res = await client.executeWithDedupRetry(
      makeMessages([imgA]),
      async () => {
        calls += 1;
        // Always return 409 missing keyA to prove retry is capped at 1.
        return { ok: false, status: 409, missingKeys: [keyA] };
      },
    );
    expect(calls).toBe(2);
    expect(res.status).toBe(409);
    expect(client.hasKey(keyA)).toBe(false);

    client.confirmUploaded([keyA]);
    expect(client.confirmedCount).toBe(1);
    client.reset();
    expect(client.confirmedCount).toBe(0);
  });
});

describe("FailoverModelAdapter", () => {
  function createStubAdapter(opts: {
    readonly id: string;
    readonly provider: ModelAdapter["provider"];
    readonly model: string;
    readonly planStream: ModelAdapter["planStream"];
    readonly decide?: ModelAdapter["decide"];
    readonly prepare?: ModelAdapter["prepare"];
    readonly release?: ModelAdapter["release"];
  }): ModelAdapter {
    return {
      id: opts.id,
      provider: opts.provider,
      model: opts.model,
      supportsVision: true,
      planStream: opts.planStream,
      ...(opts.decide ? { decide: opts.decide } : {}),
      ...(opts.prepare ? { prepare: opts.prepare } : {}),
      ...(opts.release ? { release: opts.release } : {}),
    };
  }

  it("matches default transient network/timeout/502/503/504 errors and excludes auth/config errors", () => {
    expect(isDefaultFailoverError(new Error("HTTP 502 Bad Gateway"))).toBe(
      true,
    );
    expect(
      isDefaultFailoverError(new Error("HTTP 503 Service Unavailable")),
    ).toBe(true);
    expect(isDefaultFailoverError(new Error("HTTP 504 Gateway Timeout"))).toBe(
      true,
    );
    expect(
      isDefaultFailoverError(
        Object.assign(new Error("fetch failed"), {
          cause: { code: "ECONNREFUSED" },
        }),
      ),
    ).toBe(true);
    expect(
      isDefaultFailoverError(
        Object.assign(new Error("upstream"), { status: 503 }),
      ),
    ).toBe(true);

    expect(
      isDefaultFailoverError(
        Object.assign(new Error("Unauthorized"), { status: 401 }),
      ),
    ).toBe(false);
    expect(
      isDefaultFailoverError(
        Object.assign(new Error("Bad request mentioning 503"), { status: 400 }),
      ),
    ).toBe(false);
    expect(
      isDefaultFailoverError(
        new SkydiveModelError("MODEL_CONFIG_ERROR", "Missing API key"),
      ),
    ).toBe(false);
  });

  it("transparently fails over BEFORE emitting any token, sticks to fallback, and supports resetToPrimary()", async () => {
    let primaryCalls = 0;
    let fallbackCalls = 0;

    const primary = createStubAdapter({
      id: "local-vllm",
      provider: "openai-compatible",
      model: "qwen-local",
      async *planStream() {
        primaryCalls += 1;
        if (primaryCalls === 1) {
          throw Object.assign(new Error("503 Service Unavailable"), {
            status: 503,
          });
        }
        yield "click 100 200\ndone\n";
      },
    });

    const fallback = createStubAdapter({
      id: "cloud-openai",
      provider: "openai",
      model: "gpt-4.1",
      async *planStream() {
        fallbackCalls += 1;
        yield "click 500 500\n";
        yield "done\n";
      },
    });

    const reasons: string[] = [];
    const adapter = new FailoverModelAdapter({
      primary,
      fallback,
      onFailover: (reason) => reasons.push(reason),
    });

    expect(adapter.isUsingFallback).toBe(false);
    expect(adapter.model).toBe("qwen-local");

    // Turn 1: primary fails before any delta -> seamless fallback.
    const out1 = await collectStream(
      adapter.planStream(makePlannerInput("t1")),
    );
    expect(out1).toEqual(["click 500 500\n", "done\n"]);
    expect(adapter.isUsingFallback).toBe(true);
    expect(adapter.model).toBe("gpt-4.1");
    expect(reasons).toEqual(["503 Service Unavailable"]);
    expect(primaryCalls).toBe(1);
    expect(fallbackCalls).toBe(1);

    // Turn 2: sticky fallback — primary is NOT called.
    const out2 = await collectStream(
      adapter.planStream(makePlannerInput("t2")),
    );
    expect(out2).toEqual(["click 500 500\n", "done\n"]);
    expect(primaryCalls).toBe(1);
    expect(fallbackCalls).toBe(2);

    // After resetToPrimary(), turn 3 uses primary again.
    adapter.resetToPrimary();
    expect(adapter.isUsingFallback).toBe(false);
    expect(adapter.model).toBe("qwen-local");

    const out3 = await collectStream(
      adapter.planStream(makePlannerInput("t3")),
    );
    expect(out3).toEqual(["click 100 200\ndone\n"]);
    expect(primaryCalls).toBe(2);
    expect(fallbackCalls).toBe(2);
  });

  it("CRITICAL INVARIANT: rethrows without invoking fallback if primary fails AFTER emitting partial output", async () => {
    const onFailover = vi.fn();
    let fallbackCalled = false;

    const primary = createStubAdapter({
      id: "local-vllm",
      provider: "openai-compatible",
      model: "qwen-local",
      async *planStream() {
        yield "click 120 340\n";
        throw Object.assign(new Error("504 Gateway Timeout mid-stream"), {
          status: 504,
        });
      },
    });

    const fallback = createStubAdapter({
      id: "cloud-openai",
      provider: "openai",
      model: "gpt-4.1",
      async *planStream() {
        fallbackCalled = true;
        yield "done\n";
      },
    });

    const adapter = new FailoverModelAdapter({
      primary,
      fallback,
      onFailover,
    });

    const received: string[] = [];
    await expect(async () => {
      for await (const chunk of adapter.planStream(makePlannerInput("t-mid"))) {
        received.push(chunk);
      }
    }).rejects.toThrow("504 Gateway Timeout mid-stream");

    expect(received).toEqual(["click 120 340\n"]);
    expect(fallbackCalled).toBe(false);
    expect(onFailover).not.toHaveBeenCalled();
    expect(adapter.isUsingFallback).toBe(false);
  });

  it("does NOT failover on caller-initiated AbortSignal or non-transient errors", async () => {
    let fallbackCalled = false;
    const controller = new AbortController();
    controller.abort();

    const primary = createStubAdapter({
      id: "local-vllm",
      provider: "openai-compatible",
      model: "qwen-local",
      async *planStream(_input, signal) {
        if (signal?.aborted) {
          throw new Error("503 aborted by caller");
        }
        yield "done\n";
      },
    });

    const fallback = createStubAdapter({
      id: "cloud-openai",
      provider: "openai",
      model: "gpt-4.1",
      async *planStream() {
        fallbackCalled = true;
        yield "done\n";
      },
    });

    const adapter = new FailoverModelAdapter({ primary, fallback });
    await expect(
      collectStream(
        adapter.planStream(makePlannerInput("t-abort"), controller.signal),
      ),
    ).rejects.toThrow("503 aborted by caller");
    expect(fallbackCalled).toBe(false);
    expect(adapter.isUsingFallback).toBe(false);
  });

  it("delegates prepare, release, and decide with failover", async () => {
    const primaryPrepare = vi.fn();
    const fallbackPrepare = vi.fn();
    const primaryRelease = vi.fn();
    const fallbackRelease = vi.fn();

    const primary = createStubAdapter({
      id: "p1",
      provider: "openai-compatible",
      model: "m1",
      async *planStream() {
        yield "done\n";
      },
      prepare: primaryPrepare,
      release: primaryRelease,
      decide: async () => {
        throw Object.assign(new Error("connect ECONNREFUSED"), {
          code: "ECONNREFUSED",
        });
      },
    });

    const fallback = createStubAdapter({
      id: "f1",
      provider: "openai",
      model: "m2",
      async *planStream() {
        yield "done\n";
      },
      prepare: fallbackPrepare,
      release: fallbackRelease,
      decide: async () => ({ score0to4: 1, reason: "safe fallback verdict" }),
    });

    const adapter = new FailoverModelAdapter({ primary, fallback });
    adapter.prepare({ mode: "drive", coordinateSpace: "norm1000" });
    expect(primaryPrepare).toHaveBeenCalledTimes(1);
    expect(fallbackPrepare).toHaveBeenCalledTimes(1);

    expect(typeof adapter.decide).toBe("function");
    const verdict = await adapter.decide?.({
      command: { type: "wait", ms: 100 },
      mode: "drive",
    });
    expect(verdict).toEqual({ score0to4: 1, reason: "safe fallback verdict" });
    expect(adapter.isUsingFallback).toBe(true);

    adapter.release();
    expect(primaryRelease).toHaveBeenCalledTimes(1);
    expect(fallbackRelease).toHaveBeenCalledTimes(1);
  });
});
