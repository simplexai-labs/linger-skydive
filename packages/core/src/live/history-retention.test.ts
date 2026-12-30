import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { describe, expect, it, onTestFinished, vi } from "vitest";
import {
  FakeModelAdapter,
  OpenAICompatibleModelAdapter,
  type PlannerTurnInput,
} from "../models/adapters.js";
import { FailoverModelAdapter } from "../models/failover-adapter.js";
import { DEFAULT_TIMELINE_RETENTION_MS } from "../storage/episodic-timeline.js";
import { SafetyGate } from "../safety/safety-gate.js";
import { SessionMemory } from "../storage/session-memory.js";
import { LiveHistory } from "./history.js";
import { LiveSkydiveHost } from "./host.js";
import { LiveLedger } from "./ledger.js";
import { LiveLoop } from "./loop.js";
import { LiveModelClient } from "./model-client.js";
import { SlowGear } from "./slow-gear.js";
import type { LiveFrame, LiveModel } from "./types.js";

function temporaryStorage(): string {
  const dir = mkdtempSync(path.join(tmpdir(), "skydive-retention-"));
  onTestFinished(() => rmSync(dir, { recursive: true, force: true }));
  return dir;
}

function frame(seq: number, ts: number): LiveFrame {
  return {
    seq,
    ts,
    companionSeq: seq,
    frameGen: 1,
    width: 16,
    height: 16,
    jpeg: new Uint8Array([255, 216, seq, 255, 217]),
  };
}

function completion(content: string): Response {
  const event = JSON.stringify({ choices: [{ delta: { content } }] });
  return new Response(`data: ${event}\n\ndata: [DONE]\n\n`, {
    headers: { "Content-Type": "text/event-stream" },
  });
}

describe("retention across model dispatch and index refresh", () => {
  it.each([
    ["roi_zoom 0 0 12 12", "result"],
    ["run_shell echo hello", "result"],
    ["run_code return 1", "result"],
    ["run_shell echo hello", "safety check"],
  ])(
    "discards the late %s response after a stop during the %s",
    async (directive, stage) => {
      const ac = new AbortController();
      const clock = () => 1000;
      const ledger = new LiveLedger({ clock, systemPrompt: "system" });
      const history = new LiveHistory({ clock, retentionMs: 100 });
      onTestFinished(() => history.close());
      const probe = vi.spyOn(history, "recordProbe");
      const shell = vi.spyOn(history, "recordShellProbe");
      let calls = 0;
      const model: LiveModel = {
        async *streamFast() {
          yield "noop";
        },
        async completeSlow() {
          calls++;
          return {
            content: JSON.stringify({
              goal_met: false,
              keep_running: true,
              next_plan: directive,
            }),
            elapsedMs: 1,
          };
        },
        async prefill() {},
        async detectMaxModelLen() {
          return undefined;
        },
      };
      const safetyGate = new SafetyGate();
      if (stage === "safety check") {
        const assess = safetyGate.assess.bind(safetyGate);
        vi.spyOn(safetyGate, "assess").mockImplementationOnce(
          async (...args) => {
            const verdict = await assess(...args);
            ac.abort();
            return verdict;
          },
        );
      }
      const shellRunner = vi.fn(async () => {
        ac.abort();
        return { ok: true, summary: "late-tool-result" };
      });
      const slow = new SlowGear({
        safetyGate,
        clock,
        model,
        ledger,
        history,
        inspectRoi: async () => {
          ac.abort();
          return {
            jpeg: frame(1, 1000).jpeg,
            width: 12,
            height: 12,
            source: "companion_inspect",
          };
        },
        shellRunner,
        codeRunner: async () => {
          ac.abort();
          return {
            ok: true,
            data: "late-tool-result",
            error: null,
            durationMs: 1,
          };
        },
      });
      await expect(
        slow.reflect({
          goal: "inspect",
          step: 1,
          maxSteps: 3,
          executed: [],
          postFrame: frame(1, 1000),
          warnings: [],
          signal: ac.signal,
        }),
      ).rejects.toMatchObject({ name: "AbortError" });
      expect(ac.signal.aborted).toBe(true);
      expect(calls).toBe(1);
      expect(shellRunner).toHaveBeenCalledTimes(
        stage === "result" && directive.startsWith("run_shell") ? 1 : 0,
      );
      expect(
        ledger.turns.filter((t) => t.tag?.startsWith("slow_tool_")),
      ).toHaveLength(0);
      expect(probe).not.toHaveBeenCalled();
      expect(shell).not.toHaveBeenCalled();
    },
  );
  it.each([Number.NaN, 1_000.95])(
    "normalizes timestamp %s before caching it",
    (timestamp) => {
      let now = 1_000;
      const history = new LiveHistory({ clock: () => now, retentionMs: 100 });
      onTestFinished(() => history.close());
      history.recordUserInput("invalid-time", "typed", timestamp);
      history.recordActions(1, [], timestamp);
      history.recordAssistantReply("answer", timestamp);
      history.recordProbe("example", "query", timestamp);
      expect(history.timeBounds()).toEqual({ from: 1_000, to: 1_000 });
      now += 100;
      expect(history.timeBounds()).toBeUndefined();
      expect(history.userRequestCount).toBe(0);
      expect(history.turnCount).toBe(0);
      expect(history.stats().entryCount).toBe(0);
    },
  );

  it("does not promote a partial voice transcript when an older request expires or on restart", () => {
    let now = 1_000;
    const config = {
      storagePath: temporaryStorage(),
      clock: () => now,
      retentionMs: 100,
    };
    const history = new LiveHistory(config);
    onTestFinished(() => history.close());
    history.recordUserInput("first request");
    history.recordUserInput("incomplete voice", "voice_partial", now + 1);
    expect(history.userRequestCount).toBe(1);
    now += 100;
    expect(history.hasUserRequests).toBe(false);
    history.close();
    const cold = new LiveHistory(config);
    onTestFinished(() => cold.close());
    expect(cold.userRequestCount).toBe(0);
    expect(cold.hasUserRequests).toBe(false);
  });

  it("keeps all 513 remaining turns when one of 514 expires", () => {
    let now = 1_000;
    const history = new LiveHistory({ clock: () => now, retentionMs: 100 });
    onTestFinished(() => history.close());
    for (let i = 1; i <= 514; i++) {
      history.recordUserInput(
        `turn-${String(i)}`,
        "typed",
        now + Number(i > 1),
      );
    }
    now += 100;
    expect(history.turnCount).toBe(513);
    expect(history.recall("recall_history turns 1").entries[0]?.id).toBe(2);
    expect(history.recall("recall_history turns 513").entries[0]?.id).toBe(514);
  });

  it("rechecks the real Slow request body on 502 rescue and drops expired derived counts and bounds", async () => {
    let now = 1_000;
    const clock = () => now;
    const history = new LiveHistory({ clock, retentionMs: 100 });
    onTestFinished(() => history.close());
    history.recordUserInput("vault-marker");
    history.recordFrame(frame(1, now));
    now += 25;
    const ledger = new LiveLedger({ clock, systemPrompt: "system" });
    const sent: string[] = [];
    const model = new LiveModelClient({
      provider: "openai-compatible",
      baseUrl: "http://127.0.0.1:8000/v1",
      model: "qwen4-35b",
      clock,
      frameDedup: false,
      fetchFn: async (_, init) => {
        if (typeof init?.body !== "string")
          return new Response(null, { status: 404 });
        sent.push(init.body);
        if (sent.length === 2) {
          now = 1_100;
          return new Response("bad gateway", { status: 502 });
        }
        return completion(
          JSON.stringify({
            goal_met: sent.length !== 1,
            keep_running: sent.length === 1,
            next_plan: sent.length === 1 ? "recall_history entries 1-2" : "",
            user_reply: "",
          }),
        );
      },
    });
    const slow = new SlowGear({ clock, history, ledger, model });
    await slow.reflect({
      goal: "check history",
      step: 1,
      maxSteps: 3,
      executed: [],
      warnings: [],
      signal: new AbortController().signal,
    });
    expect(sent).toHaveLength(3);
    expect(sent[1]).toContain("vault-marker");
    expect(sent[1]).toContain("data:image/jpeg");
    expect
      .soft(sent[2])
      .not.toMatch(
        /vault-marker|data:image\/jpeg|Timeline window available|2 entry\(s\)/,
      );
    expect
      .soft(JSON.stringify(ledger.messages()))
      .not.toContain("Timeline window available:");
    expect
      .soft(history.vault.recallWindow().formatText())
      .not.toContain("2 entries, 1 frames");
  });

  it.each([
    "fast-400",
    "slow-400",
    "fast-409",
    "fast-503",
    "slow-503",
    "slow-projected-503",
    "slow-reasoning",
    "prefill-503",
    "prefill-dual",
    "responses-400",
    "anthropic-400",
    "cancel-400",
    "fast-overflow",
    "slow-overflow-async",
    "anthropic-overflow",
    "responses-overflow",
  ])(
    "revalidates expiring text and JPEG before dispatching %s",
    async (route) => {
      let now = 1_000;
      const clock = () => now;
      const abort = new AbortController();
      const ledger = new LiveLedger({ clock, systemPrompt: "old-digest" });
      ledger.setSystemPromptExpiry({
        at: 1_100,
        refresh: () => {
          ledger.setSystemPrompt("current-digest");
        },
      });
      ledger.appendUser(
        "expired-copy",
        [
          {
            seq: 1,
            ts: now,
            width: 16,
            height: 16,
            dataUrl: "data:image/jpeg;base64,VGltZWxpbmU=",
          },
        ],
        { timelineExpiry: { at: 1_100 } },
      );
      ledger.appendAssistant("next");
      ledger.appendUser("keep this task", [
        {
          seq: 2,
          ts: now + 1,
          width: 16,
          height: 16,
          dataUrl: "data:image/jpeg;base64,RnJlc2g=",
        },
      ]);
      const sent: string[] = [];
      const fetchFn: typeof fetch = async (_, init) => {
        if (typeof init?.body !== "string")
          return new Response(null, { status: 404 });
        sent.push(init.body);
        if (sent.length === 1) {
          if (!route.endsWith("async")) now += 100;
          if (route.startsWith("cancel")) abort.abort();
          if (route.includes("overflow"))
            return new Response("context_length_exceeded", { status: 400 });
          if (route === "fast-409")
            return Response.json({ missingKeys: [] }, { status: 409 });
          if (route === "slow-reasoning")
            return completion("<think>expired-copy</think>");
          if (route === "prefill-dual") return completion("ok");
          if (route.endsWith("503"))
            return new Response("unavailable", { status: 503 });
          return new Response(
            "unsupported temperature stream_options response_format",
            { status: 400 },
          );
        }
        if (route.startsWith("anthropic"))
          return Response.json({ content: [{ type: "text", text: "ok" }] });
        if (route.startsWith("responses"))
          return Response.json({ output_text: "ok" });
        return completion("ok");
      };
      const endpoint = {
        baseUrl: "http://127.0.0.1:8000/v1",
        model: "qwen4-35b",
        provider: "openai-compatible",
        fetchFn,
      };
      const model = new LiveModelClient({
        ...endpoint,
        clock,
        frameDedup: route === "fast-409",
        onContextOverflow: async ({ messages }) => {
          const copy = structuredClone(messages);
          await Promise.resolve();
          if (route.endsWith("async")) now += 100;
          return copy;
        },
        wireProtocol: route.startsWith("anthropic")
          ? "anthropic"
          : route.startsWith("responses")
            ? "openai-responses"
            : "openai-chat",
        fallbacks: route.endsWith("503")
          ? [{ ...endpoint, baseUrl: "http://127.0.0.1:8001/v1" }]
          : [],
      });
      const snapshot =
        route === "slow-projected-503"
          ? ledger.messagesForSlowView({ maxRecentImages: 1 }).messages
          : ledger.messages();
      if (route.startsWith("cancel")) {
        await expect(
          model.collectFast(snapshot, abort.signal),
        ).rejects.toThrow();
        expect(sent).toHaveLength(1);
        return;
      }
      if (route.startsWith("prefill"))
        await model.prefill(snapshot, abort.signal, {
          priority: "background",
          skipSlowPrefill: route !== "prefill-dual",
        });
      else if (route.startsWith("slow"))
        await model.completeSlow(snapshot, abort.signal);
      else await model.collectFast(snapshot, abort.signal);
      expect(sent).toHaveLength(2);
      expect(sent[0]).toContain("old-digest");
      expect(sent[0]).toContain("expired-copy");
      if (route !== "slow-projected-503")
        expect(sent[0]).toContain("VGltZWxpbmU=");
      expect(sent[1]).not.toMatch(/old-digest|expired-copy|VGltZWxpbmU=/);
      expect(sent[1]).toContain("current-digest");
      expect(sent[1]).toContain("keep this task");
      expect(sent[1]).toContain("RnJlc2g=");
    },
  );

  it("revalidates a fallback adapter and a prefill cancelled by digest refresh", async () => {
    let now = 1_000;
    const clock = () => now;
    let fallback: PlannerTurnInput | undefined;
    const ledger = new LiveLedger({ clock, systemPrompt: "old" });
    ledger.setSystemPromptExpiry({
      at: 1_100,
      refresh: () => {
        ledger.setSystemPrompt("new");
      },
    });
    ledger.appendUser(
      "stale",
      [
        {
          seq: 1,
          ts: now,
          width: 16,
          height: 16,
          dataUrl: "data:image/jpeg;base64,VGltZWxpbmU=",
        },
      ],
      { timelineExpiry: { at: 1_100 } },
    );
    let sent = 0;
    const client = new LiveModelClient({
      provider: "openai-compatible",
      baseUrl: "http://127.0.0.1:8000/v1",
      model: "qwen4-35b",
      clock,
      frameDedup: false,
      fetchFn: async (_, init) => {
        if (typeof init?.body !== "string")
          return new Response(null, { status: 404 });
        sent++;
        now += 100;
        return new Response("unavailable", { status: 503 });
      },
      fallbackAdapters: [
        new FakeModelAdapter({
          model: "fake-fallback",
          scriptedLines(input) {
            fallback = input;
            return ["done"];
          },
        }),
      ],
    });
    await client.collectFast(ledger.messages(), new AbortController().signal);
    expect(fallback?.systemPrompt).toBe("new");
    expect(fallback?.userText).not.toContain("stale");
    expect(fallback?.frameJpeg).toBeUndefined();
    const controller = new AbortController();
    ledger.setSystemPromptExpiry({
      at: 1_200,
      refresh: () => controller.abort(),
    });
    const snapshot = ledger.messages();
    now += 100;
    await expect(
      client.prefill(snapshot, controller.signal),
    ).rejects.toMatchObject({ name: "AbortError" });
    expect(sent).toBe(1);
  });
});

describe("timeline-derived retries", () => {
  it.each(["direct", "rescue", "ordinary", "watch"] as const)(
    "preserves current %s output without archiving a recalled line under a new timestamp",
    async (route) => {
      let now = 1_000;
      const clock = () => now;
      const config = {
        clock,
        retentionMs: 100,
        storagePath: temporaryStorage(),
      };
      const history = new LiveHistory(config);
      onTestFinished(() => history.close());
      if (route !== "ordinary") history.recordUserInput("old-user-line");
      now += 25;
      const ledger = new LiveLedger({ clock, systemPrompt: "system" });
      let calls = 0;
      let plan = "keep this independent plan";
      const model = new LiveModelClient({
        provider: "openai-compatible",
        baseUrl: "http://127.0.0.1:8000/v1",
        model: "qwen4-35b",
        clock,
        frameDedup: false,
        fetchFn: async (_, init) => {
          if (typeof init?.body !== "string")
            return new Response(null, { status: 404 });
          calls++;
          if (route !== "ordinary" && calls === 1)
            return completion(
              JSON.stringify({
                goal_met: false,
                keep_running: true,
                next_plan: "recall_history entries 1",
              }),
            );
          if (route === "rescue" && calls === 2)
            return completion("invalid JSON");
          if (route === "watch" && calls === 2)
            return completion(JSON.stringify({ goal_met: true }));
          if (route !== "ordinary") {
            const { messages } = JSON.parse(init.body) as {
              messages: { content: string }[];
            };
            const echoedLine = messages
              .flatMap((m) => m.content.split("\n"))
              .find((line) => line.includes("old-user-line"));
            expect(echoedLine).toContain("user_input");
            plan = echoedLine!.trim();
            now = route === "rescue" ? 1_099 : 1_100;
          }
          if (route === "watch")
            return completion(
              JSON.stringify({ active_watches: [plan], continue_watch: true }),
            );
          return completion(
            JSON.stringify({
              goal_met: false,
              keep_running: true,
              next_plan: plan,
              user_reply: "current delivery",
            }),
          );
        },
      });
      const slow = new SlowGear({ clock, history, ledger, model });
      const signal = new AbortController().signal;
      const { decision } = await slow.reflect({
        goal: "check history",
        step: 1,
        maxSteps: 3,
        executed: [],
        warnings: [],
        signal,
      });
      if (route === "watch") {
        const cleanup = await slow.cleanupProactiveWatches({
          alert: "check",
          watches: ["read"],
          signal,
        });
        expect(cleanup?.remainingActiveWatches).toEqual([plan]);
      } else {
        expect(decision).toMatchObject({
          shouldContinue: true,
          nextActionPlan: plan,
          userReply: "current delivery",
        });
      }
      now = 1_100;
      expect(JSON.stringify(ledger.messages())).not.toContain("old-user-line");
      const checkArchive = (store: LiveHistory) => {
        expect
          .soft(store.vault.recallWindow().formatText())
          .not.toContain("old-user-line");
        expect.soft(store.sessionSummary()).not.toContain("old-user-line");
        const last = store.vault
          .recallWindow()
          .entries.filter((item) => item.kind === "arbiter_decision")
          .at(-1);
        expect.soft(last?.details).toMatchObject({
          summary:
            route === "ordinary"
              ? plan
              : route === "watch"
                ? "completed"
                : "continue",
        });
      };
      checkArchive(history);
      history.close();
      const cold = new LiveHistory(config);
      onTestFinished(() => cold.close());
      checkArchive(cold);
    },
  );

  it.each(["reflect", "watch"] as const)(
    "expires invalid %s replies before JSON rescue and compaction",
    async (route) => {
      let now = 1_000;
      const clock = () => now;
      const history = new LiveHistory({ clock, retentionMs: 100 });
      onTestFinished(() => history.close());
      history.recordUserInput("vault-marker");
      now += 25;
      const ledger = new LiveLedger({ clock, systemPrompt: "system" });
      const requests: string[] = [];
      const invalidAt = route === "reflect" ? 2 : 3;
      const model = new LiveModelClient({
        provider: "openai-compatible",
        baseUrl: "http://127.0.0.1:8000/v1",
        model: "qwen4-35b",
        clock,
        frameDedup: false,
        fetchFn: async (_, init) => {
          if (typeof init?.body !== "string")
            return new Response(null, { status: 404 });
          requests.push(init.body);
          if (requests.length === invalidAt) {
            const { messages } = JSON.parse(init.body) as {
              messages: { content: string }[];
            };
            const echo = messages
              .flatMap((m) => m.content.split("\n"))
              .find((line) => line.includes("vault-marker"));
            expect(echo).toBeDefined();
            now = 1_100;
            return completion(echo!);
          }
          return completion(
            JSON.stringify(
              requests.length === 1
                ? {
                    goal_met: false,
                    keep_running: true,
                    next_plan: "recall_history entries 1",
                  }
                : requests.length > invalidAt && route === "watch"
                  ? { continue_watch: false }
                  : { goal_met: true, keep_running: false, next_plan: "" },
            ),
          );
        },
      });
      const slow = new SlowGear({ clock, history, ledger, model });
      const signal = new AbortController().signal;
      await slow.reflect({
        goal: "check history",
        step: 1,
        maxSteps: 3,
        executed: [],
        warnings: [],
        signal,
      });
      if (route === "watch") {
        await slow.cleanupProactiveWatches({
          alert: "check",
          watches: ["read"],
          signal,
        });
      }
      expect(requests).toHaveLength(invalidAt + 1);
      expect(requests[invalidAt - 1]).toContain("vault-marker");
      expect.soft(requests[invalidAt]).not.toContain("vault-marker");
      expect
        .soft(history.vault.recallWindow().formatText())
        .not.toContain("vault-marker");
      ledger.appendUser("new");
      expect(ledger.compactForContextOverflow()).toBe(true);
      expect(JSON.stringify(ledger.messages())).not.toContain("vault-marker");
    },
  );

  it.each(["reflect", "watch"] as const)(
    "does not retain a second invalid %s response in the summary",
    async (route) => {
      let now = 1_000;
      const clock = () => now;
      const history = new LiveHistory({ clock, retentionMs: 100 });
      onTestFinished(() => history.close());
      const ledger = new LiveLedger({ clock, systemPrompt: "system" });
      ledger.appendUser("recall-marker", [], { timelineExpiry: { at: 1_100 } });
      let calls = 0;
      const model = new LiveModelClient({
        provider: "openai-compatible",
        baseUrl: "http://127.0.0.1:8000/v1",
        model: "qwen4-35b",
        clock,
        frameDedup: false,
        fetchFn: async (_, init) => {
          if (typeof init?.body !== "string")
            return new Response(null, { status: 404 });
          expect(init.body).toContain("recall-marker");
          calls++;
          if (calls === 2) expect(init.body).toContain("first invalid echo");
          return completion(
            calls === 1
              ? "first invalid echo"
              : "second invalid echo recall-marker",
          );
        },
      });
      const slow = new SlowGear({ clock, history, ledger, model });
      const signal = new AbortController().signal;
      if (route === "watch") {
        await slow.cleanupProactiveWatches({
          alert: "check",
          watches: ["read"],
          signal,
        });
      } else {
        await slow.reflect({
          goal: "check history",
          step: 1,
          maxSteps: 3,
          executed: [],
          warnings: [],
          signal,
        });
      }
      expect(calls).toBe(2);
      ledger.appendUser("new");
      expect(ledger.compactForContextOverflow()).toBe(true);
      now = 1_100;
      expect(JSON.stringify(ledger.messages())).not.toMatch(
        /recall-marker|invalid echo/,
      );
    },
  );

  it.each(["expired", "fresh", "ordinary", "omitted"] as const)(
    "revalidates %s sources before adapter reasoning rescue",
    async (route) => {
      let now = 1_000;
      const clock = () => now;
      const ledger = new LiveLedger({ clock, systemPrompt: "system" });
      if (route === "omitted") {
        ledger.appendUser("omitted-user", [], {
          timelineExpiry: { at: 1_100 },
        });
        ledger.appendAssistant("ok");
      }
      ledger.appendUser(
        "vault-origin",
        [],
        route === "ordinary" || route === "omitted"
          ? {}
          : { timelineExpiry: { at: 1_100 } },
      );
      const bodies: string[] = [];
      const adapter = new OpenAICompatibleModelAdapter({
        model: "fake",
        baseUrl: "http://127.0.0.1:8000/v1",
        enableReasoningEmptyRescue: true,
        fetchFn: async (_, init) => {
          if (typeof init?.body !== "string")
            return new Response(null, { status: 404 });
          bodies.push(init.body);
          if (bodies.length === 1) {
            now = route === "fresh" ? 1_099 : 1_100;
            const body = JSON.parse(init.body) as {
              messages: { content: string }[];
            };
            const event = JSON.stringify({
              choices: [
                { delta: { reasoning_content: body.messages.at(-1)?.content } },
              ],
            });
            return new Response(`data: ${event}\n\ndata: [DONE]\n\n`, {
              headers: { "Content-Type": "text/event-stream" },
            });
          }
          return Response.json({ choices: [{ message: { content: "done" } }] });
        },
      });
      const model = new LiveModelClient({ adapter, clock });
      await model.completeSlow(ledger.messages(), new AbortController().signal);
      expect(bodies[0]).toContain("vault-origin");
      expect(bodies[0]).not.toContain("omitted-user");
      if (route === "expired") expect(bodies).toHaveLength(1);
      else expect(bodies[1]).toContain("vault-origin");
    },
  );

  it("rebuilds adapter input when its internal failover crosses expiry", async () => {
    let now = 1_000;
    const clock = () => now;
    const ledger = new LiveLedger({ clock, systemPrompt: "system" });
    ledger.appendUser(
      "vault-origin",
      [
        {
          seq: 1,
          ts: now,
          width: 1,
          height: 1,
          dataUrl: "data:image/jpeg;base64,VGltZWxpbmU=",
        },
      ],
      { timelineExpiry: { at: 1_100 } },
    );
    let fallback: PlannerTurnInput | undefined;
    const adapter = new FailoverModelAdapter({
      primary: new FakeModelAdapter({
        scriptedLines(input) {
          expect(input.userText).toContain("vault-origin");
          expect(input.frameJpeg).toBeDefined();
          now = 1_100;
          throw new Error("503 unavailable");
        },
      }),
      fallback: new FakeModelAdapter({
        scriptedLines(input) {
          fallback = input;
          return ["done"];
        },
      }),
    });
    const client = new LiveModelClient({ adapter, clock });
    await client.collectFast(ledger.messages(), new AbortController().signal);
    expect(fallback?.systemPrompt).toBe("system");
    expect.soft(fallback?.userText).not.toContain("vault-origin");
    expect(fallback?.frameJpeg).toBeUndefined();
  });
});

describe("live timeline retention", () => {
  it("uses a single storage clock sample for both the live index and SQL read", () => {
    let now = 1_000;
    const clock = vi.fn(() => now);
    const history = new LiveHistory({ clock, retentionMs: 100 });
    onTestFinished(() => history.close());
    history.recordUserInput("expired", "typed", now);
    history.recordUserInput("retained", "typed", now + 1);
    now += 100;
    clock.mockClear();
    expect(history.recall("recall_history turns 1").text).toContain("retained");
    expect(clock).toHaveBeenCalledTimes(1);
    history.close();
    expect(history.timeBounds()).toBeUndefined();
    expect(history.turnCount).toBe(0);
  });

  it("refreshes expired startup context before continuing an in-flight Slow request", async () => {
    let now = Date.now();
    const clock = () => now;
    const dbPath = path.join(temporaryStorage(), "timeline.sqlite3");
    const seed = new LiveHistory({ dbPath, clock });
    seed.recordUserInput("startup-only");
    seed.close();
    const host = new LiveSkydiveHost({
      episodicVaultPath: dbPath,
      nowMs: clock,
    });
    try {
      const requests: string[] = [];
      const model: LiveModel = {
        async *streamFast() {
          yield "done";
        },
        async completeSlow(messages) {
          requests.push(JSON.stringify(messages));
          if (requests.length === 1) {
            await new Promise<void>((resolve) => setImmediate(resolve));
            now += DEFAULT_TIMELINE_RETENTION_MS;
          }
          return {
            content: JSON.stringify({
              goal_met: requests.length > 1,
              keep_running: requests.length === 1,
              next_plan:
                requests.length === 1 ? "recall_history entries 1" : "",
              user_reply: "",
            }),
            elapsedMs: 1,
          };
        },
        async prefill() {},
        async detectMaxModelLen() {
          return undefined;
        },
      };
      const slow = new SlowGear({
        history: host.loop.history,
        ledger: host.loop.ledger,
        clock,
        model,
      });
      await slow.reflect({
        goal: "check prior task",
        step: 1,
        maxSteps: 2,
        executed: [],
        warnings: [],
        signal: new AbortController().signal,
      });
      expect(requests).toHaveLength(2);
      expect(requests[0]).toContain("startup-only");
      expect(requests[1]).not.toContain("startup-only");
      expect(requests[1]).toContain("0 entry(s)");
    } finally {
      await host.stop();
    }
  });

  it.each([
    "plan",
    "waiting for Slow",
    "waiting for Fast",
    "next step",
    "fast echo",
    "later plan",
  ] as const)(
    "keeps the original goal but retires the plan and copies from recall (%s)",
    async (expiry) => {
      let now = Date.now();
      const clock = () => now;
      const fastInputs: string[] = [];
      let slowCalls = 0;
      const model: LiveModel = {
        async *streamFast(messages) {
          fastInputs.push(JSON.stringify(messages.at(-1)));
          if (fastInputs.length === 1) yield 'escalate "check history"\n';
          else if (
            fastInputs.length === 2 &&
            (expiry === "next step" || expiry === "waiting for Fast")
          ) {
            if (expiry === "waiting for Fast")
              now += DEFAULT_TIMELINE_RETENTION_MS;
            yield 'type "recalled-only-in-vault"\n';
          } else if (fastInputs.length === 2 && expiry === "fast echo")
            yield 'say "recalled-only-in-vault"\ndone "recalled-only-in-vault"\n';
          else if (fastInputs.length === 2 && expiry === "later plan")
            yield 'escalate "next"\n';
          else yield 'done "ok"\n';
        },
        async completeSlow() {
          slowCalls++;
          if (slowCalls === 2 && expiry === "waiting for Slow")
            now += DEFAULT_TIMELINE_RETENTION_MS;
          return {
            content: JSON.stringify({
              goal_met: slowCalls > (expiry === "later plan" ? 3 : 2),
              keep_running: slowCalls <= (expiry === "later plan" ? 3 : 2),
              next_plan:
                slowCalls === 1
                  ? "recall_history entries 1"
                  : slowCalls === 2 ||
                      (slowCalls === 3 && expiry === "later plan")
                    ? "Continue reading recalled-only-in-vault"
                    : "",
              user_reply: "",
            }),
            elapsedMs: 1,
          };
        },
        async prefill() {},
        async detectMaxModelLen() {
          return undefined;
        },
      };
      const loop = new LiveLoop({
        clock,
        model,
        sleep: async (ms) => {
          now += ms;
        },
        frames: {
          latest: () => frame(11, now),
          capture: async () => frame(11, now),
          waitFresh: async () => ({ frame: frame(11, now), fresh: true }),
        },
        executor: {
          beginTask() {},
          async endTask() {},
          async releaseAll() {},
          async execute(command) {
            return { command, ok: true, startedAt: now, finishedAt: now };
          },
        },
      });
      try {
        loop.history.recordUserInput("recalled-only-in-vault");
        await loop.submitTask("Read previous entry");
        const echo = "recalled-only-in-vault";
        if (expiry === "waiting for Slow")
          expect.soft(fastInputs[1]).not.toContain(echo);
        else expect(fastInputs[1]).toContain("Continue reading " + echo);
        if (expiry === "waiting for Fast")
          expect.soft(fastInputs[2]).not.toContain(echo);
        if (expiry === "next step" || expiry === "later plan")
          expect(fastInputs[2]).toContain(echo);
        now += DEFAULT_TIMELINE_RETENTION_MS;
        expect(
          JSON.stringify(loop.ledger.currentRequestMessages()),
        ).not.toContain("recalled-only-in-vault");
        expect(
          loop.ledger.turns.find((turn) => turn.tag === "after_slow")?.text,
        ).toContain("Read previous entry");
        expect(loop.ledger.turns.some((t) => t.text.includes(echo))).toBe(
          false,
        );
        expect(loop.history.vault.recallWindow().formatText()).not.toContain(
          echo,
        );
      } finally {
        await loop.close();
      }
    },
  );

  it("never extends recalled data lifetime by folding it into a permanent model summary", () => {
    const ledger = new LiveLedger({ systemPrompt: "system", clock: () => 100 });
    ledger.appendUser("temporary recall", [], { timelineExpiry: { at: 200 } });
    ledger.appendAssistant("continue");
    ledger.appendUser("current task with temporary recall", [], {
      timelineExpiry: { at: 200, textWithoutRecall: "current task" },
    });
    ledger.appendAssistant("ok");
    ledger.appendUser("next");
    expect(ledger.compactForContextOverflow()).toBe(true);
    const summary = JSON.stringify(ledger.messages());
    expect(summary).toContain("current task");
    expect(summary).not.toContain("temporary recall");
  });

  it("refreshes hot turn bounds, counters and sequence metadata at expiry, including an empty vault", () => {
    let now = 1_000;
    const options = {
      storagePath: temporaryStorage(),
      clock: () => now,
      retentionMs: 100,
    };
    const history = new LiveHistory(options);
    onTestFinished(() => history.close());
    history.recordUserInput("first");
    history.recordFrame({ ...frame(1, now), frontmostApp: "expired app" });
    history.recordUserInput("second", "typed", now + 1);
    history.recordFrame(frame(2, now + 1));
    expect(history.recall("recall_history seq 1").frames[0]?.frontmostApp).toBe(
      "expired app",
    );
    expect(history.turnCount).toBe(2);
    now += 100;
    expect(history.timeBounds()).toEqual({ from: 1_001, to: 1_001 });
    expect(history.userRequestCount).toBe(1);
    expect(history.turnCount).toBe(1);
    expect(history.recall("recall_history turns 1").text).toContain("second");
    expect(
      history.recall("recall_history seq 1-2").entries.map((e) => e.seq),
    ).toEqual([2]);
    expect(history.recall("recall_history seq 1").frames).toEqual([]);
    now++;
    expect(history.hasUserRequests).toBe(false);
    expect(history.timeBounds()).toBeUndefined();
    expect(history.turnCount).toBe(0);
    expect(history.sessionSummary()).toBe("");
    expect(history.recordFrame(frame(1, now))).toBeDefined();
    expect(
      history.recall("recall_history seq 1").frames[0]?.frontmostApp,
    ).toBeUndefined();
    history.close();

    now += 100;
    const reopened = new LiveHistory(options);
    onTestFinished(() => reopened.close());
    expect(reopened.timeBounds()).toBeUndefined();
    expect(reopened.turnCount).toBe(0);
    expect(reopened.stats().entryCount).toBe(0);
    expect(reopened.recall("recall_history seq 1").frames).toEqual([]);
  });

  it("expires host recall and cached Vault startup instructions on both model paths without a timer tick", async () => {
    const t0 = Date.now();
    let now = t0;
    const dbPath = path.join(temporaryStorage(), "timeline.sqlite3");
    const history = new LiveHistory({ dbPath, clock: () => now });
    history.recordUserInput("old-vault-text");
    history.recordFrame(frame(1, now));
    history.recordAssistantReply("new-vault-text", now + 1);
    history.close();
    const host = new LiveSkydiveHost({
      episodicVaultPath: dbPath,
      nowMs: () => now,
      settings: { systemPrompt: "keep my settings" },
    });
    try {
      const ledger = host.loop.ledger;
      expect(ledger.systemPrompt).toContain("old-vault-text");
      expect(
        host.recallTimeline({ includeFrameBase64: true }).frames[0]?.jpegBase64,
      ).toBeTruthy();
      now += DEFAULT_TIMELINE_RETENTION_MS;
      const slow = ledger.messagesForSlowView().messages[0]?.content;
      expect(slow).not.toContain("old-vault-text");
      expect(slow).toContain("new-vault-text");
      expect(
        host.recallTimeline({ start: t0, end: t0, includeFrameBase64: true })
          .entries,
      ).toEqual([]);
      expect(
        host.recallTimeline({ query: "seq 1", includeFrameBase64: true })
          .frames,
      ).toEqual([]);
      expect(host.recallTimeline("entries 1-2").totalMatchedEntries).toBe(0);
      now++;
      const fast = ledger.messages()[0]?.content;
      expect(fast).not.toContain("new-vault-text");
      expect(fast).not.toContain("Recent session memory");
      expect(fast).toContain("keep my settings");
    } finally {
      await host.stop();
    }
  });

  it("keeps SessionMemory on its own retention policy", async () => {
    const storagePath = temporaryStorage();
    const memory = new SessionMemory({ storagePath });
    memory.recordConversation("independent-memory", "retained");
    memory.close();
    let now = Date.now();
    const host = new LiveSkydiveHost({ storagePath, nowMs: () => now });
    try {
      host.loop.history.recordUserInput("vault-only");
      now += DEFAULT_TIMELINE_RETENTION_MS;
      expect(host.loop.ledger.systemPrompt).toContain("independent-memory");
      expect(host.history()[0]?.userText).toBe("independent-memory");
      expect(host.recallTimeline({}).entries).toEqual([]);
    } finally {
      await host.stop();
    }
  });

  it("does not replay cached model-tool recall text or frames after expiry", async () => {
    let now = 1_000;
    const clock = () => now;
    const history = new LiveHistory({ clock, retentionMs: 100 });
    onTestFinished(() => history.close());
    history.recordUserInput("old-tool-text");
    history.recordFrame(frame(1, now));
    const ledger = new LiveLedger({ systemPrompt: "system", clock });
    let calls = 0;
    const model: LiveModel = {
      async *streamFast() {
        yield "done";
      },
      async completeSlow(messages) {
        calls++;
        if (calls === 2) {
          expect(JSON.stringify(messages)).toContain("old-tool-text");
          expect(JSON.stringify(messages)).toContain("data:image/jpeg");
          now += 100;
        }
        return {
          content: JSON.stringify({
            goal_met: calls !== 1,
            keep_running: calls === 1,
            next_plan: calls === 1 ? "recall_history entries 1-2" : "",
            user_reply: "",
          }),
          elapsedMs: 1,
        };
      },
      async prefill() {},
      async detectMaxModelLen() {
        return undefined;
      },
    };
    const slow = new SlowGear({ history, ledger, model, clock });
    const result = await slow.reflect({
      goal: "fetch the first two entries",
      step: 1,
      maxSteps: 3,
      executed: [],
      warnings: [],
      signal: new AbortController().signal,
    });
    expect(calls).toBe(2);
    expect(JSON.stringify(ledger.messages())).not.toMatch(
      /old-tool-text|data:image\/jpeg/,
    );
    expect(JSON.stringify(ledger.messagesForSlowView())).not.toContain(
      "old-tool-text",
    );
    expect(result.recalledSummary).toBeUndefined();
    expect(history.recall("recall_history entries 1-2").entries).toEqual([]);
  });
});
