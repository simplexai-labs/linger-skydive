import { setImmediate as tick } from "node:timers/promises";
import { afterEach, describe, expect, it, vi } from "vitest";
import { parseHostProvisionPayload } from "../host-bridge/host-ipc.js";
import { BINARY_KIND_MIC_PCM16 } from "../protocol/types.js";
import type { HostToCompanionMessage } from "../protocol/types.js";
import { createInMemoryCompanionTransportPair } from "../transport/companion-transport.js";
import { LiveSkydiveHost, type LiveSkydiveHostOptions } from "./host.js";

function deferred() {
  let release!: () => void;
  const wait = new Promise<void>((resolve) => {
    release = resolve;
  });
  return { wait, release };
}

const hosts: LiveSkydiveHost[] = [];
afterEach(async () => {
  vi.useRealTimers();
  for (const host of hosts.splice(0)) await host.stop();
});

async function setup(
  options: Partial<LiveSkydiveHostOptions> = {},
  strict = true,
) {
  const pair = createInMemoryCompanionTransportPair();
  const starts: string[] = [];
  const messages: HostToCompanionMessage[] = [];
  const host = new LiveSkydiveHost({
    dbPath: ":memory:",
    transport: pair.hostTransport,
    enableLocalScreenCaptureFallback: false,
    enableHostDirectOpen: false,
    voiceIntent: false,
    settings: { mode: "drive" },
    liveModel: {
      async *streamFast() {
        yield 'done "ok"\n';
      },
      async completeSlow() {
        return {
          content: '{"success":true,"continue":false,"plan":[]}',
          elapsedMs: 1,
        };
      },
      async prefill() {},
      async detectMaxModelLen() {
        return undefined;
      },
    },
    ...options,
  });
  hosts.push(host);
  host.loop.on((e) => {
    if (e.type === "task.started") starts.push(e.text ?? "");
  });
  await host.start();
  function connect() {
    const peer = pair.createCompanionClient();
    peer.on("message", (msg: HostToCompanionMessage) => messages.push(msg));
    peer.connect();
    peer.sendEnvelope("auth", {
      token: host.authToken,
      protocol_version: 1,
      protocol_minor: 1,
      app_version: "test",
      pid: 4567,
      capabilities: [
        "protocol.v1.1",
        "lease.actuator_epoch",
        "turn_cancel",
        "mic_control",
        "capture.idle_hibernate",
        "capture.exclusion_epoch",
        ...(strict ? ["turn_cancel_ack"] : []),
      ],
    });
    peer.sendEnvelope("permissions.status", {
      screen_recording: "granted",
      accessibility: "granted",
      microphone: "granted",
      relaunch_required: false,
    });
    return peer;
  }
  const peer = connect();
  const cancels = () =>
    messages
      .filter((m) => m.type === "turn.cancel")
      .map((m) => m.data.cancel_id);
  return { host, peer, connect, starts, messages, cancels };
}

describe("execution boundaries", () => {
  it.each(["before", "after"])(
    "does not lose a pending delegation on an old empty snapshot %s acceptance",
    async (timing) => {
      const entered = deferred(),
        resume = deferred();
      let id = "";
      const { host } = await setup(
        {
          backgroundDelegationBridge: async (event) => {
            id = event.packet.handoffId;
            entered.release();
            await resume.wait;
            return {
              requestId: event.requestId,
              handoffId: id,
              ok: true,
              accepted: true,
            };
          },
        },
        false,
      );
      const brakes = vi.fn();
      host.on("globalBrake", brakes);
      const request = host.delegateBackgroundTask({
        goal: "read documentation",
        tier: "pi",
      });
      await entered.wait;
      host.updateBackgroundState({ activeCount: 0, tasks: [] });
      if (timing === "after") {
        resume.release();
        await request;
      }
      host.setEnabled(false);
      resume.release();
      await request;
      expect(brakes).toHaveBeenCalledExactlyOnceWith(
        expect.objectContaining({ activeHandoffIds: [id] }),
      );
    },
  );
  it("preserves background mode for explicit provisioning and rejects a stale mode override", async () => {
    const config = parseHostProvisionPayload({
      schemaVersion: 1,
      storageDir: ":memory:",
      speech: { enabled: false },
      preferences: { mode: "background", launcherShortcut: "none" },
    });
    const { host } = await setup({}, false);
    const execute = vi
      .spyOn(host.executor, "execute")
      .mockImplementation(async (command) => ({
        command,
        startedAt: 1,
        finishedAt: 2,
        ok: true,
      }));
    expect.soft(config.preferences.mode).toBe("background");
    expect
      .soft(
        await host.executeDirectActionLine('open_app "Notes"', {
          modeOverride: "background",
        }),
      )
      .toMatchObject({ ok: false });
    expect.soft(execute).not.toHaveBeenCalled();
    expect
      .soft(host.updateSetting("mode", "background").state.mode)
      .toBe("background");
  });
  it.each(["direct", "turn"])(
    "revokes an admitted background %s before changing to drive",
    async (path) => {
      const { host, starts } = await setup(
        { settings: { mode: "background" } },
        false,
      );
      expect(host.getSettingsState().mode).toBe("background");
      const execute = vi
        .spyOn(host.executor, "execute")
        .mockImplementation(async (command) => ({
          command,
          startedAt: 1,
          finishedAt: 2,
          ok: true,
        }));
      const entered = deferred(),
        resume = deferred();
      let ready = false;
      vi.spyOn(host.frameStore, "latest").mockImplementation(() => {
        if (path === "direct") entered.release();
        return ready
          ? {
              seq: 1,
              ts: Date.now(),
              width: 10,
              height: 10,
              jpeg: new Uint8Array(0),
              companionSeq: 1,
              frameGen: 1,
            }
          : undefined;
      });
      vi.spyOn(
        host.executor,
        "alignToFrontmostAppDisplayIfNeeded",
      ).mockImplementation(async () => {
        entered.release();
        await resume.wait;
        return false;
      });
      vi.spyOn(host.frameStore, "capture").mockResolvedValue(undefined);
      const pending =
        path === "direct"
          ? host.executeDirectActionLine('type "example"')
          : host.runTurn("read this");
      await entered.wait;
      host.updateSetting("mode", "drive");
      ready = true;
      resume.release();
      const result = await pending;
      expect(result.ok).toBe(false);
      expect(execute).not.toHaveBeenCalled();
      expect(starts).toEqual([]);
    },
  );
  it("interrupts the current model before the replacement waits for display alignment", async () => {
    const entered = deferred(),
      resume = deferred(),
      aligning = deferred(),
      aligned = deferred();
    let previous: AbortSignal | undefined;
    const { host } = await setup(
      {
        liveModel: {
          async *streamFast(_input, signal) {
            if (!previous) {
              previous = signal;
              entered.release();
              await resume.wait;
            }
            yield 'done "ok"\n';
          },
          async completeSlow() {
            return {
              content:
                '{"goal_met":true,"keep_running":false,"next_plan":"","user_reply":""}',
              elapsedMs: 1,
            };
          },
          async prefill() {},
          async detectMaxModelLen() {
            return undefined;
          },
        },
      },
      false,
    );
    vi.spyOn(host.executor, "alignToFrontmostAppDisplayIfNeeded")
      .mockResolvedValueOnce(false)
      .mockImplementation(async () => {
        aligning.release();
        await aligned.wait;
        return false;
      });
    vi.spyOn(host.frameStore, "capture").mockResolvedValue(undefined);
    const first = host.runTurn("read first");
    await entered.wait;
    const second = host.runTurn("read second");
    await aligning.wait;
    const cancelled = previous?.aborted;
    resume.release();
    aligned.release();
    await Promise.all([first, second]);
    expect(cancelled).toBe(true);
  });
  it("notifies the outer host of an accepted handoff on disable without claiming it has ended", async () => {
    const { host } = await setup(
      {
        backgroundDelegationBridge: async (event) => ({
          requestId: event.requestId,
          handoffId: event.packet.handoffId,
          ok: true,
          accepted: true,
        }),
      },
      false,
    );
    const brakes = vi.fn();
    host.on("globalBrake", brakes);
    const accepted = await host.delegateBackgroundTask({
      goal: "read documentation",
      tier: "pi",
    });
    expect(accepted.accepted).toBe(true);
    host.setEnabled(false);
    expect(brakes).toHaveBeenCalledExactlyOnceWith(
      expect.objectContaining({ activeHandoffIds: [accepted.handoffId] }),
    );
    expect(host.getActiveHandoffIds()).toEqual([accepted.handoffId]);
    host.updateBackgroundState({ activeCount: 0, tasks: [] });
    expect(host.getActiveHandoffIds()).toHaveLength(0);
  });
  it.each([false, true])(
    "sends strict cancellation and waits for cleanup before transport shutdown (bridge=%s)",
    async (bridge) => {
      const { host, peer, messages, cancels } = await setup();
      const active = deferred();
      peer.on("message", (msg: HostToCompanionMessage) => {
        if (msg.type === "computer.commands") {
          if (msg.data.cmds[0]?.verb === "release")
            queueMicrotask(() =>
              peer.sendEnvelope("computer.command.results", {
                cmd_id: msg.data.cmd_id,
                ok: true,
                status: "succeeded",
              }),
            );
          else active.release();
        }
      });
      const action = host.executeDirectActionLine('open_app "Calculator"');
      await active.wait;
      if (bridge) host.stopSession("shutdown", { emitGlobalBrake: false });
      const stopped = host.stop("shutdown", 500);
      hosts.splice(hosts.indexOf(host), 1);
      await tick();
      const before = messages.map((m) => m.type);
      if (cancels()[0])
        peer.sendEnvelope("turn.cancelled", {
          cancel_id: cancels()[0],
          ok: true,
        });
      await stopped;
      await expect(action).resolves.toMatchObject({ ok: false });
      expect(before).toContain("turn.cancel");
      expect(before).not.toContain("session.stop");
      expect(messages.filter((m) => m.type === "session.stop")).toHaveLength(1);
      expect(host.getStatus().inputCleanup).toBeUndefined();
    },
  );
  it("does not start or retain a voice intent probe while disabled", async () => {
    const probes: AbortSignal[] = [];
    const classifier = Object.assign(
      async () => {
        throw Error("unexpected classification");
      },
      {
        prepare: async (signal: AbortSignal) => {
          probes.push(signal);
        },
      },
    );
    const { host } = await setup(
      { enabled: false, voiceIntent: classifier },
      false,
    );
    await tick();
    expect(probes).toHaveLength(0);
    host.setEnabled(true);
    await tick();
    expect(probes).toHaveLength(1);
    host.setEnabled(false);
    expect(probes[0]?.aborted).toBe(true);
  });
  it("does not let a foreground run or a partial clear an active direct hold", async () => {
    const { host, peer, starts } = await setup({}, false);
    const holding = deferred();
    const sent: string[] = [];
    const frame = {
      seq: 1,
      ts: Date.now(),
      width: 1280,
      height: 720,
      jpeg: new Uint8Array(0),
      companionSeq: 1,
      frameGen: 1,
    };
    vi.spyOn(host.frameStore, "latest").mockReturnValue(frame);
    vi.spyOn(host.frameStore, "capture").mockResolvedValue(frame);
    host.executor.onFrameMeta({
      seq: 1,
      frame_gen: 1,
      display_id: 1,
      width: 1280,
      height: 720,
      scale: 1,
      active_display_rect: [0, 0, 1280, 720],
      displays: [],
      cursor: { x: 0, y: 0 },
    });
    peer.on("message", (msg: HostToCompanionMessage) => {
      if (msg.type !== "computer.commands") return;
      const line = msg.data.cmds[0]!.line;
      sent.push(line);
      queueMicrotask(() => {
        peer.sendEnvelope("computer.command.results", {
          cmd_id: msg.data.cmd_id,
          ok: true,
          status: "succeeded",
        });
        if (line === "hold space") holding.release();
      });
    });
    const a = host.executeDirectActionLine("hold_key space 1800");
    await holding.wait;
    const b = host.runTurn("read queued");
    const partial = host.triggerRouter.onPartialTranscript("打开计算器");
    await tick();
    host.stopSession();
    await Promise.all([a, b, partial]);
    expect(starts).toEqual([]);
    expect(sent).toEqual(["hold space", "release all"]);
    expect(host.executionBlockedReason).toBeUndefined();
  });
  it("cancels an in-flight native operation before starting its replacement", async () => {
    const active = deferred();
    let models = 0;
    const { host, peer, starts, cancels } = await setup({
      liveModel: {
        async *streamFast() {
          models += 1;
          yield models === 1 ? "move 10 15\n" : 'done "ok"\n';
        },
        async completeSlow() {
          return {
            content:
              '{"goal_met":true,"keep_running":false,"next_plan":"","user_reply":""}',
            elapsedMs: 1,
          };
        },
        async prefill() {},
        async detectMaxModelLen() {
          return undefined;
        },
      },
    });
    const frame = {
      seq: 1,
      ts: Date.now(),
      width: 1280,
      height: 720,
      jpeg: new Uint8Array(0),
      companionSeq: 1,
      frameGen: 1,
    };
    vi.spyOn(host.frameStore, "latest").mockReturnValue(frame);
    vi.spyOn(host.frameStore, "capture").mockResolvedValue(frame);
    host.executor.onFrameMeta({
      seq: 1,
      frame_gen: 1,
      display_id: 1,
      width: 1280,
      height: 720,
      scale: 1,
      active_display_rect: [0, 0, 1280, 720],
      displays: [],
      cursor: { x: 0, y: 0 },
    });
    peer.on("message", (msg: HostToCompanionMessage) => {
      if (msg.type !== "computer.commands") return;
      if (msg.data.cmds[0]?.verb === "release")
        queueMicrotask(() =>
          peer.sendEnvelope("computer.command.results", {
            cmd_id: msg.data.cmd_id,
            ok: true,
            status: "succeeded",
          }),
        );
      else active.release();
    });
    const a = host.runTurn("move cursor");
    await active.wait;
    const b = host.runTurn("new question");
    await tick();
    expect(cancels()).toHaveLength(1);
    expect(starts).toEqual(["move cursor"]);
    peer.sendEnvelope("turn.cancelled", { cancel_id: cancels()[0], ok: true });
    await expect(a).resolves.toMatchObject({ status: "superseded" });
    await expect(b).resolves.toMatchObject({ ok: true });
    expect(models).toBe(2);
    expect(starts).toEqual(["move cursor", "new question"]);
  });
  it("closes an instant lease even when no final speech arrives", async () => {
    const { host, peer } = await setup({}, false);
    peer.on("message", (msg: HostToCompanionMessage) => {
      if (msg.type === "computer.commands")
        queueMicrotask(() =>
          peer.sendEnvelope("computer.command.results", {
            cmd_id: msg.data.cmd_id,
            ok: false,
            status: "skipped",
            error: "open_target_ambiguous",
          }),
        );
    });
    await host.triggerRouter.onPartialTranscript("打开计算器");
    expect(host.executor.activeLease).toBeUndefined();
  });
  it("never lets a late display alignment supersede a newer task", async () => {
    const { host, starts } = await setup({}, false);
    const entered = deferred(),
      resume = deferred();
    vi.spyOn(host.executor, "alignToFrontmostAppDisplayIfNeeded")
      .mockImplementationOnce(async () => {
        entered.release();
        await resume.wait;
        return false;
      })
      .mockResolvedValue(false);
    vi.spyOn(host.frameStore, "capture").mockResolvedValue(undefined);
    const a = host.runTurn("read first");
    await entered.wait;
    const b = await host.runTurn("read second");
    resume.release();
    expect(b.ok).toBe(true);
    await expect(a).resolves.toMatchObject({
      status: "superseded",
      ok: false,
      records: [],
    });
    expect(starts).toEqual(["read second"]);
  });
  it.each(["user_stop", "user_takeover", "audio.clear"])(
    "invalidates a late final transcript on %s without retiring hands-free listening",
    async (reason) => {
      const transcribing = deferred(),
        finish = deferred();
      const { host, peer, starts } = await setup(
        {
          settings: {
            mode: "drive",
            voiceMode: "local-live",
            voiceSttEnabled: true,
          },
          useNeuralVad: false,
          neuralVadFactory: false,
          voiceConfigResolver: () => ({
            voiceMode: "local-live",
            handsFree: true,
            useNeuralVad: false,
            neuralVadFactory: false,
            minVoicedMs: 80,
            vadOptions: { startMs: 40, hangoverMs: 600, minDb: -45 },
            sttAdapter: {
              id: "test-stt",
              async transcribe() {
                transcribing.release();
                await finish.wait;
                return { text: "read delayed report", durationMs: 400 };
              },
            },
          }),
        },
        false,
      );
      vi.spyOn(host.frameStore, "capture").mockResolvedValue(undefined);
      peer.sendEnvelope("mic.state", { state: "listening" });
      const samples = Int16Array.from({ length: 6000 }, (_, i) =>
        Math.round(Math.sin((2 * Math.PI * 440 * i) / 24000) * 12000),
      );
      peer.sendBinary(
        BINARY_KIND_MIC_PCM16,
        Date.now(),
        1,
        new Uint8Array(samples.buffer),
      );
      const final = host.voice.handleAudioEnd(true);
      await transcribing.wait;
      if (reason === "audio.clear")
        peer.sendEnvelope("audio.clear", { reason: "escape" });
      else
        peer.sendEnvelope("computer.input.nack", { reason, held_released: [] });
      finish.release();
      await final;
      await tick();
      expect(starts).toEqual([]);
      expect(host.voice.isHandsFree).toBe(true);
    },
  );
  it("stops an independent foreground session when its companion disconnects", async () => {
    const entered = deferred(),
      resume = deferred();
    const { host, peer, connect } = await setup(
      {
        liveModel: {
          async *streamFast() {
            entered.release();
            await resume.wait;
            yield 'done "ok"\n';
          },
          async completeSlow() {
            throw new Error("unexpected slow call");
          },
          async prefill() {},
          async detectMaxModelLen() {
            return undefined;
          },
        },
      },
      false,
    );
    const a = host.dualTrackScheduler.runForegroundTask({
      sessionId: "separate",
      prompt: "read report",
    });
    await entered.wait;
    peer.close();
    connect();
    resume.release();
    await expect(a).resolves.toMatchObject({ event: { status: "cancelled" } });
  });
  it("requires neutral system input after losing the owner of an active hold", async () => {
    const { host, peer, connect, cancels, messages } = await setup();
    const held = deferred();
    vi.spyOn(host.frameStore, "latest").mockReturnValue({
      seq: 1,
      ts: Date.now(),
      width: 1280,
      height: 720,
      jpeg: new Uint8Array(0),
      companionSeq: 1,
      frameGen: 1,
    });
    host.executor.onFrameMeta({
      seq: 1,
      frame_gen: 1,
      display_id: 1,
      width: 1280,
      height: 720,
      scale: 1,
      active_display_rect: [0, 0, 1280, 720],
      displays: [],
      cursor: { x: 0, y: 0 },
    });
    peer.on("message", (msg: HostToCompanionMessage) => {
      if (
        msg.type === "computer.commands" &&
        msg.data.cmds[0]?.line === "hold shift"
      )
        held.release();
    });
    const action = host.executeDirectActionLine("key_down shift");
    await held.wait;
    peer.close();
    await action;
    const next = connect();
    const recovery = messages
      .filter((m) => m.type === "turn.cancel")
      .at(-1)?.data;
    next.sendEnvelope("turn.cancelled", {
      cancel_id: cancels().at(-1),
      ok: true,
    });
    await tick();
    expect(host.executionBlockedReason).toBe("input_cleanup_unverified");
    expect(recovery).toMatchObject({ verify_neutral: true });
    expect(host.executor.hasUnsettledInput()).toBe(true);
    host.stopSession();
    next.sendEnvelope("turn.cancelled", {
      cancel_id: cancels().at(-1),
      ok: true,
      neutral: true,
    });
    await tick();
    expect(host.executionBlockedReason).toBeUndefined();
    expect(host.executor.hasUnsettledInput()).toBe(false);
  });
  it("allows repeated legacy stops to finish on a genuine release receipt", async () => {
    const { host, peer } = await setup({}, false);
    const releasing = deferred();
    let id: string | undefined;
    vi.spyOn(host.frameStore, "latest").mockReturnValue({
      seq: 1,
      ts: Date.now(),
      width: 1280,
      height: 720,
      jpeg: new Uint8Array(0),
      companionSeq: 1,
      frameGen: 1,
    });
    host.executor.onFrameMeta({
      seq: 1,
      frame_gen: 1,
      display_id: 1,
      width: 1280,
      height: 720,
      scale: 1,
      active_display_rect: [0, 0, 1280, 720],
      displays: [],
      cursor: { x: 0, y: 0 },
    });
    peer.on("message", (msg: HostToCompanionMessage) => {
      if (msg.type !== "computer.commands") return;
      if (msg.data.cmds[0]?.line === "release all") {
        id = msg.data.cmd_id;
        releasing.release();
      } else
        queueMicrotask(() =>
          peer.sendEnvelope("computer.command.results", {
            cmd_id: msg.data.cmd_id,
            ok: true,
            status: "succeeded",
          }),
        );
    });
    const action = host.executeDirectActionLine("key_down shift");
    await releasing.wait;
    host.stopSession();
    host.stopSession();
    peer.sendEnvelope("computer.command.results", {
      cmd_id: id,
      ok: true,
      status: "succeeded",
    });
    await action;
    await tick();
    expect(host.executionBlockedReason).toBeUndefined();
  });
  it("clears watches on disable and never announces Ready while disabled", async () => {
    const { host, messages } = await setup({}, false);
    host.addProactiveWatch("notify when a message arrives");
    expect(host.loop.activeWatches).toHaveLength(1);
    const offset = messages.length;
    host.setEnabled(false);
    await tick();
    expect(host.loop.activeWatches).toHaveLength(0);
    expect(
      messages
        .slice(offset)
        .filter(
          (m) =>
            m.type === "computer.label.updated" && m.data.label === "Ready",
        ),
    ).toEqual([]);
    host.setEnabled(true);
    expect(host.loop.activeWatches).toHaveLength(0);
  });
  it.each(["打开计算器或者备忘录", "打开计算器"])(
    "explains a paused launch without claiming completion for %s",
    async (goal) => {
      const { host, messages } = await setup(
        {
          liveModel: {
            async *streamFast() {
              yield 'open_app "Notes"\nsay "已经打开"\ndone "已经打开"\n';
            },
            async completeSlow() {
              throw new Error("unexpected reflection");
            },
            async prefill() {},
            async detectMaxModelLen() {
              return undefined;
            },
          },
        },
        false,
      );
      vi.spyOn(host.frameStore, "latest").mockReturnValue({
        seq: 1,
        ts: Date.now(),
        width: 1280,
        height: 720,
        jpeg: new Uint8Array(0),
        companionSeq: 1,
        frameGen: 1,
      });
      const result = await host.runTurn(goal);
      expect(result).toMatchObject({
        ok: false,
        status: "paused",
        error: goal.includes("或")
          ? "open_target_ambiguous"
          : "open_target_mismatch",
      });
      expect(
        messages.filter((m) => m.type === "computer.commands"),
      ).toHaveLength(0);
      expect(
        messages.filter((m) => m.type === "say").map((m) => m.data),
      ).toEqual([
        expect.objectContaining({
          speak: false,
          text: expect.stringMatching(goal.includes("或") ? /哪一个/ : /不符/),
        }),
      ]);
    },
  );
  it("starts disabled companions hibernated and explicitly reopens only on enable", async () => {
    const { host, messages, peer, connect } = await setup(
      { enabled: false },
      false,
    );
    peer.close();
    connect();
    expect(
      messages
        .filter((m) => m.type === "session.created")
        .map((m) => m.data.enabled),
    ).toEqual([false, false]);
    expect(
      messages
        .filter((m) => m.type === "capture.power")
        .map((m) => m.data.state),
    ).toEqual(["hibernate", "hibernate"]);
    expect(host.getCapturePowerSnapshot().hostState).toBe("hibernated");
    host.setEnabled(true);
    expect(
      messages.filter((m) => m.type === "capture.power").at(-1)?.data,
    ).toMatchObject({ enabled: true, state: "active" });
    host.setEnabled(false);
    expect(
      messages.filter((m) => m.type === "capture.power").at(-1)?.data,
    ).toMatchObject({ enabled: false, state: "hibernate" });
  });
  it.each(["user_stop", "user_takeover"] as const)(
    "stops independent foreground loops on %s",
    async (reason) => {
      const active = deferred(),
        latch = deferred();
      const { host, peer } = await setup(
        {
          liveModel: {
            async *streamFast() {
              active.release();
              await latch.wait;
              yield 'done "ok"\n';
            },
            async completeSlow() {
              throw new Error("unexpected slow call");
            },
            async prefill() {},
            async detectMaxModelLen() {
              return undefined;
            },
          },
        },
        false,
      );
      const task = host.dualTrackScheduler.runForegroundTask({
        sessionId: "another",
        prompt: "read report",
      });
      await active.wait;
      peer.sendEnvelope("computer.input.nack", { reason, held_released: [] });
      latch.release();
      await expect(task).resolves.toMatchObject({
        event: { status: "cancelled" },
      });
    },
  );

  it.each(["failed release", "stop during hold"])(
    "requires verified key cleanup after %s",
    async (scenario) => {
      const { host, peer } = await setup();
      const lines: string[] = [];
      vi.spyOn(host.frameStore, "latest").mockReturnValue({
        seq: 1,
        ts: Date.now(),
        width: 1280,
        height: 720,
        jpeg: new Uint8Array(0),
        companionSeq: 1,
        frameGen: 1,
      });
      host.executor.onFrameMeta({
        seq: 1,
        frame_gen: 1,
        display_id: 1,
        width: 1280,
        height: 720,
        scale: 1,
        active_display_rect: [0, 0, 1280, 720],
        displays: [],
        cursor: { x: 0, y: 0 },
      });
      let fail = scenario === "failed release";
      peer.on("message", (msg: HostToCompanionMessage) => {
        if (msg.type === "computer.commands") {
          const line = msg.data.cmds[0]!.line;
          lines.push(line);
          const ok = !(fail && line === "release all");
          queueMicrotask(() => {
            peer.sendEnvelope("computer.command.results", {
              cmd_id: msg.data.cmd_id,
              ok,
              status: ok ? "succeeded" : "error",
              ...(ok ? {} : { error: "release_failed" }),
            });
            if (line === "hold space")
              setImmediate(() => host.setEnabled(false));
          });
        }
        if (msg.type === "turn.cancel")
          queueMicrotask(() =>
            peer.sendEnvelope("turn.cancelled", {
              cancel_id: msg.data.cancel_id,
              ok: true,
            }),
          );
      });
      if (fail) {
        const result = await host.executeDirectActionLine("key_down shift");
        expect(host.getStatus().inputCleanup).toBe("unverified");
        expect(result).toMatchObject({
          ok: false,
          error: "input_cleanup_unverified",
        });
        expect(await host.executeDirectActionLine("press a")).toMatchObject({
          ok: false,
          error: "input_cleanup_unverified",
        });
        expect(lines).toEqual(["hold shift", "release all"]);
        fail = false;
        host.stopSession();
        await tick();
        expect(host.executionBlockedReason).toBeUndefined();
      } else {
        expect(
          await host.executeDirectActionLine("hold_key space 900"),
        ).toMatchObject({ ok: false });
        await tick();
        expect(lines).toEqual(["hold space", "release all"]);
      }
    },
  );
  it("returns idle after a single Escape interrupts a direct command and confirms cleanup", async () => {
    const { host, peer } = await setup();
    const active = deferred();
    peer.on("message", (msg: HostToCompanionMessage) => {
      if (msg.type === "computer.commands") {
        if (msg.data.cmds[0]?.verb !== "release") active.release();
        else
          queueMicrotask(() =>
            peer.sendEnvelope("computer.command.results", {
              cmd_id: msg.data.cmd_id,
              ok: true,
              status: "succeeded",
            }),
          );
      }
      if (msg.type === "turn.cancel")
        queueMicrotask(() =>
          peer.sendEnvelope("turn.cancelled", {
            cancel_id: msg.data.cancel_id,
            ok: true,
          }),
        );
    });
    const action = host.executeDirectActionLine('open_app "Calculator"');
    await active.wait;
    peer.sendEnvelope("computer.input.nack", {
      reason: "user_stop",
      held_released: [],
    });
    await expect(action).resolves.toMatchObject({
      ok: false,
      error: "aborted",
    });
    await tick();
    expect(host.getStatus().inputCleanup).toBeUndefined();
    expect(host.getBuddyState()).toBe("idle");
    expect(host.getStatus().state).not.toBe("working");
  });
  it("ignores late mic and launcher activity, notes and watches during disable", async () => {
    const { host, peer, messages } = await setup({}, false);
    host.setEnabled(false);
    messages.length = 0;
    peer.sendEnvelope("launcher.state", {
      visible: true,
      working: false,
      state: "idle",
      settings_ready: true,
    });
    peer.sendEnvelope("mic.state", { state: "listening" });
    host.addProactiveWatch("report changes");
    const result = host.injectBackgroundNote({
      kind: "completed",
      summary: "stale",
      speak: true,
    });
    expect(
      messages.filter(
        (m) => m.type === "computer.inspect.request" || m.type === "say",
      ),
    ).toEqual([]);
    expect(result.injected).toBe(false);
    expect(host.getBackgroundDigests()).toEqual([]);
    expect(host.loop.activeWatches).toEqual([]);
  });
  it("never delegates a completed GUI turn through stuck fallback", async () => {
    const { host } = await setup();
    const bridge = vi.fn(async ({ requestId }: { requestId: string }) => ({
      requestId,
      ok: true,
      accepted: true,
    }));
    host.setBackgroundDelegationBridge(bridge);
    vi.spyOn(host.loop, "submitTask").mockResolvedValue({
      type: "task.completed",
      taskId: "successful",
      kind: "task",
      status: "completed",
      steps: 1,
      totalMs: 1,
      cacheHitRatio: 0,
      hadGuiAttempt: true,
    });
    const result = await host.runTurn("open the report");
    expect(bridge).not.toHaveBeenCalled();
    expect(result).toMatchObject({ ok: true, status: "completed" });
  });

  it("keeps permission prompts, unmute and lease acquisition closed while disabled", async () => {
    const { host, messages } = await setup({}, false);
    host.setEnabled(false);
    void host.requestPermission("accessibility", "open_settings");
    expect(messages.filter((m) => m.type === "permissions.prompt")).toEqual([]);
    expect(host.controlCompanionMic("unmute")).toBe(false);
    expect(
      host.dualTrackScheduler.tryAcquirePhysicalLease("standalone"),
    ).toMatchObject({ ok: false, error: "disabled" });
  });
  it("disables every ingress before waking, recording, delegating or sending input", async () => {
    const { host, peer, messages, starts } = await setup({}, false);
    const bridge = vi.fn(async ({ requestId }: { requestId: string }) => ({
      requestId,
      ok: true,
    }));
    host.setBackgroundDelegationBridge(bridge);
    host.setEnabled(false);
    const history = host.getSessionHistory().length;
    const wake = vi.spyOn(host, "wakeCapture");
    messages.length = 0;
    peer.sendEnvelope("input.text", { text: "打开计算器" });
    peer.sendEnvelope("voice.partial_transcript", {
      seq: 1,
      partial_text: "打开计算器",
    });
    host.open();
    const direct = await host.executeDirectActionLine("clear");
    expect(direct).toMatchObject({ ok: false, error: "disabled" });
    for (const fromSpeech of [true, false])
      await expect(host.runTurn("A", { fromSpeech })).resolves.toMatchObject({
        ok: false,
        error: "disabled",
      });
    await expect(host.captureSnapshot({ waitMs: 0 })).resolves.toEqual({
      ok: false,
      error: "disabled",
    });
    await expect(
      host.delegateBackgroundTask({ goal: "read file", tier: "pi" }),
    ).resolves.toMatchObject({ ok: false, error: "disabled" });
    await expect(host.executeDelegation({})).resolves.toMatchObject({
      ok: false,
      error: "disabled",
    });
    await expect(
      host.executeRendererDelegationIntent({ grantId: "a" }),
    ).resolves.toMatchObject({ ok: false, error: "disabled" });
    await expect(
      host.triggerRouter.onPartialTranscript("打开计算器"),
    ).resolves.toMatchObject({ action: "cancelled" });
    await expect(host.loop.submitTask("A")).resolves.toMatchObject({
      status: "cancelled",
      reason: "disabled",
    });
    await expect(
      host.dualTrackScheduler.submitPtcBackgroundTask({ prompt: "probe" }),
    ).rejects.toThrow("disabled");
    await tick();
    expect(host.getStatus().enabled).toBe(false);
    expect(host.getSessionHistory()).toHaveLength(history);
    expect(bridge).not.toHaveBeenCalled();
    expect(wake).not.toHaveBeenCalled();
    expect(starts).toEqual([]);
    expect(
      messages.filter((m) =>
        [
          "computer.commands",
          "confirm.request",
          "launcher.open",
          "computer.inspect.request",
        ].includes(m.type),
      ),
    ).toHaveLength(0);
  });

  it("revokes active and queued direct input across a disable / enable cycle", async () => {
    const latch = deferred(),
      active = deferred();
    const signals: AbortSignal[] = [];
    const { host } = await setup(
      {
        liveExecutor: {
          beginTask() {},
          async endTask() {},
          async releaseAll() {},
          async execute(command, _frame, signal) {
            signals.push(signal);
            active.release();
            await latch.wait;
            return { command, ok: true, startedAt: 0, finishedAt: 1 };
          },
        },
      },
      false,
    );
    const a = host.executeDirectActionLine("clear");
    await active.wait;
    const b = host.executeDirectActionLine("clear");
    host.setEnabled(false);
    const during = host.executeDirectActionLine("clear");
    host.setEnabled(true);
    latch.release();
    const results = await Promise.all([a, b, during]);
    expect(signals.map((s) => s.aborted)).toEqual([true]);
    expect(results.map((r) => r.ok)).toEqual([false, false, false]);
    expect(results[2]?.error).toBe("disabled");
    await expect(host.executeDirectActionLine("clear")).resolves.toMatchObject({
      ok: true,
    });
    expect(signals).toHaveLength(2);
  });

  it.each(["disabled", "user_stop", "escape_killswitch"] as const)(
    "stops the background loop and its queue on %s",
    async (reason) => {
      const active = deferred();
      const { host } = await setup(
        {
          liveModel: {
            async *streamFast(_, signal) {
              active.release();
              if (!signal.aborted)
                await new Promise<void>((resolve) =>
                  signal.addEventListener("abort", () => resolve(), {
                    once: true,
                  }),
                );
              yield 'done "ok"\n';
            },
            async completeSlow() {
              throw new Error("unexpected slow call");
            },
            async prefill() {},
            async detectMaxModelLen() {
              return undefined;
            },
          },
        },
        false,
      );
      const worker = {
        sessionId: "bg-test",
        prompt: "read report",
        workerKind: "ptc" as const,
        executor: {
          beginTask() {},
          async endTask() {},
          async releaseAll() {},
          async execute() {
            throw new Error("unexpected input");
          },
        },
      };
      const result = host.runBackgroundSessionTask(worker);
      await active.wait;
      const queued = host.runBackgroundSessionTask(worker).then(
        () => false,
        (err: Error) => err.message.includes("cancelled"),
      );
      if (reason === "disabled") host.setEnabled(false);
      else host.stopSession(reason);
      await tick();
      expect(host.dualTrackScheduler.activeBackgroundCount).toBe(0);
      await expect(result).resolves.toMatchObject({
        event: { status: "cancelled" },
      });
      await expect(queued).resolves.toBe(true);
      if (reason === "disabled")
        await expect(host.runBackgroundSessionTask(worker)).rejects.toThrow(
          "disabled",
        );
    },
  );
  it.each([
    "user_stop",
    "escape_killswitch",
    "user_takeover",
    "audio.clear",
  ] as const)(
    "cancels pending instant, partial, typed and final submissions on %s",
    async (reason) => {
      const latch = deferred();
      const signals: AbortSignal[] = [];
      const { host, peer, starts } = await setup({
        liveExecutor: {
          beginTask() {},
          async endTask() {},
          async releaseAll() {},
          async execute(command, _frame, signal) {
            signals.push(signal);
            await latch.wait;
            return { command, ok: true, startedAt: 0, finishedAt: 1 };
          },
        },
      });
      const first = host.triggerRouter.onPartialTranscript("打开计算器");
      const second = host.triggerRouter.onPartialTranscript("打开Safari");
      const a = host.runTurn("A");
      const b = host.runTurn("B", { fromSpeech: true });
      await tick();
      expect(signals).toHaveLength(1);
      if (reason === "audio.clear")
        peer.sendEnvelope("audio.clear", { reason: "escape" });
      else
        peer.sendEnvelope("computer.input.nack", { reason, held_released: [] });
      latch.release();
      await Promise.all([first, second]);
      const results = await Promise.all([a, b]);
      expect(signals.map((s) => s.aborted)).toEqual([true]);
      expect(starts).toEqual([]);
      for (const result of results)
        expect(result).toMatchObject({ ok: false, status: "cancelled" });
    },
  );

  it("keeps cleanup blocked across crossed acknowledgements, negative results and reconnect", async () => {
    const { host, peer, connect, cancels } = await setup();
    host.stopSession();
    host.stopSession();
    const [first, second] = cancels();
    expect(first).toEqual(expect.any(String));
    expect(second).not.toBe(first);
    peer.sendEnvelope("turn.cancelled", { cancel_id: first, ok: true });
    expect(host.executionBlockedReason).toBe("input_cleanup_pending");
    const pending = host.runTurn("B");
    peer.sendEnvelope("turn.cancelled", { cancel_id: second, ok: false });
    await expect(pending).resolves.toMatchObject({
      ok: false,
      error: "input_cleanup_unverified",
    });
    expect(host.getStatus().inputCleanup).toBe("unverified");
    peer.sendEnvelope("turn.cancelled", { cancel_id: second, ok: true });
    await expect(host.runTurn("B")).resolves.toMatchObject({
      ok: false,
      error: "input_cleanup_unverified",
    });
    peer.close();
    const next = connect();
    const retry = cancels().at(-1);
    expect(retry).not.toBe(second);
    next.sendEnvelope("turn.cancelled", { cancel_id: second, ok: true });
    expect(host.getStatus().inputCleanup).toBe("pending");
    next.sendEnvelope("turn.cancelled", { cancel_id: retry, ok: true });
    await tick();
    expect(host.getStatus().inputCleanup).toBeUndefined();
    expect(host.executionBlockedReason).toBeUndefined();
  });

  it("does not infer a successful cancellation from timeout or a late ack", async () => {
    const { host, peer, cancels } = await setup();
    vi.useFakeTimers();
    host.stopSession();
    await vi.advanceTimersByTimeAsync(5000);
    expect(host.getStatus().inputCleanup).toBe("unverified");
    peer.sendEnvelope("turn.cancelled", { cancel_id: cancels()[0], ok: true });
    expect(host.getStatus().inputCleanup).toBe("unverified");
    host.stopSession();
    peer.sendEnvelope("turn.cancelled", { cancel_id: cancels()[1], ok: true });
    await tick();
    expect(host.executionBlockedReason).toBeUndefined();
  });
});
