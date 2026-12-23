import { setTimeout as delay } from "node:timers/promises";

import { describe, expect, it } from "vitest";

import {
  DEFAULT_COMPANION_CAPABILITIES,
  DEFAULT_HOST_CAPABILITIES,
  SkydiveControlClient,
  SkydiveEngine,
  negotiateSkydiveCapabilities,
  validateCompanionMessage,
} from "../index.js";

describe("C2B audio.playback_gen capability & monotonic playbackGeneration wire guard", () => {
  it("promotes audio.playback_gen, enforces safe-integer playback_gen & negotiated version guard, gates aec_full_duplex fail-closed by default, and resets on reconnect [D2-03, D2-04]", async () => {
    expect(DEFAULT_HOST_CAPABILITIES).toContain("audio.playback_gen");
    expect(DEFAULT_COMPANION_CAPABILITIES).toContain("audio.playback_gen");
    const negotiated = negotiateSkydiveCapabilities(
      DEFAULT_HOST_CAPABILITIES,
      DEFAULT_COMPANION_CAPABILITIES,
    );
    expect(negotiated.supportsPlaybackGeneration).toBe(true);

    // Reject unsafe non-integer / overflow playback_gen values (`1e308`, `1.5`)
    expect(() =>
      validateCompanionMessage({
        v: "1.1",
        seq: 1,
        type: "audio.playback.state",
        id: "bad-gen-1",
        ts: 1,
        data: { speaking: true, played_ms: 0, playback_gen: 1e308 },
      }),
    ).toThrow(/safe integer playback_gen/);

    // 1. Default engine (`allowHardwareVerifiedSpeakerFullDuplex` omitted -> false) NEVER allows wire `aec_full_duplex: true` to bypass speaker echo gate!
    const defaultEngine = new SkydiveEngine({
      settings: { mode: "dry-run", voiceMode: "off" },
    });
    const defaultSock = await defaultEngine.start();
    const defaultClient = new SkydiveControlClient({
      socketPath: defaultSock,
      authToken: defaultEngine.authToken,
      capabilities: [...DEFAULT_COMPANION_CAPABILITIES],
    });
    try {
      await defaultClient.connect();
      await delay(20);
      defaultClient.sendJson("audio.playback_state", {
        playing: true,
        route: "speaker",
        tail_ms: 0,
        playback_gen: 1,
        aec_full_duplex: true,
      });
      await delay(25);
      expect(defaultEngine.getCompanionPlaybackGeneration()).toBe(1);
      expect(defaultEngine.isCompanionAecFullDuplexActive()).toBe(false);
    } finally {
      await defaultClient.close().catch(() => {});
      await defaultEngine.stop();
    }

    // 2. Host-authorized engine enforces monotonic playback_gen, drops unversioned playback_state when negotiated, and clears aec_full_duplex when omitted!
    const engine = new SkydiveEngine({
      settings: { mode: "dry-run", voiceMode: "off" },
      allowHardwareVerifiedSpeakerFullDuplex: true,
    });
    const socketPath = await engine.start();
    const client = new SkydiveControlClient({
      socketPath,
      authToken: engine.authToken,
      capabilities: [...DEFAULT_COMPANION_CAPABILITIES],
    });
    const observedPlaybackEvents: Array<Record<string, unknown>> = [];
    engine.on("playbackState", (ev: Record<string, unknown>) => {
      observedPlaybackEvents.push(ev);
    });

    try {
      await client.connect();
      await delay(25);
      expect(engine.getCompanionPlaybackGeneration()).toBe(0);
      expect(engine.isCompanionAecFullDuplexActive()).toBe(false);

      // Advance to playback_gen=3 (speaking=false after clear)
      client.sendJson("audio.playback.state", {
        speaking: true,
        played_ms: 160,
        playback_gen: 2,
        route: "speaker",
      });
      client.sendJson("audio.playback.state", {
        speaking: false,
        played_ms: 160,
        playback_gen: 3,
        route: "speaker",
        tail_ms: 0,
      });
      // Late out-of-order envelope from playback_gen=1 AND unversioned audio.playback_state MUST be dropped!
      client.sendJson("audio.playback.state", {
        speaking: true,
        played_ms: 80,
        playback_gen: 1,
        route: "speaker",
      });
      client.sendJson("audio.playback_state", {
        playing: true,
        route: "speaker",
        tail_ms: 450,
      });
      await delay(40);

      expect(engine.getCompanionPlaybackGeneration()).toBe(3);
      expect(observedPlaybackEvents).toHaveLength(2);
      expect(observedPlaybackEvents[1]?.speaking).toBe(false);

      // Hardware-verified AEC3 full-duplex toggle propagates when host-authorized, and clears immediately when omitted!
      client.sendJson("audio.playback_state", {
        playing: true,
        route: "speaker",
        tail_ms: 0,
        playback_gen: 4,
        aec_full_duplex: true,
      });
      await delay(25);
      expect(engine.getCompanionPlaybackGeneration()).toBe(4);
      expect(engine.isCompanionAecFullDuplexActive()).toBe(true);

      client.sendJson("audio.playback.state", {
        speaking: true,
        played_ms: 40,
        playback_gen: 4,
        aec_full_duplex: true,
      });
      await delay(25);
      expect(engine.isCompanionAecFullDuplexActive()).toBe(false);

      client.sendJson("audio.playback.state", {
        speaking: true,
        played_ms: 40,
        playback_gen: 5,
        route: "speaker",
      });
      await delay(25);
      expect(engine.getCompanionPlaybackGeneration()).toBe(5);
      expect(engine.isCompanionAecFullDuplexActive()).toBe(false);

      await client.close();
      await delay(30);
      expect(engine.getCompanionPlaybackGeneration()).toBe(0);
      expect(engine.isCompanionAecFullDuplexActive()).toBe(false);

      // Reconnecting companion starting fresh at playback_gen=1 is accepted cleanly!
      const client2 = new SkydiveControlClient({
        socketPath,
        authToken: engine.authToken,
        capabilities: DEFAULT_COMPANION_CAPABILITIES.filter(
          (cap) => cap !== "audio.aec3_verified_v1",
        ),
      });
      await client2.connect();
      client2.sendJson("audio.playback.state", {
        speaking: true,
        played_ms: 40,
        playback_gen: 1,
        route: "speaker",
        aec_full_duplex: true,
      });
      await delay(30);
      expect(engine.isCompanionAecFullDuplexActive()).toBe(false);
      expect(engine.getCompanionPlaybackGeneration()).toBe(1);
      await client2.close();
    } finally {
      await client.close().catch(() => {});
      await engine.stop();
    }
  });
});
