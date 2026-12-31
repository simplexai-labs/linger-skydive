import { mkdtempSync, rmSync } from "node:fs";
import net from "node:net";
import os from "node:os";
import path from "node:path";
import * as jpegCodec from "./jpeg-codec.js";
import { describe, expect, it } from "vitest";
import { startHostIpcServer } from "../host-bridge/host-ipc.js";
import {
  SettledMotionTracker,
  selectSettledMotionKeyframes,
  type CapturedFrame,
} from "../perception/temporal-frame-pipeline.js";
import {
  BINARY_KIND_JPEG,
  BINARY_KIND_ROI_JPEG,
  type ComputerCommandsData,
  type HostToCompanionMessage,
} from "../protocol/types.js";
import { createInMemoryCompanionTransportPair } from "../transport/companion-transport.js";
import { cropJpegRegion } from "./frames.js";
import { LiveHistory, parseRecallDirective } from "./history.js";
import { LiveSkydiveHost } from "./host.js";
import {
  parseRoiZoomDirective,
  sanitizeSlowPlanForFastGear,
} from "./slow-gear.js";

function createTestJpeg(width: number, height: number, seed = 42): Uint8Array {
  const rgba = new Uint8Array(width * height * 4);
  for (let i = 0; i < width * height; i += 1) {
    rgba[i * 4] = (i + seed) & 0xff;
    rgba[i * 4 + 1] = ((i >> 3) + seed * 3) & 0xff;
    rgba[i * 4 + 2] = ((i >> 6) + seed * 7) & 0xff;
    rgba[i * 4 + 3] = 255;
  }
  const encoded = jpegCodec.encode({ width, height, data: rgba }, 75);
  return new Uint8Array(
    encoded.data.buffer,
    encoded.data.byteOffset,
    encoded.data.byteLength,
  );
}

describe("Track 7: 4K roi_zoom, SettledMotionTracker, and <10ms encrypted LiveHistory recall (WHI-1903)", () => {
  it("parses roi_zoom directives, strips unexecuted roi_zoom from Fast plans, and executes 2-stage companion BINARY_KIND_ROI_JPEG inspection without clobbering full-screen frame_seq", async () => {
    expect(parseRoiZoomDirective("roi_zoom 400 200 120 80")).toEqual({
      raw: "roi_zoom 400 200 120 80",
      x: 400,
      y: 200,
      width: 120,
      height: 80,
    });
    expect(parseRoiZoomDirective("roi_zoom (420, 310) 150 90")).toEqual({
      raw: "roi_zoom (420, 310) 150 90",
      x: 420,
      y: 310,
      width: 150,
      height: 90,
    });
    expect(parseRoiZoomDirective("roi_zoom 0.40 0.20 0.10 0.15")).toEqual({
      raw: "roi_zoom 0.40 0.20 0.10 0.15",
      x: 400,
      y: 200,
      width: 100,
      height: 150,
    });
    expect(
      sanitizeSlowPlanForFastGear("roi_zoom 400 200 120 80"),
    ).not.toContain("roi_zoom");

    // Direct 1:1 cropJpegRegion check on a 400x300 JPEG
    const fullJpeg = createTestJpeg(400, 300, 19);
    const cropped = cropJpegRegion(fullJpeg, [500, 500, 250, 250], "norm1000");
    expect(cropped).toBeDefined();
    expect(cropped?.width).toBe(100);
    expect(cropped?.height).toBe(75);

    await checkRoiClick(0);
  });

  it("checks an older screen after ROI inspection without replacing the native click reference", async () => {
    await checkRoiClick(180);
  });

  async function checkRoiClick(slowDelayMs: number) {
    // Model elapsed time explicitly. Wall-clock load must not decide whether
    // the screen is old enough to require a preflight before the click.
    let now = Date.now();
    const pair = createInMemoryCompanionTransportPair({
      endpoint: "in-memory://track7-roi-zoom",
    });
    let fastCalls = 0;
    let slowCalls = 0;
    let sawRoiImageInSlow = false;

    const host = new LiveSkydiveHost({
      transport: pair.hostTransport,
      nowMs: () => now,
      storagePath: ":memory:",
      settings: { mode: "drive", coordinateSpace: "norm1000" },
      params: { postActionSettleMs: 0, postActionFreshTimeoutMs: 25 },
      liveModel: {
        async *streamFast() {
          fastCalls += 1;
          if (fastCalls === 1) {
            yield 'escalate "tiny 4K toolbar icon needs zoom"\n';
          } else {
            yield 'click (450, 250) left\ndone "clicked tiny icon"\n';
          }
        },
        async completeSlow(messages) {
          slowCalls += 1;
          if (slowCalls === 1) {
            return {
              content: JSON.stringify({
                goal_met: false,
                keep_running: true,
                next_plan: "roi_zoom 400 200 100 100",
                user_reply: "",
              }),
              elapsedMs: 2,
            };
          }
          if (slowCalls === 2) {
            now += slowDelayMs;
            const lastUser = [...messages]
              .reverse()
              .find((m) => m.role === "user");
            const contentStr = JSON.stringify(lastUser?.content ?? "");
            sawRoiImageInSlow =
              contentStr.includes("source=companion_inspect") &&
              contentStr.includes("data:image/jpeg;base64,");
            return {
              content: JSON.stringify({
                goal_met: false,
                keep_running: true,
                next_plan: "Click the zoomed icon at (450, 250)",
                user_reply: "",
              }),
              elapsedMs: 2,
            };
          }
          return {
            content: JSON.stringify({
              goal_met: true,
              keep_running: false,
              next_plan: "",
              user_reply: "",
            }),
            elapsedMs: 2,
          };
        },
        async prefill() {},
        async detectMaxModelLen() {
          return 131_072;
        },
      },
    });
    await host.start();

    const companion = pair.createCompanionClient();
    const inspectRequests: Array<Record<string, unknown>> = [];
    const dispatchedCommands: ComputerCommandsData[] = [];
    const roiJpeg = createTestJpeg(384, 216, 77);
    const screenJpeg = createTestJpeg(320, 180, 11);
    let nextSeq = 1;

    const pushScreenFrame = (requestId?: string): number => {
      const seq = nextSeq++;
      companion.sendEnvelope("media.frame.meta", {
        seq,
        request_id: requestId,
        frame_gen: 1,
        display_id: 1,
        width: 1920,
        height: 1080,
        scale: 2,
        active_display_rect: [0, 0, 1920, 1080],
        displays: [
          {
            display_id: 1,
            rect: [0, 0, 1920, 1080],
            scale: 2,
            is_active: true,
          },
        ],
        frontmost_bundle_id: "com.apple.Finder",
        frontmost_app: "Finder",
        capture_pid: 888,
        cursor: { x: 100, y: 100 },
        capture_monotonic_ms: seq * 100,
      });
      companion.sendBinary(BINARY_KIND_JPEG, now, seq, screenJpeg);
      return seq;
    };

    let preflightSeq: number | undefined;
    let plannedSeq: number | undefined;
    companion.on("message", (msg: HostToCompanionMessage) => {
      if (
        msg.type === "computer.label.updated" &&
        msg.data.state === "thinking"
      )
        plannedSeq = msg.data.frame_seq;
      if (msg.type === "computer.inspect.request") {
        inspectRequests.push(msg.data as unknown as Record<string, unknown>);
        if (msg.data.tier === "standard") {
          queueMicrotask(() => {
            preflightSeq = pushScreenFrame(msg.data.request_id);
          });
          return;
        }
        const roiSeq = nextSeq++;
        queueMicrotask(() => {
          companion.sendEnvelope("media.frame.meta", {
            seq: roiSeq,
            frame_gen: 1,
            display_id: 1,
            width: 384,
            height: 216,
            scale: 2,
            active_display_rect: [0, 0, 1920, 1080],
            displays: [
              {
                display_id: 1,
                rect: [0, 0, 1920, 1080],
                scale: 2,
                is_active: true,
              },
            ],
            frontmost_bundle_id: "com.apple.Finder",
            frontmost_app: "Finder",
            capture_pid: 888,
            cursor: { x: 100, y: 100 },
            capture_monotonic_ms: roiSeq * 100,
            tile_budget_tier: "inspect",
            roi_rect: msg.data.rect,
            request_id: msg.data.request_id,
          });
          companion.sendBinary(BINARY_KIND_ROI_JPEG, now, roiSeq, roiJpeg);
        });
      } else if (msg.type === "computer.commands") {
        dispatchedCommands.push(msg.data);
        queueMicrotask(() => {
          companion.sendEnvelope("computer.command.results", {
            cmd_id: msg.data.cmd_id,
            ok: true,
            status: "succeeded",
            code: "ok",
            lease_epoch: msg.data.lease_epoch,
          });
          pushScreenFrame();
        });
      }
    });

    companion.connect();
    companion.sendEnvelope("auth", {
      token: host.authToken,
      protocol_version: 1,
      protocol_minor: 1,
      app_version: "1.0.0-test",
      pid: 888,
      capabilities: ["protocol.v1.1", "lease.actuator_epoch"],
    });
    companion.sendEnvelope("permissions.status", {
      screen_recording: "granted",
      accessibility: "granted",
      microphone: "granted",
      relaunch_required: false,
    });
    const fullScreenSeq = pushScreenFrame();

    try {
      const turnRes = await host.runTurn("点击 4K 工具栏里的小图标");
      expect(turnRes.ok).toBe(true);
      expect(inspectRequests).toHaveLength(slowDelayMs === 0 ? 1 : 2);
      expect(inspectRequests[0]?.tier).toBe("inspect");
      expect(inspectRequests[0]?.rect).toEqual([768, 216, 192, 108]);
      expect(sawRoiImageInSlow).toBe(true);
      if (slowDelayMs > 0) {
        expect(inspectRequests[1]?.tier).toBe("standard");
        expect(inspectRequests[1]?.request_id).toMatch(/^preflight-/);
        expect(preflightSeq).toBe(3);
      }
      // Swift compares live pixels with the frame retained by the thinking
      // label. Neither a crop nor a preflight snapshot updates that label.
      expect(dispatchedCommands).toHaveLength(1);
      expect(plannedSeq).toBe(fullScreenSeq);
      expect(dispatchedCommands[0]?.frame_seq).toBe(plannedSeq);
    } finally {
      await host.stop();
    }
  }

  it("segments burst-and-settle keyframes cleanly via SettledMotionTracker (<= 8 frames)", () => {
    let currentLuma = new Uint8Array(64 * 36).fill(20);
    const makeMotionFrame = (
      seq: number,
      changedFraction: number,
      nextValue: number,
    ): CapturedFrame => {
      const next = new Uint8Array(currentLuma);
      const count = Math.round(next.length * changedFraction);
      for (let i = 0; i < count; i += 1) {
        next[i] = nextValue;
      }
      currentLuma = next;
      return {
        seq,
        bytes: new Uint8Array([seq]),
        width: 1280,
        height: 800,
        timestampMs: seq * 50,
        mimeType: "image/jpeg",
        lumaGrid: next,
      };
    };

    const tracker = new SettledMotionTracker({ maxFrames: 5 });
    const stream: CapturedFrame[] = [
      makeMotionFrame(1, 0, 20), // idle
      makeMotionFrame(2, 0, 20), // pre-burst onset anchor!
      makeMotionFrame(3, 0.25, 70), // burst starts (25% changed)
      makeMotionFrame(4, 0.85, 150), // peak motion delta (85% changed)
      makeMotionFrame(5, 0.15, 180), // decelerating (15% changed)
      makeMotionFrame(6, 0, 180), // post-burst settled anchor (0% changed)!
      makeMotionFrame(7, 0, 180),
      makeMotionFrame(8, 0, 180),
      makeMotionFrame(9, 0, 180),
      makeMotionFrame(10, 0, 180), // final frame
    ];
    for (const f of stream) {
      tracker.pushFrame(f);
    }
    const keyframes = tracker.flushKeyframes(5);
    expect(keyframes.length).toBeLessThanOrEqual(5);
    const seqs = keyframes.map((f) => f.seq);
    expect(seqs).toContain(2); // onset anchor
    expect(seqs).toContain(4); // peak burst transition
    expect(seqs).toContain(6); // settled anchor
    expect(seqs[seqs.length - 1]).toBe(10); // final frame always retained

    // Hard cap <= 8 even if caller requests 20
    const capped = selectSettledMotionKeyframes(
      Array.from({ length: 24 }, (_, i) =>
        makeMotionFrame(i + 1, 0.5, ((i + 1) * 40) & 0xff),
      ),
      () => 0.25,
      { maxFrames: 20 },
    );
    expect(capped.length).toBeLessThanOrEqual(8);
  });

  it("recalls encrypted keywords across 500 1280p SQLite WAL records in < 10ms, hydrates on restart, and serves timeline.recall over host-ipc", async () => {
    // Extended directive syntax checks
    expect(parseRecallDirective('recall_history "invoice-9942"')).toEqual({
      mode: "keyword",
      raw: 'recall_history "invoice-9942"',
      keyword: "invoice-9942",
    });
    expect(parseRecallDirective('search_history "invoice-9942"')).toEqual({
      mode: "keyword",
      raw: 'search_history "invoice-9942"',
      keyword: "invoice-9942",
    });
    expect(parseRecallDirective("recall_history 09:00-17:30 invoice")).toEqual({
      mode: "time_range",
      raw: "recall_history 09:00-17:30 invoice",
      startClock: "09:00",
      endClock: "17:30",
      keyword: "invoice",
    });
    expect(parseRecallDirective("recall_history 今天 报销单")).toEqual({
      mode: "time_range",
      raw: "recall_history 今天 报销单",
      startClock: "今天",
      endClock: "今天",
      keyword: "报销单",
    });

    const tmpDir = mkdtempSync(path.join(os.tmpdir(), "skydive-track7-vault-"));
    const dbPath = path.join(tmpDir, "episodic-timeline.sqlite");
    const sample1280pJpeg = createTestJpeg(1280, 800, 33);
    const baseTs = Date.now() - 600_000;

    try {
      const writer = new LiveHistory({ dbPath });
      // Write 500 AES-256-GCM encrypted records (250 user/action entries + 250 1280x800 frame blobs)
      for (let i = 0; i < 250; i += 1) {
        const ts = baseTs + i * 1_000;
        const marker =
          i === 180
            ? "审批单号 INVOICE-9942 已提交"
            : `routine step ${String(i)}`;
        writer.recordUserInput(marker, "text", ts);
        writer.recordFrame(
          {
            seq: i + 1,
            companionSeq: i + 1,
            frameGen: 1,
            ts: ts + 200,
            width: 1280,
            height: 800,
            jpeg: sample1280pJpeg,
            secureInput: i === 181, // Ensure secureInput frame is redacted and never decrypted as image!
          },
          i === 180 ? "erp_invoice_window" : "desktop_screen",
        );
      }
      expect(writer.stats().entryCount).toBe(500);

      // Measure live-session `< 10ms` keyword recall across all 500 encrypted records (decrypting <= 6 JPEG blobs):
      const liveT0 = performance.now();
      const liveRecalled = writer.recall('recall_history "INVOICE-9942"', {
        maxFrames: 6,
      });
      const liveElapsedMs = performance.now() - liveT0;
      expect(liveElapsedMs).toBeLessThan(10);
      expect(liveRecalled.totalMatchedEntries).toBeGreaterThanOrEqual(2);
      expect(liveRecalled.frames.length).toBeGreaterThanOrEqual(1);
      expect(liveRecalled.frames.length).toBeLessThanOrEqual(6);
      writer.close();

      // Re-open on disk -> verify startup hydration of timeBounds, turnCount, and sessionSummary
      const reopened = new LiveHistory({ dbPath });
      expect(reopened.hasUserRequests).toBe(true);
      expect(reopened.turnCount).toBe(250);
      expect(reopened.timeBounds()).toEqual({
        from: baseTs,
        to: baseTs + 249 * 1_000 + 200,
      });
      expect(reopened.sessionSummary({ maxTurns: 6 })).toContain(
        "routine step 249",
      );

      // Warm SQLite page/statement cache once, then assert `< 10ms` keyword recall on reopened Vault:
      reopened.recall('recall_history "warmup-nonexistent"', { maxFrames: 0 });
      const t0 = performance.now();
      const recalled = reopened.recall('recall_history "INVOICE-9942"', {
        maxFrames: 6,
      });
      const elapsedMs = performance.now() - t0;

      expect(elapsedMs).toBeLessThan(10);
      expect(recalled.totalMatchedEntries).toBeGreaterThanOrEqual(2);
      expect(recalled.text).toContain("INVOICE-9942");
      expect(recalled.frames.length).toBeGreaterThanOrEqual(1);
      expect(recalled.frames.length).toBeLessThanOrEqual(6);
      reopened.close();

      // Verify host-ipc `timeline.recall` RPC end-to-end against the same encrypted Vault
      const host = new LiveSkydiveHost({
        storagePath: tmpDir,
        episodicVaultPath: dbPath,
        settings: { mode: "drive" },
      });
      await host.start();
      const ipc = await startHostIpcServer(host, {
        initialProvision: {
          schemaVersion: 1,
          storageDir: tmpDir,
          speech: { enabled: false },
          preferences: { mode: "drive", launcherShortcut: "Option+S" },
        },
      });

      const rpcReply = await new Promise<Record<string, unknown>>(
        (resolve, reject) => {
          const client = net.createConnection(ipc.socketPath);
          let buf = "";
          client.setEncoding("utf8");
          client.once("connect", () => {
            client.write(`${ipc.authToken}\n`);
            client.write(
              `${JSON.stringify({
                id: "rpc-recall-1",
                method: "timeline.recall",
                params: {
                  query: 'recall_history "INVOICE-9942"',
                  maxFrames: 4,
                },
              })}\n`,
            );
          });
          client.on("data", (chunk: string) => {
            buf += chunk;
            let nl = buf.indexOf("\n");
            while (nl !== -1) {
              const line = buf.slice(0, nl).trim();
              buf = buf.slice(nl + 1);
              if (line) {
                const parsed = JSON.parse(line) as Record<string, unknown>;
                if (parsed.id === "rpc-recall-1") {
                  client.destroy();
                  resolve(parsed);
                  return;
                }
              }
              nl = buf.indexOf("\n");
            }
          });
          client.once("error", reject);
        },
      );

      expect(rpcReply.ok).toBe(true);
      const rpcResult = rpcReply.result as {
        readonly text: string;
        readonly totalMatchedEntries: number;
      };
      expect(rpcResult.totalMatchedEntries).toBeGreaterThanOrEqual(2);
      expect(rpcResult.text).toContain("INVOICE-9942");

      await ipc.close();
      await host.stop();
    } finally {
      rmSync(tmpDir, { recursive: true, force: true });
    }
  });
});
