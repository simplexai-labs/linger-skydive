import { setImmediate as tick } from "node:timers/promises";
import { describe, expect, it } from "vitest";
import { DesktopActuatorLeaseManager } from "../protocol/contracts.js";
import type {
  ComputerCommandsData,
  HostToCompanionMessage,
} from "../protocol/types.js";
import { createInMemoryCompanionTransportPair } from "../transport/companion-transport.js";
import { CompanionExecutor } from "./companion-executor.js";
import { parseLiveCommand } from "./grammar.js";
import { LiveSkydiveHost } from "./host.js";

function setup(leases: DesktopActuatorLeaseManager) {
  const commands: ComputerCommandsData[] = [];
  const executor = new CompanionExecutor({
    getSessionId: () => "same-session",
    leaseManager: leases,
    transport: {
      isClientConnected: true,
      sendJson(type, data) {
        if (type === "computer.commands")
          commands.push(data as ComputerCommandsData);
        return true;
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
  executor.onFrameMeta({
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
  executor.beginTask();
  function run(line: string, controller = new AbortController()) {
    return executor.execute(parseLiveCommand(line)!, frame, controller.signal);
  }
  function acknowledge(ok = true, index = commands.length - 1) {
    return executor.onCommandResult({
      cmd_id: commands[index]!.cmd_id,
      ok,
      status: ok ? "succeeded" : "error",
      ...(ok ? {} : { error: "release_failed" }),
    });
  }
  return { executor, commands, run, acknowledge };
}

function preempt(leases: DesktopActuatorLeaseManager) {
  return leases.acquire({ owner: "computer-daemon", preempt: true });
}

describe("shared physical input ownership", () => {
  it.each(["key_down shift", "mouse_down 420 310"])(
    "keeps %s exclusive through a failed cleanup, expiry and a verified retry",
    async (line) => {
      let now = 0;
      const leases = new DesktopActuatorLeaseManager({ now: () => now });
      const { executor, commands, run, acknowledge } = setup(leases);
      try {
        const down = run(line);
        await tick();
        acknowledge();
        expect((await down).ok).toBe(true);
        expect(preempt(leases).ok).toBe(false);
        expect(
          leases.acquire({
            owner: "skydive",
            leaseId: executor.activeLease!.leaseId,
          }).ok,
        ).toBe(false);
        const ending = executor.endTask();
        expect(commands.at(-1)?.cmds[0]?.line).toBe("release all");
        now = 200_000;
        expect(preempt(leases).ok).toBe(false);
        acknowledge(false);
        await ending;
        expect(executor.hasUnverifiedRelease).toBe(true);
        expect(preempt(leases).ok).toBe(false);
        const retry = executor.endTask();
        expect(acknowledge(true, 1)).toBe(false);
        expect(preempt(leases).ok).toBe(false);
        acknowledge();
        await retry;
        expect(preempt(leases).ok).toBe(true);
      } finally {
        executor.dispose();
        leases.dispose();
      }
    },
  );

  it.each(["key_down shift", "hold_key space 100"])(
    "does not dispatch %s during a pending release",
    async (line) => {
      const leases = new DesktopActuatorLeaseManager();
      const { executor, commands, run, acknowledge } = setup(leases);
      try {
        const down = run("key_down shift");
        await tick();
        acknowledge();
        await down;
        const cleanup = executor.releaseAll();
        const next = run(line);
        await tick();
        expect(commands.map((packet) => packet.cmds[0]?.line)).toEqual([
          "hold shift",
          "release all",
        ]);
        expect(await next).toMatchObject({
          ok: false,
          error: "input_cleanup_pending",
        });
        acknowledge();
        await cleanup;
        await executor.endTask();
        expect(preempt(leases).ok).toBe(true);
      } finally {
        executor.dispose();
        leases.dispose();
      }
    },
  );

  it("keeps a timed hold exclusive after its down receipt and during abort", async () => {
    const leases = new DesktopActuatorLeaseManager();
    const { executor, commands, run, acknowledge } = setup(leases);
    const controller = new AbortController();
    try {
      const hold = run("hold_key space 1500", controller);
      await tick();
      acknowledge();
      await tick();
      expect(preempt(leases).ok).toBe(false);
      controller.abort();
      await tick();
      expect(commands.at(-1)?.cmds[0]?.line).toBe("release all");
      expect(preempt(leases).ok).toBe(false);
      acknowledge();
      await hold;
      await executor.endTask();
      expect(preempt(leases).ok).toBe(true);
    } finally {
      controller.abort();
      executor.dispose();
      leases.dispose();
    }
  });

  it("does not mistake a late key-down receipt for a release", async () => {
    const leases = new DesktopActuatorLeaseManager();
    const { executor, run, acknowledge } = setup(leases);
    try {
      const controller = new AbortController();
      const down = run("key_down shift", controller);
      await tick();
      controller.abort();
      await down;
      expect(acknowledge()).toBe(true);
      expect(preempt(leases).ok).toBe(false);
      const ending = executor.endTask();
      acknowledge();
      await ending;
      expect(preempt(leases).ok).toBe(true);
    } finally {
      executor.dispose();
      leases.dispose();
    }
  });

  it("does not reuse a process-exit proof for another task of the same session", async () => {
    const leases = new DesktopActuatorLeaseManager();
    const { executor, run, acknowledge } = setup(leases);
    try {
      const prior = run("press a");
      await tick();
      const stale = executor.createInputRecoveryConfirm("same-session")!;
      acknowledge();
      await prior;
      await executor.endTask();
      executor.beginTask();
      const current = run("press b");
      await tick();
      expect(stale()).toBe(false);
      expect(preempt(leases).ok).toBe(false);
      acknowledge();
      await current;
      await executor.endTask();
      expect(preempt(leases).ok).toBe(true);
    } finally {
      executor.dispose();
      leases.dispose();
    }
  });

  it("transfers outstanding reservations on dispose and scopes recovery to one generation", async () => {
    const leases = new DesktopActuatorLeaseManager();
    async function abandon() {
      const { executor, run } = setup(leases);
      const input = run("press a");
      await tick();
      executor.onDisconnected();
      executor.dispose();
      await input;
      expect(preempt(leases).ok).toBe(false);
      expect(leases.hasOrphanedInput).toBe(true);
    }
    try {
      await abandon();
      const stale = leases.createOrphanedInputRecoveryConfirm()!;
      expect(leases.createOrphanedInputRecoveryConfirm()!()).toBe(true);
      await abandon();
      expect(stale()).toBe(false);
      expect(preempt(leases).ok).toBe(false);
      const recover = leases.createOrphanedInputRecoveryConfirm()!;
      expect(recover()).toBe(true);
      expect(recover()).toBe(false);
      expect(leases.hasOrphanedInput).toBe(false);
      expect(preempt(leases).ok).toBe(true);
    } finally {
      leases.dispose();
    }
  });

  it("requires fresh global idle proof in a replacement host", async () => {
    const leases = new DesktopActuatorLeaseManager();
    const { executor, run, acknowledge } = setup(leases);
    const down = run("key_down shift");
    await tick();
    acknowledge();
    await down;
    executor.dispose();
    const pair = createInMemoryCompanionTransportPair();
    const host = new LiveSkydiveHost({
      actuatorLeaseManager: leases,
      dbPath: ":memory:",
      transport: pair.hostTransport,
      enableLocalScreenCaptureFallback: false,
      enableHostDirectOpen: false,
      voiceIntent: false,
    });
    try {
      expect(preempt(leases).ok).toBe(false);
      await host.start();
      const peer = pair.createCompanionClient();
      const cancels: string[] = [];
      peer.on("message", (msg: HostToCompanionMessage) => {
        if (
          msg.type === "turn.cancel" &&
          msg.data.verify_neutral &&
          msg.data.cancel_id
        )
          cancels.push(msg.data.cancel_id);
      });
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
          "turn_cancel_ack",
        ],
      });
      await tick();
      expect(cancels).toHaveLength(1);
      peer.sendEnvelope("turn.cancelled", { cancel_id: cancels[0]!, ok: true });
      await tick();
      expect(host.executionBlockedReason).toBe("input_cleanup_unverified");
      expect(preempt(leases).ok).toBe(false);
      host.stopSession();
      await tick();
      expect(cancels).toHaveLength(2);
      peer.sendEnvelope("turn.cancelled", {
        cancel_id: cancels[0]!,
        ok: true,
        neutral: true,
      });
      await tick();
      expect(preempt(leases).ok).toBe(false);
      peer.sendEnvelope("turn.cancelled", {
        cancel_id: cancels[1]!,
        ok: true,
        neutral: true,
      });
      await tick();
      expect(host.executionBlockedReason).toBeUndefined();
      expect(preempt(leases).ok).toBe(true);
    } finally {
      await host.stop();
      leases.dispose();
    }
  });
});
