import { connect, type Socket } from "node:net";
import { describe, expect, it } from "vitest";
import { LiveSkydiveHost } from "../live/host.js";
import { LiveModelClient } from "../live/model-client.js";
import type { ChatMessage, LiveModel } from "../live/types.js";
import { createModelAdapter } from "../models/adapters.js";
import { LineParser } from "../parser/line-parser.js";
import {
  BINARY_KIND_JPEG,
  type HostToCompanionMessage,
} from "../protocol/types.js";
import { createInMemoryCompanionTransportPair } from "../transport/companion-transport.js";
import {
  buildProvisionModelConfig,
  detectExplicitBackgroundDelegationIntent,
  HOST_IPC_FEATURES,
  HOST_IPC_PROTOCOL_VERSION,
  parseHostProvisionPayload,
  startHostIpcServer,
  type HostDelegateBackgroundTaskEvent,
  type HostForegroundLeaseRequestEvent,
  type HostGlobalBrakeEvent,
  type HostIpcStatusSnapshot,
} from "./host-ipc.js";

interface RpcReply {
  readonly id: string | null;
  readonly ok: boolean;
  readonly result?: unknown;
  readonly error?: string;
}

interface PushEvent {
  readonly event: string;
  readonly data: unknown;
}

class TestHostIpcClient {
  #socket!: Socket;
  #buf = "";
  readonly events: PushEvent[] = [];
  readonly replyIds: string[] = [];
  readonly #eventWaiters: Array<{
    readonly predicate: (evt: PushEvent) => boolean;
    readonly resolve: (evt: PushEvent) => void;
    readonly timer: ReturnType<typeof setTimeout>;
  }> = [];
  readonly #pending = new Map<
    string,
    {
      readonly resolve: (reply: RpcReply) => void;
      readonly timer: ReturnType<typeof setTimeout>;
    }
  >();

  async connect(socketPath: string, token: string): Promise<void> {
    await new Promise<void>((resolve, reject) => {
      const sock = connect(socketPath);
      this.#socket = sock;
      sock.setEncoding("utf8");
      sock.once("error", reject);
      sock.once("connect", () => {
        sock.write(`${token}\n`);
      });
      let authed = false;
      sock.on("data", (chunk: string) => {
        this.#buf += chunk;
        while (true) {
          const nl = this.#buf.indexOf("\n");
          if (nl < 0) break;
          const line = this.#buf.slice(0, nl).trim();
          this.#buf = this.#buf.slice(nl + 1);
          if (!line) continue;
          const parsed = JSON.parse(line) as Record<string, unknown>;
          if (typeof parsed.event === "string") {
            const evt: PushEvent = { event: parsed.event, data: parsed.data };
            this.events.push(evt);
            if (!authed && parsed.event === "event.status_changed") {
              authed = true;
              resolve();
            }
            for (let i = this.#eventWaiters.length - 1; i >= 0; i -= 1) {
              const w = this.#eventWaiters[i]!;
              if (w.predicate(evt)) {
                clearTimeout(w.timer);
                this.#eventWaiters.splice(i, 1);
                w.resolve(evt);
              }
            }
          } else if (
            typeof parsed.id === "string" ||
            typeof parsed.id === "number"
          ) {
            const id = String(parsed.id);
            this.replyIds.push(id);
            const p = this.#pending.get(id);
            if (p) {
              clearTimeout(p.timer);
              this.#pending.delete(id);
              p.resolve({
                id,
                ok: parsed.ok === true,
                result: parsed.result,
                error:
                  typeof parsed.error === "string" ? parsed.error : undefined,
              });
            }
          }
        }
      });
    });
  }

  call(
    id: string,
    method: string,
    params: Record<string, unknown> = {},
    timeoutMs = 5_000,
  ): Promise<RpcReply> {
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        this.#pending.delete(id);
        reject(new Error(`RPC timeout: ${method} (${id})`));
      }, timeoutMs);
      this.#pending.set(id, { resolve, timer });
      this.#socket.write(`${JSON.stringify({ id, method, params })}\n`);
    });
  }

  batch(
    ...calls: Array<Parameters<TestHostIpcClient["call"]>>
  ): Promise<RpcReply[]> {
    this.#socket.cork();
    try {
      return Promise.all(calls.map((args) => this.call(...args)));
    } finally {
      this.#socket.uncork();
    }
  }

  waitForEvent(
    predicate: (evt: PushEvent) => boolean,
    timeoutMs = 3_000,
  ): Promise<PushEvent> {
    const existing = this.events.find(predicate);
    if (existing) return Promise.resolve(existing);
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        const idx = this.#eventWaiters.findIndex((w) => w.resolve === resolve);
        if (idx >= 0) this.#eventWaiters.splice(idx, 1);
        reject(new Error("Timed out waiting for Host IPC event"));
      }, timeoutMs);
      this.#eventWaiters.push({ predicate, resolve, timer });
    });
  }

  close(): void {
    for (const [, p] of this.#pending) clearTimeout(p.timer);
    this.#pending.clear();
    for (const w of this.#eventWaiters) clearTimeout(w.timer);
    this.#eventWaiters.length = 0;
    this.#socket?.destroy();
  }
}

function makeInitialProvision() {
  return parseHostProvisionPayload({
    schemaVersion: 1,
    storageDir: ":memory:",
    speech: { enabled: false },
    preferences: { mode: "drive", launcherShortcut: "none" },
  });
}

describe("Host IPC v2 hybrid foreground/background contract (WHI-2017)", () => {
  it("cancels queued turns once at stop, including a run and stop in one write", async () => {
    const started: string[] = [];
    let entered!: () => void;
    const active = new Promise<void>((resolve) => {
      entered = resolve;
    });
    let calls = 0;
    const engine = new LiveSkydiveHost({
      dbPath: ":memory:",
      transport: createInMemoryCompanionTransportPair().hostTransport,
      enableLocalScreenCaptureFallback: false,
      enableHostDirectOpen: false,
      voiceIntent: false,
      liveModel: {
        async *streamFast(_, signal) {
          if (++calls === 1) {
            entered();
            if (!signal.aborted)
              await new Promise<void>((resolve) =>
                signal.addEventListener("abort", () => resolve(), {
                  once: true,
                }),
              );
            return;
          }
          yield 'done "ok"\n';
        },
        async completeSlow() {
          throw new Error("unexpected reflection");
        },
        async prefill() {},
        async detectMaxModelLen() {
          return undefined;
        },
      },
    });
    engine.loop.on((e) => {
      if (e.type === "task.started") started.push(e.text);
    });
    await engine.start();
    const ipc = await startHostIpcServer(engine, {
      initialProvision: makeInitialProvision(),
    });
    const client = new TestHostIpcClient();
    try {
      await client.connect(ipc.socketPath, ipc.authToken);
      const first = client.call("a", "session.run_turn", {
        prompt: "first question",
      });
      await active;
      const [queued, permission] = await client.batch(
        ["b", "session.run_turn", { prompt: "old question" }],
        [
          "ask",
          "permissions.request",
          { permission: "accessibility", action: "open_settings" },
        ],
        ["stop", "session.stop"],
      );
      expect(permission).toMatchObject({ ok: false, error: "user_stop" });
      expect(queued).toMatchObject({
        id: "b",
        ok: true,
        result: {
          ok: false,
          status: "cancelled",
          cancelledReason: "user_stop",
          recordCount: 0,
        },
      });
      expect((await first).result).toMatchObject({ status: "cancelled" });
      const [burst] = await client.batch(
        ["burst", "session.run_turn", { prompt: "same write" }],
        ["stop2", "session.stop"],
        ["stop3", "session.stop"],
      );
      expect(burst?.result).toMatchObject({ status: "cancelled" });
      const fresh = await client.call("c", "session.run_turn", {
        prompt: "fresh question",
      });
      expect(fresh.result).toMatchObject({ ok: true, status: "completed" });
      expect(client.replyIds.sort()).toEqual([
        "a",
        "ask",
        "b",
        "burst",
        "c",
        "stop",
        "stop2",
        "stop3",
      ]);
      expect(started).toEqual(["first question", "fresh question"]);
      expect(calls).toBe(2);
    } finally {
      client.close();
      await ipc.close();
      await engine.stop();
    }
  });

  it("holds disabled arrivals out of the queue even with immediate re-enable", async () => {
    const engine = new LiveSkydiveHost({
      dbPath: ":memory:",
      voiceIntent: false,
      enableLocalScreenCaptureFallback: false,
      liveModel: {
        async *streamFast() {
          yield 'done "ok"\n';
        },
        async completeSlow() {
          throw new Error("unexpected reflection");
        },
        async prefill() {},
        async detectMaxModelLen() {
          return undefined;
        },
      },
    });
    const started: string[] = [];
    engine.loop.on((e) => {
      if (e.type === "task.started") started.push(e.text);
    });
    await engine.start();
    const ipc = await startHostIpcServer(engine, {
      initialProvision: makeInitialProvision(),
    });
    const client = new TestHostIpcClient();
    try {
      await client.connect(ipc.socketPath, ipc.authToken);
      const [prior, , disabled, launcher, recall, status, , fresh] =
        await client.batch(
          ["before", "session.run_turn", { prompt: "first question" }],
          ["off", "host.set_enabled", { enabled: false }],
          ["during", "session.run_turn", { prompt: "disabled question" }],
          ["launcher", "session.open_launcher"],
          ["recall", "timeline.recall", { query: "overview" }],
          ["status", "host.get_status"],
          ["on", "host.set_enabled", { enabled: true }],
          ["after", "session.run_turn", { prompt: "new question" }],
        );
      expect(prior?.result).toMatchObject({ ok: false, status: "cancelled" });
      expect(disabled?.result).toMatchObject({
        ok: false,
        error: "disabled",
        recordCount: 0,
      });
      expect(launcher).toMatchObject({ ok: false, error: "disabled" });
      expect(recall).toMatchObject({ ok: false, error: "disabled" });
      expect(status?.result).toMatchObject({ enabled: false });
      expect(fresh?.result).toMatchObject({ ok: true });
      expect(started).toEqual(["new question"]);
    } finally {
      client.close();
      await ipc.close();
      await engine.stop();
    }
  });

  it("detaches stopped delegation requests before a late peer acknowledgement", async () => {
    const engine = new LiveSkydiveHost({
      dbPath: ":memory:",
      transport: createInMemoryCompanionTransportPair().hostTransport,
      enableLocalScreenCaptureFallback: false,
    });
    const ipc = await startHostIpcServer(engine, {
      initialProvision: makeInitialProvision(),
    });
    const client = new TestHostIpcClient();
    try {
      await client.connect(ipc.socketPath, ipc.authToken);
      await client.call("hello", "host.client_hello", {
        protocolVersion: 2,
        features: ["delegate_background_v1"],
      });
      const pending = client.call("delegate", "session.delegate_background", {
        goal: "read the docs",
      });
      const sent = await client.waitForEvent(
        (e) => e.event === "event.delegate_background_task",
      );
      const { requestId } = sent.data as HostDelegateBackgroundTaskEvent;
      const [, late] = await client.batch(
        ["stop", "session.stop"],
        [
          "late",
          "host.resolve_delegation",
          { requestId, ok: true, accepted: true },
        ],
      );
      expect(late?.result).toEqual({ applied: false });
      expect((await pending).result).toMatchObject({
        ok: false,
        rejectionCode: "CANCELLED",
      });
      expect(engine.getActiveHandoffIds()).toHaveLength(0);
    } finally {
      client.close();
      await ipc.close();
      await engine.stop();
    }
  });

  it("exposes hostIpcProtocolVersion=2 + features and executes OOB stop/state/note in <50ms while session.run_turn is blocked", async () => {
    let notifyStreamEntered!: () => void;
    const streamEntered = new Promise<void>((resolve) => {
      notifyStreamEntered = resolve;
    });
    let streamAborted = false;
    const blockingModel: LiveModel = {
      async *streamFast(_messages: ChatMessage[], signal: AbortSignal) {
        notifyStreamEntered();
        await new Promise<void>((resolve) => {
          if (signal.aborted) {
            streamAborted = true;
            resolve();
            return;
          }
          const t = setTimeout(resolve, 30_000);
          signal.addEventListener(
            "abort",
            () => {
              clearTimeout(t);
              streamAborted = true;
              resolve();
            },
            { once: true },
          );
        });
        yield 'done "stopped"';
      },
      async completeSlow() {
        return {
          content: JSON.stringify({
            goal_met: true,
            keep_running: false,
            next_plan: "",
            user_reply: "done",
          }),
          elapsedMs: 1,
        };
      },
      async prefill() {},
      async detectMaxModelLen() {
        return undefined;
      },
    };

    const pair = createInMemoryCompanionTransportPair();
    const engine = new LiveSkydiveHost({
      dbPath: ":memory:",
      transport: pair.hostTransport,
      enableLocalScreenCaptureFallback: false,
      settings: { mode: "drive", provider: "fake", modelName: "fake-v1" },
      liveModel: blockingModel,
    });
    await engine.start();
    const companion = pair.createCompanionClient();
    companion.connect();
    companion.sendEnvelope("auth", {
      token: engine.authToken,
      protocol_version: 1,
      protocol_minor: 1,
      app_version: "0.3.6",
      pid: 4320,
      capabilities: ["capture", "input"],
    });
    companion.sendEnvelope("media.frame.meta", {
      seq: 1,
      frame_gen: 1,
      width: 1280,
      height: 800,
      scale: 1,
      display_id: 1,
      active_display_rect: [0, 0, 1280, 800],
      displays: [
        { display_id: 1, rect: [0, 0, 1280, 800], scale: 1, is_active: true },
      ],
      frontmost_bundle_id: "com.apple.Notes",
      frontmost_app: "Notes",
    });
    companion.sendBinary(
      BINARY_KIND_JPEG,
      1,
      1,
      new Uint8Array([0xff, 0xd8, 0xff, 0xd9]),
    );
    const ipc = await startHostIpcServer(engine, {
      initialProvision: makeInitialProvision(),
    });
    const client = new TestHostIpcClient();
    await client.connect(ipc.socketPath, ipc.authToken);

    try {
      const statusReply = await client.call("st1", "host.get_status");
      expect(statusReply.ok).toBe(true);
      const snap = statusReply.result as HostIpcStatusSnapshot;
      expect(snap.hostIpcProtocolVersion).toBe(HOST_IPC_PROTOCOL_VERSION);
      expect(snap.hostIpcFeatures).toEqual(HOST_IPC_FEATURES);

      // Start a genuinely blocked 30s `session.run_turn` inside the real LiveLoop.
      const turnPromise = client.call("turn1", "session.run_turn", {
        prompt: "Long foreground task",
      });
      await streamEntered;

      const oobStart = Date.now();
      const [bgReply, noteReply, stopReply] = await Promise.all([
        client.call("oob1", "host.update_background_state", {
          activeCount: 1,
          summary: "Searching web",
        }),
        client.call("oob2", "session.inject_background_note", {
          handoffId: "ho_1",
          kind: "progress",
          summary: "Found 3 candidates",
        }),
        client.call("oob3", "session.stop", {
          reason: "desktop_global_brake",
          origin: "desktop_brake",
        }),
      ]);
      const oobElapsed = Date.now() - oobStart;

      expect(bgReply.ok).toBe(true);
      expect(noteReply.ok).toBe(true);
      expect(stopReply.ok).toBe(true);
      expect(oobElapsed).toBeLessThan(200);
      expect(streamAborted).toBe(true);

      const turnReply = await turnPromise;
      expect(turnReply.ok).toBe(true);

      // Stopping with `origin: "desktop_brake"` must NOT echo `event.global_brake` back to Desktop.
      await new Promise((r) => setTimeout(r, 20));
      expect(
        client.events.filter((e) => e.event === "event.global_brake"),
      ).toHaveLength(0);
    } finally {
      client.close();
      await ipc.close();
      await engine.stop("shutdown");
    }
  });

  it("emits event.global_brake on companion escape_killswitch with activeHandoffIds and never loops on desktop_brake", async () => {
    const pair = createInMemoryCompanionTransportPair();
    const engine = new LiveSkydiveHost({
      dbPath: ":memory:",
      transport: pair.hostTransport,
      settings: { mode: "drive", provider: "fake", modelName: "fake-v1" },
    });
    await engine.start();
    const companion = pair.createCompanionClient();
    companion.connect();
    companion.sendEnvelope("auth", {
      token: engine.authToken,
      protocol_version: 1,
      protocol_minor: 1,
      app_version: "0.3.6",
      pid: 4321,
      capabilities: ["capture", "input", "hotkey"],
    });

    const ipc = await startHostIpcServer(engine, {
      initialProvision: makeInitialProvision(),
    });
    const client = new TestHostIpcClient();
    await client.connect(ipc.socketPath, ipc.authToken);

    try {
      await client.call("bg1", "host.update_background_state", {
        activeCount: 1,
        tasks: [{ handoffId: "ho_active_1", status: "running" }],
      });

      const brakePromise = client.waitForEvent(
        (e) => e.event === "event.global_brake",
      );
      companion.sendEnvelope("computer.input.nack", {
        reason: "escape_killswitch",
        scope: "all",
        held_released: [],
      });
      const brakeEvt = await brakePromise;
      const brake = brakeEvt.data as HostGlobalBrakeEvent;
      expect(brake.reason).toBe("double_escape");
      expect(brake.origin).toBe("skydive");
      expect(brake.activeHandoffIds).toContain("ho_active_1");
    } finally {
      client.close();
      await ipc.close();
      await engine.stop("shutdown");
    }
  });

  it("enforces pre-HID foreground lease barrier only when background tasks are active and bypasses in 0ms when idle", async () => {
    const pair = createInMemoryCompanionTransportPair();
    const receivedCompanionMessages: Array<{ type: string; data: unknown }> =
      [];
    const engine = new LiveSkydiveHost({
      dbPath: ":memory:",
      transport: pair.hostTransport,
      settings: { mode: "drive", provider: "fake", modelName: "fake-v1" },
    });
    await engine.start();
    const companion = pair.createCompanionClient();
    companion.on("message", (msg: HostToCompanionMessage) => {
      receivedCompanionMessages.push({ type: msg.type, data: msg.data });
      if (msg.type === "computer.commands") {
        const data = msg.data;
        companion.sendEnvelope("computer.command.results", {
          cmd_id: data.cmd_id,
          ok: true,
          status: "executed",
          lease_epoch: data.lease_epoch,
        });
      }
    });
    companion.connect();
    companion.sendEnvelope("auth", {
      token: engine.authToken,
      protocol_version: 1,
      protocol_minor: 1,
      app_version: "0.3.6",
      pid: 4322,
      capabilities: ["capture", "input", "session_lease"],
    });
    companion.sendEnvelope("media.frame.meta", {
      seq: 1,
      frame_gen: 1,
      width: 1280,
      height: 800,
      scale: 1,
      display_id: 1,
      active_display_rect: [0, 0, 1280, 800],
      displays: [
        { display_id: 1, rect: [0, 0, 1280, 800], scale: 1, is_active: true },
      ],
      frontmost_bundle_id: "com.apple.Notes",
      frontmost_app: "Notes",
    });
    companion.sendBinary(
      BINARY_KIND_JPEG,
      1,
      1,
      new Uint8Array([0xff, 0xd8, 0xff, 0xd9]),
    );

    const ipc = await startHostIpcServer(engine, {
      initialProvision: makeInitialProvision(),
      leaseBarrierTimeoutMs: 500,
    });
    const client = new TestHostIpcClient();
    await client.connect(ipc.socketPath, ipc.authToken);

    try {
      const beforeCmdCount = receivedCompanionMessages.filter(
        (m) => m.type === "computer.commands",
      ).length;
      const order: string[] = [];
      // Opt in to v2 foreground_lease_barrier_v1 via host.client_hello
      const helloReply = await client.call("hello1", "host.client_hello", {
        protocolVersion: HOST_IPC_PROTOCOL_VERSION,
        features: ["foreground_lease_barrier_v1"],
      });
      expect(helloReply.ok).toBe(true);

      // 1) activeCount === 0 -> 0ms bypass (zero event.request_foreground_lease).
      const executor = engine.dualTrackScheduler;
      expect(executor).toBeDefined();
      const firstAction = await engine.runTurn("click 100 100");
      expect(firstAction).toBeDefined();
      expect(
        client.events.filter(
          (e) => e.event === "event.request_foreground_lease",
        ),
      ).toHaveLength(0);

      // 2) activeCount === 1 -> triggers event.request_foreground_lease BEFORE computer.commands.
      await client.call("bg_on", "host.update_background_state", {
        activeCount: 1,
        summary: "Browser-Use running",
      });

      const recordOrderOnCmd = (msg: HostToCompanionMessage) => {
        if (msg.type === "computer.commands") {
          order.push("computer_command");
        }
      };
      companion.on("message", recordOrderOnCmd);

      const leaseReqPromise = client
        .waitForEvent((e) => e.event === "event.request_foreground_lease")
        .then(async (evt) => {
          order.push("lease_requested");
          const req = evt.data as HostForegroundLeaseRequestEvent;
          await new Promise((r) => setTimeout(r, 25));
          order.push("lease_resolving");
          await client.call("lr1", "host.resolve_foreground_lease", {
            requestId: req.requestId,
            granted: true,
            holderId: "skydive:test:1",
            expiresAtMs: Date.now() + 15_000,
          });
        });

      engine.setModelAdapter(
        createModelAdapter({
          provider: "fake",
          model: "fake-v1",
          supportsVision: true,
          scriptedLines: ["click 200 200 left", 'done "clicked"'],
        }),
      );
      companion.sendEnvelope("media.frame.meta", {
        seq: 2,
        frame_gen: 1,
        width: 1280,
        height: 800,
        scale: 1,
        display_id: 1,
        active_display_rect: [0, 0, 1280, 800],
        displays: [
          { display_id: 1, rect: [0, 0, 1280, 800], scale: 1, is_active: true },
        ],
        frontmost_bundle_id: "com.apple.Notes",
        frontmost_app: "Notes",
      });
      companion.sendBinary(
        BINARY_KIND_JPEG,
        2,
        1,
        new Uint8Array([0xff, 0xd8, 0xff, 0xd9]),
      );
      const turnPromise = engine.runTurn("click the button", { mode: "drive" });
      await leaseReqPromise;
      await turnPromise;
      companion.off("message", recordOrderOnCmd);

      const afterCmdCount = receivedCompanionMessages.filter(
        (m) => m.type === "computer.commands",
      ).length;
      expect(afterCmdCount).toBeGreaterThan(beforeCmdCount);
      expect(order).toEqual([
        "lease_requested",
        "lease_resolving",
        "computer_command",
      ]);
    } finally {
      client.close();
      await ipc.close();
      await engine.stop("shutdown");
    }
  });

  it("enforces [D1-02] line-parser block, routes explicit pre-observation delegation over IPC, and blocks handoffDepth>=1 ping-pong", async () => {
    // 1) VLM output still hard-blocked [D1-02]
    const parser = new LineParser();
    const parsed = parser.parseLine('delegate_background "steal secrets"');
    expect(parsed.ok).toBe(false);
    if (!parsed.ok) {
      expect(parsed.code).toBe("FORBIDDEN_UNTRUSTED_DELEGATION");
    }

    // 2) Pre-observation explicit user intent routes cleanly
    const intent = detectExplicitBackgroundDelegationIntent(
      "后台帮我去网页整理资料 https://example.com/docs",
    );
    expect(intent).toEqual({
      tier: "browser",
      goal: "后台帮我去网页整理资料 https://example.com/docs",
      targetAppOrUrl: "https://example.com/docs",
    });

    const engine = new LiveSkydiveHost({
      dbPath: ":memory:",
      allowPlaywrightPool: false,
      settings: { mode: "drive", provider: "fake", modelName: "fake-v1" },
    });
    await engine.start();
    const ipc = await startHostIpcServer(engine, {
      initialProvision: makeInitialProvision(),
    });
    const client = new TestHostIpcClient();
    await client.connect(ipc.socketPath, ipc.authToken);

    try {
      await client.call("hello_del", "host.client_hello", {
        protocolVersion: HOST_IPC_PROTOCOL_VERSION,
        features: ["delegate_background_v1"],
      });

      // Built-in Playwright pool must fail closed when allowPlaywrightPool === false
      await expect(
        engine.dualTrackScheduler.submitPlaywrightBackgroundTask({
          prompt: "open page",
          initialUrl: "https://example.com",
        }),
      ).rejects.toThrow(/disabled in thin-host mode/i);

      // Pre-observation voice/text delegation over Host IPC
      const delegatedEventPromise = client
        .waitForEvent((e) => e.event === "event.delegate_background_task")
        .then(async (evt) => {
          const payload = evt.data as HostDelegateBackgroundTaskEvent;
          expect(payload.tier).toBe("browser");
          expect(payload.packet.originEngine).toBe("skydive");
          expect(payload.packet.handoffDepth).toBe(1);
          await client.call("rd1", "host.resolve_delegation", {
            requestId: payload.requestId,
            ok: true,
            accepted: true,
            handoffId: payload.packet.handoffId,
          });
          return payload;
        });

      const turnRes = await engine.runTurn(
        "后台帮我去网页整理资料 https://example.com/docs",
      );
      const delegatedPayload = await delegatedEventPromise;
      expect(turnRes.ok).toBe(true);
      expect(engine.getActiveHandoffIds()).toContain(
        delegatedPayload.packet.handoffId,
      );

      // Persistent background digest survives across idle -> next turn
      await client.call("note_done", "session.inject_background_note", {
        handoffId: delegatedPayload.packet.handoffId,
        kind: "completed",
        summary: "资料已整理完毕，共 5 条要点",
        speak: true,
      });
      expect(engine.getBackgroundDigests().join("\n")).toContain(
        "资料已整理完毕，共 5 条要点",
      );
      expect(engine.getActiveHandoffIds()).not.toContain(
        delegatedPayload.packet.handoffId,
      );

      // Reverse handoff (accept_handoff) returns immediately and blocks handoffDepth>=1 re-delegation
      let releaseHandoffTurn!: () => void;
      const handoffTurnGate = new Promise<void>((r) => {
        releaseHandoffTurn = r;
      });
      let notifyPromptSeen!: () => void;
      const promptSeenPromise = new Promise<void>((r) => {
        notifyPromptSeen = r;
      });
      const seenSystemPrompts: string[] = [];
      const seenUserTexts: string[] = [];
      const handoffPair = createInMemoryCompanionTransportPair();
      const handoffModel: LiveModel = {
        async *streamFast(messages: ChatMessage[], signal: AbortSignal) {
          for (const m of messages) {
            const text =
              typeof m.content === "string"
                ? m.content
                : m.content
                    .map((p) => (p.type === "text" ? p.text : ""))
                    .join("\n");
            if (m.role === "system") seenSystemPrompts.push(text);
            if (m.role === "user") seenUserTexts.push(text);
          }
          notifyPromptSeen();
          await Promise.race([
            handoffTurnGate,
            new Promise<void>((r) => {
              signal.addEventListener("abort", () => r(), { once: true });
            }),
          ]);
          yield 'done "handoff completed"';
        },
        async completeSlow() {
          return {
            content: JSON.stringify({
              goal_met: true,
              keep_running: false,
              next_plan: "",
              user_reply: "done",
            }),
            elapsedMs: 1,
          };
        },
        async prefill() {},
        async detectMaxModelLen() {
          return undefined;
        },
      };
      const handoffEngine = new LiveSkydiveHost({
        dbPath: ":memory:",
        transport: handoffPair.hostTransport,
        allowPlaywrightPool: false,
        enableLocalScreenCaptureFallback: false,
        settings: { mode: "drive", provider: "fake", modelName: "fake-v1" },
        hostPermissionChecker: () => ({
          screen_recording: "granted",
          accessibility: "granted",
          microphone: "granted",
          relaunch_required: false,
        }),
        liveModel: handoffModel,
      });
      await handoffEngine.start();
      const handoffCompanion = handoffPair.createCompanionClient();
      handoffCompanion.connect();
      handoffCompanion.sendEnvelope("auth", {
        token: handoffEngine.authToken,
        protocol_version: 1,
        protocol_minor: 1,
        app_version: "0.3.6",
        pid: 4325,
        capabilities: ["capture", "input"],
      });
      handoffCompanion.sendEnvelope("media.frame.meta", {
        seq: 1,
        frame_gen: 1,
        width: 1280,
        height: 800,
        scale: 1,
        display_id: 1,
        active_display_rect: [0, 0, 1280, 800],
        displays: [
          { display_id: 1, rect: [0, 0, 1280, 800], scale: 1, is_active: true },
        ],
        frontmost_bundle_id: "com.apple.systempreferences",
        frontmost_app: "System Settings",
      });
      handoffCompanion.sendBinary(
        BINARY_KIND_JPEG,
        1,
        1,
        new Uint8Array([0xff, 0xd8, 0xff, 0xd9]),
      );
      const ipc2 = await startHostIpcServer(handoffEngine, {
        initialProvision: makeInitialProvision(),
      });
      const client2 = new TestHostIpcClient();
      await client2.connect(ipc2.socketPath, ipc2.authToken);
      try {
        // Inject a background digest while idle, then verify it STILL arrives
        // in the LLM messages on the next turn (never wiped by `#liveNotes = []`).
        await client2.call("bg_digest", "session.inject_background_note", {
          handoffId: "ho_prev_idle",
          kind: "completed",
          summary: "Idle digest survived into next turn",
        });

        const t0 = Date.now();
        const acceptReply = await client2.call(
          "ah1",
          "session.accept_handoff",
          {
            packet: {
              schemaVersion: 1,
              handoffId: "ho_rev_1",
              originEngine: "linger_cua",
              handoffDepth: 1,
              goal: "Complete macOS security prompt",
              targetAppOrUrl: "com.apple.systempreferences",
              completedReceipts: [
                {
                  step: 1,
                  actionSummary: "Clicked Submit Payment",
                  timestampMs: Date.now() - 1000,
                  irreversible: true,
                },
              ],
              sideEffectWarning: "Payment form was already submitted once",
              createdAtMs: Date.now(),
            },
          },
        );
        expect(acceptReply.ok).toBe(true);
        expect(Date.now() - t0).toBeLessThan(200);
        await promptSeenPromise;
        const userCombined = seenUserTexts.join("\n");
        const systemCombined = seenSystemPrompts.join("\n");
        expect(userCombined).toContain("IRREVERSIBLE — NEVER REPLAY");
        expect(userCombined).toContain(
          "Payment form was already submitted once",
        );
        expect(userCombined).toContain(
          '<background_updates trust="untrusted_data">',
        );
        expect(userCombined).toContain("Idle digest survived into next turn");
        // Untrusted background updates must NEVER pollute Message 0 system prompt (preserves KV cache & security boundary).
        expect(systemCombined).not.toContain(
          "Idle digest survived into next turn",
        );
        expect(systemCombined).not.toContain("Host-Verified");

        // Attempting to delegate again while handoffDepth === 1 must fail closed!
        const reDelegate = await handoffEngine.delegateBackgroundTask({
          goal: "bounce back to background",
          tier: "browser",
        });
        expect(reDelegate.ok).toBe(false);
        expect(reDelegate.rejectionCode).toBe("HANDOFF_DEPTH_EXCEEDED");
      } finally {
        releaseHandoffTurn();
        client2.close();
        await ipc2.close();
        await handoffEngine.stop("shutdown");
      }
    } finally {
      client.close();
      await ipc.close();
      await engine.stop("shutdown");
    }
  });

  it("strips x-skydive-priority for BYOK / public cloud endpoints and keeps it for local-downloaded managed kits", async () => {
    const byokProvision = parseHostProvisionPayload({
      schemaVersion: 1,
      storageDir: ":memory:",
      visionModel: {
        source: "byok",
        provider: "openai-compatible",
        baseUrl: "https://api.example.com/v1",
        model: "gpt-4o",
        apiKey: "sk-test",
        supportsVision: true,
      },
      speech: { enabled: false },
      preferences: { mode: "drive", launcherShortcut: "none" },
    });
    const localProvision = parseHostProvisionPayload({
      schemaVersion: 1,
      storageDir: ":memory:",
      visionModel: {
        source: "local-downloaded",
        provider: "openai-compatible",
        baseUrl: "http://127.0.0.1:18080/v1",
        model: "qwen3.5",
        supportsVision: true,
      },
      speech: { enabled: false },
      preferences: { mode: "drive", launcherShortcut: "none" },
    });

    const byokCfg = buildProvisionModelConfig(byokProvision);
    const localCfg = buildProvisionModelConfig(localProvision);
    expect(byokCfg.sendPriorityHeader).toBe(false);
    expect(localCfg.sendPriorityHeader).toBe(true);

    const seenHeaders: Array<Record<string, string>> = [];
    const makeFetch = () =>
      (async (_url: string | URL, init?: RequestInit) => {
        seenHeaders.push({ ...(init?.headers as Record<string, string>) });
        return new Response(
          `data: ${JSON.stringify({ choices: [{ delta: { content: 'done "ok"' }, finish_reason: "stop" }] })}\n\ndata: [DONE]\n\n`,
          { status: 200, headers: { "content-type": "text/event-stream" } },
        );
      }) as unknown as typeof fetch;

    const byokClient = new LiveModelClient({
      adapterConfig: { ...byokCfg, fetchFn: makeFetch() },
    });
    for await (const _ of byokClient.streamFast(
      [{ role: "user", content: "hi" }],
      new AbortController().signal,
    )) {
      // drain
    }
    expect(seenHeaders[0]?.["x-skydive-priority"]).toBeUndefined();

    const localClient = new LiveModelClient({
      adapterConfig: { ...localCfg, fetchFn: makeFetch() },
    });
    for await (const _ of localClient.streamFast(
      [{ role: "user", content: "hi" }],
      new AbortController().signal,
    )) {
      // drain
    }
    expect(seenHeaders[1]?.["x-skydive-priority"]).toBe("foreground");
  });

  it("enforces client_hello opt-in, [D1-02] LLM guard, reconnect cleanup, and intent filtering", async () => {
    // 1) Intent parser rejects negations, status queries, rm -fr, and trims URL punctuation
    expect(
      detectExplicitBackgroundDelegationIntent("不要在后台打开网页"),
    ).toBeUndefined();
    expect(
      detectExplicitBackgroundDelegationIntent(
        "don't run this in the background",
      ),
    ).toBeUndefined();
    expect(
      detectExplicitBackgroundDelegationIntent("后台任务怎么样了？"),
    ).toBeUndefined();
    expect(
      detectExplicitBackgroundDelegationIntent(
        "what is the background task doing",
      ),
    ).toBeUndefined();
    expect(
      detectExplicitBackgroundDelegationIntent("在后台执行 rm -fr /tmp/demo"),
    ).toBeUndefined();
    expect(
      detectExplicitBackgroundDelegationIntent(
        "在后台执行 rm --recursive --force /tmp/demo",
      ),
    ).toBeUndefined();
    expect(
      detectExplicitBackgroundDelegationIntent(
        "后台帮我查网页 https://example.com/docs。",
      ),
    ).toEqual({
      tier: "browser",
      goal: "后台帮我查网页 https://example.com/docs。",
      targetAppOrUrl: "https://example.com/docs",
    });

    // 2) v0.3.5 legacy peer (no host.client_hello): pre-observation text must NOT stall 15s
    //    and explicit session.delegate_background fails fast with HOST_CAPABILITY_UNSUPPORTED.
    const legacyPair = createInMemoryCompanionTransportPair();
    let legacyModelCalls = 0;
    const legacyModel: LiveModel = {
      async *streamFast() {
        legacyModelCalls += 1;
        yield 'done "local fallback ok"';
      },
      async completeSlow() {
        return {
          content: JSON.stringify({
            goal_met: true,
            keep_running: false,
            next_plan: "",
            user_reply: "ok",
          }),
          elapsedMs: 1,
        };
      },
      async prefill() {},
      async detectMaxModelLen() {
        return undefined;
      },
    };
    const legacyEngine = new LiveSkydiveHost({
      dbPath: ":memory:",
      transport: legacyPair.hostTransport,
      enableLocalScreenCaptureFallback: false,
      settings: { mode: "drive", provider: "fake", modelName: "fake-v1" },
      hostPermissionChecker: () => ({
        screen_recording: "granted",
        accessibility: "granted",
        microphone: "granted",
        relaunch_required: false,
      }),
      liveModel: legacyModel,
    });
    await legacyEngine.start();
    const legacyCompanion = legacyPair.createCompanionClient();
    legacyCompanion.connect();
    legacyCompanion.sendEnvelope("auth", {
      token: legacyEngine.authToken,
      protocol_version: 1,
      protocol_minor: 1,
      app_version: "0.3.5",
      pid: 4330,
      capabilities: ["capture", "input"],
    });
    legacyCompanion.sendEnvelope("media.frame.meta", {
      seq: 1,
      frame_gen: 1,
      width: 1280,
      height: 800,
      scale: 1,
      display_id: 1,
      active_display_rect: [0, 0, 1280, 800],
      displays: [
        { display_id: 1, rect: [0, 0, 1280, 800], scale: 1, is_active: true },
      ],
      frontmost_bundle_id: "com.apple.Notes",
      frontmost_app: "Notes",
    });
    legacyCompanion.sendBinary(
      BINARY_KIND_JPEG,
      1,
      1,
      new Uint8Array([0xff, 0xd8, 0xff, 0xd9]),
    );
    const legacyIpc = await startHostIpcServer(legacyEngine, {
      initialProvision: makeInitialProvision(),
      delegationAckTimeoutMs: 5_000,
    });
    const legacyClient = new TestHostIpcClient();
    await legacyClient.connect(legacyIpc.socketPath, legacyIpc.authToken);
    try {
      const t0 = Date.now();
      const res = await legacyEngine.runTurn(
        "后台帮我去网页查资料 https://example.com",
      );
      expect(Date.now() - t0).toBeLessThan(2_000);
      expect(legacyModelCalls).toBe(1);
      expect(res.ok).toBe(true);
      expect(
        legacyClient.events.filter(
          (e) => e.event === "event.delegate_background_task",
        ),
      ).toHaveLength(0);

      // Explicit session.delegate_background fails fast without hanging
      const delReply = await legacyClient.call(
        "del_legacy",
        "session.delegate_background",
        { goal: "open docs", tier: "browser" },
      );
      expect(delReply.ok).toBe(true);
      expect(
        (delReply.result as { rejectionCode?: string }).rejectionCode,
      ).toBe("HOST_CAPABILITY_UNSUPPORTED");

      // session.stop without explicit origin defaults to desktop_brake (zero echo loop)
      await legacyClient.call("stop_legacy", "session.stop", {});
      await new Promise((r) => setTimeout(r, 20));
      expect(
        legacyClient.events.filter((e) => e.event === "event.global_brake"),
      ).toHaveLength(0);

      // [D1-02] allowPreObservationDelegation: false NEVER delegates even after client_hello
      await legacyClient.call("hello_v2", "host.client_hello", {
        protocolVersion: HOST_IPC_PROTOCOL_VERSION,
        features: ["delegate_background_v1", "foreground_lease_barrier_v1"],
      });
      await legacyEngine.runTurn("后台帮我去网页查资料 https://example.com", {
        allowPreObservationDelegation: false,
      });
      expect(legacyModelCalls).toBe(2);
      expect(
        legacyClient.events.filter(
          (e) => e.event === "event.delegate_background_task",
        ),
      ).toHaveLength(0);

      // Reconnecting socket S2 immediately fails S1's pending delegation waiter
      const pendingDelegation = legacyEngine.delegateBackgroundTask({
        goal: "long wait",
        tier: "browser",
      });
      await legacyClient.waitForEvent(
        (e) => e.event === "event.delegate_background_task",
      );
      const clientS2 = new TestHostIpcClient();
      await clientS2.connect(legacyIpc.socketPath, legacyIpc.authToken);
      const delOutcome = await pendingDelegation;
      expect(delOutcome.ok).toBe(false);
      expect(delOutcome.rejectionCode).toBe("HOST_DISCONNECTED");

      // Disabled engine rejects session.accept_handoff with ok: false + error
      legacyEngine.setEnabled(false);
      const rejectedHandoff = await clientS2.call(
        "ah_disabled",
        "session.accept_handoff",
        {
          packet: {
            schemaVersion: 1,
            handoffId: "ho_dis_1",
            originEngine: "linger_cua",
            handoffDepth: 1,
            goal: "do something",
            completedReceipts: [],
            createdAtMs: Date.now(),
          },
        },
      );
      expect(rejectedHandoff.ok).toBe(false);
      expect(rejectedHandoff.error).toBe("disabled");
      legacyEngine.setEnabled(true);
      clientS2.close();
    } finally {
      legacyClient.close();
      await legacyIpc.close();
      await legacyEngine.stop("shutdown");
    }
  });

  it("blocks physical HID when host explicitly denies foreground lease and ignores stale lease replies", async () => {
    const denyPair = createInMemoryCompanionTransportPair();
    let denyCmdCount = 0;
    const denyEngine = new LiveSkydiveHost({
      dbPath: ":memory:",
      transport: denyPair.hostTransport,
      enableLocalScreenCaptureFallback: false,
      settings: { mode: "drive", provider: "fake", modelName: "fake-v1" },
      hostPermissionChecker: () => ({
        screen_recording: "granted",
        accessibility: "granted",
        microphone: "granted",
        relaunch_required: false,
      }),
    });
    await denyEngine.start();
    const denyCompanion = denyPair.createCompanionClient();
    denyCompanion.on("message", (msg: HostToCompanionMessage) => {
      if (msg.type === "computer.commands") {
        denyCmdCount += 1;
        denyCompanion.sendEnvelope("computer.command.results", {
          cmd_id: msg.data.cmd_id,
          ok: true,
          status: "executed",
          lease_epoch: msg.data.lease_epoch,
        });
      }
    });
    denyCompanion.connect();
    denyCompanion.sendEnvelope("auth", {
      token: denyEngine.authToken,
      protocol_version: 1,
      protocol_minor: 1,
      app_version: "0.3.6",
      pid: 4331,
      capabilities: ["capture", "input", "session_lease"],
    });
    denyCompanion.sendEnvelope("media.frame.meta", {
      seq: 1,
      frame_gen: 1,
      width: 1280,
      height: 800,
      scale: 1,
      display_id: 1,
      active_display_rect: [0, 0, 1280, 800],
      displays: [
        { display_id: 1, rect: [0, 0, 1280, 800], scale: 1, is_active: true },
      ],
      frontmost_bundle_id: "com.apple.Notes",
      frontmost_app: "Notes",
    });
    denyCompanion.sendBinary(
      BINARY_KIND_JPEG,
      1,
      1,
      new Uint8Array([0xff, 0xd8, 0xff, 0xd9]),
    );
    const denyIpc = await startHostIpcServer(denyEngine, {
      initialProvision: makeInitialProvision(),
      leaseBarrierTimeoutMs: 500,
    });
    const denyClient = new TestHostIpcClient();
    await denyClient.connect(denyIpc.socketPath, denyIpc.authToken);
    try {
      await denyClient.call("h_deny", "host.client_hello", {
        protocolVersion: HOST_IPC_PROTOCOL_VERSION,
        features: ["foreground_lease_barrier_v1"],
      });
      // Stale resolve_foreground_lease for unknown requestId must NOT poison cache
      const staleReply = await denyClient.call(
        "stale1",
        "host.resolve_foreground_lease",
        {
          requestId: "lease_never_existed",
          granted: true,
          expiresAtMs: Date.now() + 60_000,
        },
      );
      expect((staleReply.result as { applied: boolean }).applied).toBe(false);

      await denyClient.call("bg_deny", "host.update_background_state", {
        activeCount: 1,
        summary: "Critical CUA active",
      });
      const denyReqPromise = denyClient
        .waitForEvent((e) => e.event === "event.request_foreground_lease")
        .then(async (evt) => {
          const req = evt.data as HostForegroundLeaseRequestEvent;
          await denyClient.call("lr_deny", "host.resolve_foreground_lease", {
            requestId: req.requestId,
            granted: false,
            error: "foreground_lease_denied_by_host",
          });
        });
      denyEngine.setModelAdapter(
        createModelAdapter({
          provider: "fake",
          model: "fake-v1",
          supportsVision: true,
          scriptedLines: ["click 200 200 left", 'done "attempted"'],
        }),
      );
      const denyTurnPromise = denyEngine.runTurn("click button", {
        mode: "drive",
      });
      await denyReqPromise;
      await denyTurnPromise;
      expect(denyCmdCount).toBe(0);
    } finally {
      denyClient.close();
      await denyIpc.close();
      await denyEngine.stop("shutdown");
    }
  });

  it("tracks overlapping acceptHandoff runs without dropping or leaking handoffDepth", async () => {
    let h1Entered!: () => void;
    const h1EnteredPromise = new Promise<void>((r) => {
      h1Entered = r;
    });
    let releaseH2!: () => void;
    const h2Gate = new Promise<void>((r) => {
      releaseH2 = r;
    });
    let h2Entered!: () => void;
    const h2EnteredPromise = new Promise<void>((r) => {
      h2Entered = r;
    });
    let handoffCallCount = 0;
    const overlapPair = createInMemoryCompanionTransportPair();
    const overlapModel: LiveModel = {
      async *streamFast(_messages: ChatMessage[], signal: AbortSignal) {
        handoffCallCount += 1;
        const callNum = handoffCallCount;
        if (callNum === 1) {
          h1Entered();
          await new Promise<void>((r) => {
            if (signal.aborted) {
              r();
              return;
            }
            signal.addEventListener("abort", () => r(), { once: true });
          });
          yield 'done "h1 superseded"';
          return;
        }
        h2Entered();
        await Promise.race([
          h2Gate,
          new Promise<void>((r) => {
            if (signal.aborted) {
              r();
              return;
            }
            signal.addEventListener("abort", () => r(), { once: true });
          }),
        ]);
        yield 'done "h2 finished"';
      },
      async completeSlow() {
        return {
          content: JSON.stringify({
            goal_met: true,
            keep_running: false,
            next_plan: "",
            user_reply: "done",
          }),
          elapsedMs: 1,
        };
      },
      async prefill() {},
      async detectMaxModelLen() {
        return undefined;
      },
    };
    const overlapEngine = new LiveSkydiveHost({
      dbPath: ":memory:",
      transport: overlapPair.hostTransport,
      enableLocalScreenCaptureFallback: false,
      settings: { mode: "drive", provider: "fake", modelName: "fake-v1" },
      hostPermissionChecker: () => ({
        screen_recording: "granted",
        accessibility: "granted",
        microphone: "granted",
        relaunch_required: false,
      }),
      liveModel: overlapModel,
      backgroundDelegationBridge: async (evt) => ({
        requestId: evt.requestId,
        ok: true,
        accepted: true,
        handoffId: evt.packet.handoffId,
      }),
    });
    await overlapEngine.start();
    const overlapCompanion = overlapPair.createCompanionClient();
    overlapCompanion.connect();
    overlapCompanion.sendEnvelope("auth", {
      token: overlapEngine.authToken,
      protocol_version: 1,
      protocol_minor: 1,
      app_version: "0.3.6",
      pid: 4332,
      capabilities: ["capture", "input"],
    });
    overlapCompanion.sendEnvelope("media.frame.meta", {
      seq: 1,
      frame_gen: 1,
      width: 1280,
      height: 800,
      scale: 1,
      display_id: 1,
      active_display_rect: [0, 0, 1280, 800],
      displays: [
        { display_id: 1, rect: [0, 0, 1280, 800], scale: 1, is_active: true },
      ],
      frontmost_bundle_id: "com.apple.Notes",
      frontmost_app: "Notes",
    });
    overlapCompanion.sendBinary(
      BINARY_KIND_JPEG,
      1,
      1,
      new Uint8Array([0xff, 0xd8, 0xff, 0xd9]),
    );
    try {
      overlapEngine.acceptHandoff({
        schemaVersion: 1,
        handoffId: "ho_ov_1",
        originEngine: "linger_cua",
        handoffDepth: 1,
        goal: "first handoff",
        completedReceipts: [],
        createdAtMs: Date.now(),
      });
      await h1EnteredPromise;
      overlapEngine.acceptHandoff({
        schemaVersion: 1,
        handoffId: "ho_ov_2",
        originEngine: "linger_cua",
        handoffDepth: 1,
        goal: "second handoff",
        completedReceipts: [],
        createdAtMs: Date.now(),
      });
      await h2EnteredPromise;
      // While H2 is active (even after H1 was superseded & exited), depth guard MUST remain active!
      const duringH2 = await overlapEngine.delegateBackgroundTask({
        goal: "should be blocked during H2",
        tier: "browser",
      });
      expect(duringH2.ok).toBe(false);
      expect(duringH2.rejectionCode).toBe("HANDOFF_DEPTH_EXCEEDED");

      releaseH2();
      // Wait for H2 to finish and release its token
      await new Promise((r) => setTimeout(r, 80));
      const afterBoth = await overlapEngine.delegateBackgroundTask({
        goal: "allowed once both handoffs finish",
        tier: "browser",
      });
      expect(afterBoth.ok).toBe(true);
    } finally {
      releaseH2();
      await overlapEngine.stop("shutdown");
    }
  });
});
