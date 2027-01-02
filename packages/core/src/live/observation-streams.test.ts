import {
  DEFAULT_HOST_CAPABILITIES,
  DEFAULT_COMPANION_CAPABILITIES,
} from "../protocol/contracts.js";
import { resolveLiveParams } from "./params.js";
import { DemandAxCoordinator } from "./demand-ax.js";
import { afterEach, describe, expect, it, vi } from "vitest";
import { computeFrameBlobKey } from "../models/frame-dedup.js";
import { validateCompanionMessage } from "../protocol/codec.js";
import type { AxElementsData, MediaFrameMetaData } from "../protocol/types.js";
import { LiveFrameStore } from "./frames.js";
import { LiveLoop } from "./loop.js";
import { ObservationStore } from "./observation-store.js";
import { LiveModelClient, type PreencodeFrameResult } from "./model-client.js";
import type { LiveFrame, LiveModel } from "./types.js";
import {
  captureVisionReason,
  DEFAULT_VISION_JOIN_TIMEOUT_MS,
  VisionQueue,
  type VisionCandidate,
} from "./vision-queue.js";

function frame(id: number, seq = id): LiveFrame {
  return {
    seq,
    companionSeq: id,
    frameGen: 1,
    jpeg: Uint8Array.of(seq),
    width: 100,
    height: 60,
    ts: 1000 + id,
    captureMonotonicMs: 100 + id,
  };
}
function meta(seq: number): MediaFrameMetaData {
  return {
    seq,
    frame_gen: 1,
    display_id: 1,
    width: 100,
    height: 60,
    scale: 1,
    active_display_rect: [0, 0, 100, 60],
    displays: [],
    cursor: { x: 0, y: 0 },
    capture_pid: 21,
    capture_bundle_id: "app",
  };
}
function table(id: number, generation = 1): AxElementsData {
  return {
    table_id: String(id),
    frame_seq: 1,
    target_bundle_id: "app",
    target_pid: 21,
    truncated: false,
    scan: { id, revision: id, generation, started_ms: 110, finished_ms: 120 },
    selected_text: "hidden",
    elements: [
      {
        n: 1,
        role: "AXTextField",
        name: "hidden",
        value: "hidden",
        bounds: [0, 0, 10, 10],
        actions: [],
        is_focused_editable: true,
      },
    ],
  };
}
function candidate(
  id: number,
  reason: VisionCandidate["reason"] = "active",
): VisionCandidate {
  return { jpeg: Uint8Array.of(id), sessionId: "s", reason };
}
const ready: PreencodeFrameResult = { ok: true, status: "ready" };
afterEach(() => vi.useRealTimers());

describe("admitted observations", () => {
  it("distinguishes freshly observed identical bytes from changed pixels and supports cancellation", async () => {
    const store = new LiveFrameStore({ clock: () => 1000 });
    const ingest = (seq: number, content: number) =>
      store.ingestCompanionFrame(
        {
          ...meta(seq),
          capture_monotonic_ms: seq,
          luma_grid_64x36_b64: Buffer.alloc(2304, content).toString("base64"),
        },
        Uint8Array.of(255, 216, content, 255, 217),
      ).frame;
    const first = ingest(1, 1);
    const observed = store.waitFresh(1, 100);
    const changed = store.waitChangedAfter(first, 1, 100);
    const same = ingest(2, 1);
    expect(same.seq).toBe(first.seq);
    expect(await observed).toEqual({ frame: same, fresh: true });
    const next = ingest(3, 2);
    expect(await changed).toEqual({ frame: next, fresh: true });
    const ac = new AbortController();
    const cancelled = store.waitFresh(3, 30000, ac.signal);
    ac.abort();
    expect(await cancelled).toEqual({ fresh: false });
  });
  it("refreshes a paused stream after a missed preflight and skips older arrivals", async () => {
    let requests = 0;
    const store: LiveFrameStore = new LiveFrameStore({
      clock: () => 1000,
      requestPreflightCapture: () => {
        if (++requests !== 2) return;
        for (const seq of [2, 3]) {
          store.ingestCompanionFrame(
            { ...meta(seq), capture_monotonic_ms: seq },
            Uint8Array.of(255, 216, 1, 255, 217),
          );
        }
      },
    });
    const signal = new AbortController().signal;
    await store.captureForPreflight({ signal, timeoutMs: 5 });
    const fresh = await store.captureAfterAction({
      signal,
      timeoutMs: 100,
      accept: (f) => f.captureMonotonicMs === 3,
    });
    expect(fresh?.companionSeq).toBe(3);
    await store.captureForPreflight({ signal, timeoutMs: 5 });
    expect(requests).toBe(2);
  });

  it.each([
    ["fresh", "Dodge obstacles", "hold_key d 500", 1, "completed"],
    ["evict on probe", "Dodge obstacles", "hold_key d 500", 1, "completed"],
    ["evict before probe", "Dodge obstacles", "hold_key d 500", 1, "completed"],
    ["scope reset", "Dodge obstacles", "hold_key d 500", 0, "paused"],
    ["old", "Dodge obstacles", "hold_key d 500", 1, "paused"],
    ["app changed", "Dodge obstacles", "hold_key d 500", 1, "paused"],
    ["secure", "Dodge obstacles", "hold_key d 500", 1, "paused"],
    ["reward click", "Dodge obstacles", "click 500 468", 1, "completed"],
    ["reward key", "Dodge obstacles", "press 1", 1, "completed"],
    ["board tap", "用方向键玩合并游戏", "press left", 1, "completed"],
    ["sliding tiles", "Play a puzzle", "press ArrowDown", 0, "completed"],
    ["board click", "Play a board game", "click 500 468", 1, "completed"],
    ["address bar", "搜索今天的新闻", "hotkey cmd+l", 1, "completed"],
    ["search text", "搜索今天的新闻", 'type "NBA 新闻"', 1, "completed"],
    ["submit", "搜索今天的新闻", "press Enter", 1, "completed"],
    ["app changed", "搜索今天的新闻", "hotkey cmd+l", 1, "paused"],
    ["secure", "搜索今天的新闻", 'type "NBA 新闻"', 1, "paused"],
    ["old", "搜索今天的新闻", "press Enter", 1, "paused"],
    ["ordinary click", "Select the item", "click 500 468", 0, "paused"],
    ["ordinary tap", "Move the cursor", "press left", 0, "paused"],
  ] as const)(
    "limits the post-action probe to gameplay and keyboard edits without replaying input (%s, %s)",
    async (scenario, goal, action, expectedProbes, status) => {
      const clock = () => 1100;
      const observations = new ObservationStore(clock);
      let current = frame(1);
      observations.record(current, meta(1));
      const sent: string[] = [];
      let probes = 0;
      let settled = false;
      const loop = new LiveLoop({
        clock,
        observations,
        sleep: async () => {
          if (scenario !== "sliding tiles" || sent.length !== 1) return;
          settled = true;
          current = frame(13);
          observations.record(current, meta(13));
        },
        frames: {
          latest: () => current,
          capture: async () => current,
          waitFresh: async () =>
            settled ? { frame: current, fresh: true } : { fresh: false },
          captureAfterAction: async (opts) => {
            expect(opts.timeoutMs).toBeGreaterThanOrEqual(500);
            probes++;
            current = {
              ...frame(current.companionSeq + 1),
              secureInput: scenario === "secure",
              captureMonotonicMs: scenario === "old" ? 105 : 120,
            };
            observations.record(current, {
              ...meta(current.companionSeq),
              capture_pid: scenario === "app changed" ? 22 : 21,
            });
            return current;
          },
        },
        executor: {
          beginTask() {},
          async endTask() {},
          async releaseAll() {},
          async execute(command) {
            sent.push(command.verb);
            const last =
              scenario === "evict on probe"
                ? 16
                : scenario === "evict before probe" ||
                    scenario === "scope reset"
                  ? 24
                  : 2;
            for (let i = 2; i <= last; i++) {
              current =
                scenario === "sliding tiles"
                  ? frame(12)
                  : { ...frame(i), captureMonotonicMs: 102 };
              observations.record(current, {
                ...meta(current.companionSeq),
                display_id: scenario === "scope reset" && i === 3 ? 2 : 1,
              });
            }
            return {
              command,
              ok: true,
              startedAt: 1100,
              finishedAt: 1100,
              completedMonotonicMs: 110,
            };
          },
        },
        model: {
          async *streamFast() {
            yield sent.length ? 'done "arrived"\n' : action + "\n";
          },
          completeSlow: async () => ({
            content: '{"goal_met":true,"keep_running":false}',
            elapsedMs: 0,
          }),
          prefill: async () => {},
          detectMaxModelLen: async () => undefined,
        },
      });
      try {
        const result = await loop.submitTask(goal);
        expect(sent).toEqual([action.split(" ")[0]]);
        expect(probes).toBe(expectedProbes);
        expect(result.status).toBe(status);
        if (scenario === "sliding tiles") expect(settled).toBe(true);
        if (status === "paused") expect(result.reason).toBe("stale_context");
      } finally {
        await loop.close();
      }
    },
  );
  it("probes once and continues when a succeeded pointer click activates another app on the same display", async () => {
    const clock = () => 1100;
    const observations = new ObservationStore(clock);
    let current = frame(1);
    observations.record(current, { ...meta(1), capture_pid: 21 });
    const sent: string[] = [];
    let probes = 0;
    const loop = new LiveLoop({
      clock,
      observations,
      sleep: async () => {},
      frames: {
        latest: () => current,
        capture: async () => current,
        waitFresh: async () => ({ fresh: false }),
        captureAfterAction: async () => {
          probes += 1;
          current = { ...frame(current.companionSeq + 1), captureMonotonicMs: 120 };
          observations.record(current, { ...meta(current.companionSeq), capture_pid: 22 });
          return current;
        },
      },
      executor: {
        beginTask() {},
        async endTask() {},
        async releaseAll() {},
        async execute(command) {
          sent.push(command.verb);
          // Simulate macOS activating the clicked window during mouseDown (before completedMonotonicMs=110).
          current = { ...frame(2), captureMonotonicMs: 102 };
          observations.record(current, { ...meta(2), capture_pid: 22 });
          return {
            command,
            ok: true,
            startedAt: 1100,
            finishedAt: 1100,
            completedMonotonicMs: 110,
          };
        },
      },
      model: {
        async *streamFast() {
          yield sent.length ? 'done "focused"\n' : "click 300 400\n";
        },
        completeSlow: async () => ({
          content: '{"goal_met":true,"keep_running":false}',
          elapsedMs: 0,
        }),
        prefill: async () => {},
        detectMaxModelLen: async () => undefined,
      },
    });
    try {
      const result = await loop.submitTask("开始玩游戏");
      expect(sent).toEqual(["click"]);
      expect(probes).toBe(1);
      expect(result.status).toBe("completed");
    } finally {
      await loop.close();
    }
  });
  it.each([
    "same target",
    "other app",
    "old sequence",
    "secure input",
    "before settled frame",
  ])(
    "reviews uncertain typing only on a new compatible capture of identical pixels (%s)",
    async (scenario) => {
      const clock = () => 1100;
      const frames = new LiveFrameStore({ clock });
      const observations = new ObservationStore(clock);
      const ingest = (data: MediaFrameMetaData) => {
        const { frame } = frames.ingestCompanionFrame(
          data,
          Uint8Array.of(255, 216, 1, 255, 217),
        );
        observations.record(frame, data);
        return frame;
      };
      const before = ingest({ ...meta(1), capture_monotonic_ms: 100 });
      const sent: string[] = [];
      const reviews: string[] = [];
      const loop = new LiveLoop({
        clock,
        frames,
        observations,
        executor: {
          beginTask: () => {},
          endTask: async () => {},
          releaseAll: async () => {},
          execute: async (command) => {
            sent.push(command.verb);
            ingest({
              ...meta(scenario === "old sequence" ? 1 : 2),
              capture_monotonic_ms: 120,
              capture_pid: scenario === "other app" ? 22 : 21,
              secure_input: scenario === "secure input",
            });
            return {
              command,
              ok: false,
              error: "effect_unknown",
              startedAt: 1100,
              finishedAt: 1100,
              completedMonotonicMs: 110,
              settledFrameSeq:
                scenario === "before settled frame" ? 3 : undefined,
            };
          },
        },
        model: {
          async *streamFast() {
            yield 'type "draft"\npress Enter\n';
          },
          async completeSlow(messages) {
            reviews.push(JSON.stringify(messages));
            return {
              content:
                '{"task_completed":false,"should_continue":true,"next_action_plan":"retry typing"}',
              elapsedMs: 1,
            };
          },
          prefill: async () => {},
          detectMaxModelLen: async () => undefined,
        },
      });
      try {
        const turn = await loop.submitTask("fill and continue");
        expect(frames.latest()?.seq).toBe(before.seq);
        expect(sent).toEqual(["type"]);
        expect(reviews).toHaveLength(scenario === "same target" ? 1 : 0);
        if (scenario === "same target") {
          expect(reviews[0]).toContain("Do not retype");
          expect(reviews[0]).toContain("data:image/jpeg;base64,");
        }
        expect(turn.reason).toBe("type_effect_unknown");
      } finally {
        await loop.close();
      }
    },
  );
  it.each(["probe recovers", "probe missing", "probe other app", "probe secure"])(
    "probes once via captureAfterAction on uncertain typing when waitFresh times out (%s)",
    async (scenario) => {
      const clock = () => 1100;
      const observations = new ObservationStore(clock);
      let current = frame(1);
      observations.record(current, meta(1));
      const sent: string[] = [];
      const reviews: string[] = [];
      let probes = 0;
      const loop = new LiveLoop({
        clock,
        observations,
        params: { postActionFreshTimeoutMs: 5 },
        frames: {
          latest: () => current,
          capture: async () => current,
          waitFresh: async () => ({ fresh: false }),
          captureAfterAction: async (opts) => {
            expect(opts.timeoutMs).toBeGreaterThanOrEqual(500);
            probes++;
            if (scenario === "probe missing") return undefined;
            const next: LiveFrame = {
              ...frame(2),
              captureMonotonicMs: 120,
              secureInput: scenario === "probe secure",
            };
            current = next;
            observations.record(next, {
              ...meta(2),
              capture_pid: scenario === "probe other app" ? 22 : 21,
              secure_input: scenario === "probe secure",
            });
            return opts.accept(next) ? next : undefined;
          },
        },
        executor: {
          beginTask: () => {},
          endTask: async () => {},
          releaseAll: async () => {},
          execute: async (command) => {
            sent.push(command.verb);
            return {
              command,
              ok: false,
              error: "effect_unknown",
              startedAt: 1100,
              finishedAt: 1100,
              completedMonotonicMs: 110,
            };
          },
        },
        model: {
          async *streamFast() {
            yield 'type "draft"\npress Enter\n';
          },
          async completeSlow(messages) {
            reviews.push(JSON.stringify(messages));
            return {
              content:
                '{"task_completed":true,"should_continue":false,"next_action_plan":""}',
              elapsedMs: 1,
            };
          },
          prefill: async () => {},
          detectMaxModelLen: async () => undefined,
        },
      });
      try {
        const turn = await loop.submitTask("fill and continue");
        expect(sent).toEqual(["type"]);
        expect(probes).toBe(1);
        if (scenario === "probe recovers") {
          expect(reviews).toHaveLength(1);
          expect(reviews[0]).toContain("Do not retype");
          expect(turn.status).toBe("completed");
        } else {
          expect(reviews).toHaveLength(0);
          expect(turn.status).toBe("failed");
          expect(turn.reason).toBe("type_effect_unknown");
        }
      } finally {
        await loop.close();
      }
    },
  );
  it.each([
    "waitFresh other app",
    "pre-action legacy timestamp",
    "queued frame during wait",
    "queued frame during probe",
  ])(
    "reviews uncertain typing only on a fresh same-target arrival (%s)",
    async (scenario) => {
      let now = 1100;
      const clock = () => now;
      const duringWait = scenario === "queued frame during wait";
      const duringProbe = scenario === "queued frame during probe";
      let probes = 0;
      const frames = new LiveFrameStore({
        clock,
        requestPreflightCapture: () => {
          probes++;
          if (!duringProbe) return false;
          setImmediate(deliverQueuedFrames);
          return true;
        },
      });
      const observations = new ObservationStore(clock);
      const ingest = (
        data: MediaFrameMetaData,
        byte: number,
        ts = now,
      ) => {
        now = ts;
        const { frame: f } = frames.ingestCompanionFrame(
          data,
          Uint8Array.of(255, 216, byte, 255, 217),
        );
        observations.record(f, data);
        return f;
      };
      ingest({ ...meta(1), capture_monotonic_ms: 100 }, 1, 1100);
      // Match the host: ingest notifies registered waiters before record().
      function deliverQueuedFrames() {
        // The wait path also exercises identical pixels with a new capture.
        ingest({ ...meta(2), capture_monotonic_ms: 105 }, duringWait ? 1 : 2);
        ingest({ ...meta(3), capture_monotonic_ms: 120 }, duringWait ? 1 : 3);
      }
      const sent: string[] = [];
      const reviews: string[] = [];
      const loop = new LiveLoop({
        clock,
        observations,
        params: { postActionFreshTimeoutMs: duringWait ? 400 : 10 },
        frames,
        executor: {
          beginTask: () => {},
          endTask: async () => {},
          releaseAll: async () => {},
          execute: async (command) => {
            sent.push(command.verb);
            if (scenario !== "pre-action legacy timestamp") {
              if (duringWait) setImmediate(deliverQueuedFrames);
              if (scenario === "waitFresh other app") {
                ingest(
                  { ...meta(2), capture_monotonic_ms: 120, capture_pid: 22 },
                  2,
                );
              }
              return {
                command,
                ok: false,
                error: "effect_unknown",
                startedAt: 1100,
                finishedAt: 1100,
                completedMonotonicMs: 110,
              };
            }
            // Legacy/non-monotonic peer: frame arrived at ts=1050 before finishedAt=1100
            ingest({ ...meta(2) }, 2, 1050);
            now = 1100;
            return {
              command,
              ok: false,
              error: "effect_unknown",
              startedAt: 1080,
              finishedAt: 1100,
            };
          },
        },
        model: {
          async *streamFast() {
            yield 'type "draft"\n';
          },
          async completeSlow(messages) {
            reviews.push(JSON.stringify(messages));
            return {
              content:
                '{"task_completed":true,"should_continue":false,"next_action_plan":""}',
              elapsedMs: 1,
            };
          },
          prefill: async () => {},
          detectMaxModelLen: async () => undefined,
        },
      });
      try {
        const turn = await loop.submitTask("fill and continue");
        expect(sent).toEqual(["type"]);
        expect(probes).toBe(
          duringWait || scenario === "waitFresh other app" ? 0 : 1,
        );
        if (duringWait || duringProbe) {
          expect(turn.status).toBe("completed");
          expect(reviews).toHaveLength(1);
          expect(reviews[0]).toContain("Do not retype");
        } else {
          expect(reviews).toHaveLength(0);
          expect(turn.status).toBe("failed");
          expect(turn.reason).toBe("type_effect_unknown");
        }
      } finally {
        await loop.close();
      }
    },
  );
  it("allows captureForPreflight to wait past 200 ms before disabling preflight probes", async () => {
    let timer: ReturnType<typeof setTimeout> | undefined;
    const store = new LiveFrameStore({
      clock: () => 1000,
      requestPreflightCapture: () => {
        timer = setTimeout(() => {
          store.ingestCompanionFrame(
            { ...meta(2), capture_monotonic_ms: 2 },
            Uint8Array.of(255, 216, 2, 255, 217),
          );
        }, 230);
      },
    });
    store.ingestCompanionFrame(
      { ...meta(1), capture_monotonic_ms: 1 },
      Uint8Array.of(255, 216, 1, 255, 217),
    );
    try {
      const fresh = await store.captureForPreflight({
        signal: new AbortController().signal,
        timeoutMs: 350,
      });
      expect(fresh?.companionSeq).toBe(2);
    } finally {
      if (timer) clearTimeout(timer);
    }
  });
  it.each([
    ["distinct click", "click 430 97", "completed"],
    ["address bar hotkey", "hotkey cmd+l", "completed"],
    ["same click", "click 470 453", "failed"],
  ] as const)(
    "scopes uncertain typing guard to the active input target (%s)",
    async (_label, pivotLine, expectedStatus) => {
      let now = 1000;
      const clock = () => now;
      const frames = new LiveFrameStore({ clock });
      const observations = new ObservationStore(clock);
      let seq = 1;
      const ingest = (extra?: Partial<MediaFrameMetaData>) => {
        const data = {
          ...meta(seq),
          capture_monotonic_ms: seq * 100,
          ...extra,
        };
        seq += 1;
        const { frame } = frames.ingestCompanionFrame(
          data,
          Uint8Array.of(255, 216, seq & 0xff, 255, 217),
        );
        observations.record(frame, data);
        return frame;
      };
      ingest();
      const executed: string[] = [];
      let typeCalls = 0;
      let fastTurn = 0;
      const loop = new LiveLoop({
        clock,
        frames,
        observations,
        executor: {
          beginTask: () => {},
          endTask: async () => {},
          releaseAll: async () => {},
          execute: async (command) => {
            executed.push(command.raw);
            now += 100;
            const startedAt = now;
            const completedMonotonicMs = seq * 100 - 10;
            if (command.verb === "type") {
              typeCalls += 1;
              if (typeCalls === 1) {
                ingest();
                return {
                  command,
                  ok: false,
                  error: "effect_unknown",
                  startedAt,
                  finishedAt: now,
                  completedMonotonicMs,
                };
              }
            }
            ingest();
            return {
              command,
              ok: true,
              startedAt,
              finishedAt: now,
              completedMonotonicMs,
            };
          },
        },
        model: {
          async *streamFast() {
            fastTurn += 1;
            if (fastTurn === 1) yield "click 470 453\n";
            else if (fastTurn === 2) yield 'type "黄文勋"\n';
            else if (fastTurn === 3) yield `${pivotLine}\n`;
            else if (fastTurn === 4) yield 'type "黄文勋"\n';
            else yield 'done "typed"\n';
          },
          async completeSlow() {
            return {
              content:
                typeCalls >= 2
                  ? '{"task_completed":true,"should_continue":false,"next_action_plan":""}'
                  : '{"task_completed":false,"should_continue":true,"next_action_plan":"switch input field"}',
              elapsedMs: 1,
            };
          },
          prefill: async () => {},
          detectMaxModelLen: async () => undefined,
        },
      });
      try {
        const turn = await loop.submitTask("search name");
        expect(turn.status).toBe(expectedStatus);
        if (expectedStatus === "completed") {
          expect(typeCalls).toBe(2);
          expect(executed).toContain(pivotLine);
        } else {
          expect(typeCalls).toBe(1);
          expect(turn.reason).toBe("type_effect_unknown");
        }
      } finally {
        await loop.close();
      }
    },
  );
  it("can use hints from a scan spanning a later image without treating it as an action table", () => {
    const store = new ObservationStore(() => 1100);
    store.record(frame(1), meta(1));
    const during = { ...frame(2), captureMonotonicMs: 114 };
    const after = { ...frame(3), captureMonotonicMs: 121 };
    store.record(during, meta(2));
    const original = table(1);
    expect(store.recordAx(original)).toBe(true);
    expect(store.hint(during, 0)).toContain("editable focused");
    expect(original.frame_seq).toBe(1);
    store.record(after, meta(3));
    expect(store.hint(after, 0)).toBeUndefined();
  });
  it("uses verification only for hints and leaves the original table anchored", () => {
    const store = new ObservationStore(() => 1100);
    const first = frame(1),
      second = frame(2);
    store.record(first, meta(1));
    const original = table(1);
    const elements = original.elements;
    const readElements = vi.fn(() => elements);
    Object.defineProperty(original, "elements", { get: readElements });
    store.recordAx(original);
    expect(readElements).not.toHaveBeenCalled();
    expect(store.hint(first, 0)).toContain("editable focused");
    store.record(second, meta(2));
    expect(store.hint(second, 0)).toBeUndefined();
    const proof = {
      frame_seq: 2,
      table_id: "1",
      target_pid: 21,
      target_bundle_id: "app",
      scan: { ...original.scan!, id: 2 },
    };
    expect(store.verify({ ...proof, table_id: "other" })).toBe(false);
    expect(store.verify(proof)).toBe(true);
    expect(store.hint(second, 0)).toContain("editable focused");
    expect(original.frame_seq).toBe(1);
    expect(readElements).toHaveBeenCalledTimes(1);
    // A newer scan id anchored to the old frame must not roll verification back.
    expect(store.recordAx(table(3))).toBe(false);
    expect(store.hint(second, 0)).toContain("editable focused");
    expect(store.verify(proof)).toBe(false);
    expect(store.invalidate({ ...proof, ax_generation: 2 })).toBe(true);
    expect(store.hint(second, 0)).toBeUndefined();
    expect(store.verify({ ...proof, scan: { ...proof.scan, id: 3 } })).toBe(
      false,
    );
  });
  it("rejects AX scans crossing completion and accepts a verified repeat without rescanning", () => {
    const store = new ObservationStore(() => 1100);
    const repeat = { ...frame(2, 1), captureMonotonicMs: 120 };
    store.record(frame(1), meta(1));
    store.record(repeat, meta(2));
    const original = table(1);
    store.recordAx(original);
    const boundary = { completedMonotonicMs: 115 };
    expect(store.hint(repeat, 0, boundary)).toBeUndefined();
    expect(
      store.verify({
        ...original,
        frame_seq: 2,
        scan: { ...original.scan!, id: 2, started_ms: 121, finished_ms: 125 },
      }),
    ).toBe(true);
    expect(store.hint(repeat, 1200, boundary)).toContain("editable focused");
    expect(
      store.hint(repeat, 0, { ...boundary, settledFrameSeq: 3 }),
    ).toBeUndefined();
    expect(original.frame_seq).toBe(1);
  });
  it.each([
    { policy: "auto", demand: true, enabled: false },
    { policy: "auto", demand: false, enabled: true },
    { policy: true, demand: true, enabled: true },
    { policy: false, demand: false, enabled: false },
  ] as const)(
    "uses Fast hints based on delivery and override ($policy, demand=$demand)",
    async ({ policy, demand, enabled }) => {
      const store = new ObservationStore(() => 1100);
      const first = frame(1),
        second = frame(2);
      store.record(first, meta(1));
      store.recordAx(table(1));
      const inputs: string[] = [];
      let current = first;
      const loop = new LiveLoop({
        clock: () => 1100,
        params: { fastAxHints: policy },
        onDemandAx: () => demand,
        observations: store,
        frames: {
          latest: () => current,
          capture: async () => current,
          waitFresh: async () => ({ frame: current, fresh: true }),
        },
        executor: {
          beginTask: () => {},
          endTask: async () => {},
          releaseAll: async () => {},
          execute: async (command) => ({
            command,
            ok: true,
            startedAt: 1100,
            finishedAt: 1100,
          }),
        },
        model: {
          async *streamFast(messages) {
            inputs.push(JSON.stringify(messages.at(-1)));
            yield 'done "ok"\n';
          },
          completeSlow: async () => ({ content: "ok", elapsedMs: 0 }),
          prefill: async () => {},
          detectMaxModelLen: async () => undefined,
        },
      });
      try {
        await loop.submitTask("What is focused?");
        current = second;
        store.record(second, meta(2));
        await loop.submitTask("Describe the screen");
        expect(inputs[0]?.includes("editable focused")).toBe(enabled);
        expect(inputs[0]).not.toContain("hidden");
        expect(inputs[1]).not.toContain("editable focused");
        expect(inputs[1]).toContain("data:image/jpeg;base64,Ag==");
      } finally {
        await loop.close();
      }
    },
  );
  it.each([
    "during-join",
    "drag-with-speech-during-join",
    "before-review",
    "before-wait",
    "eviction",
    "reset-and-refill",
    "switch-and-return",
    "invalidated",
  ] as const)(
    "aligns observations and pointer evidence when frames change (%s)",
    async (timing) => {
      const drag = timing === "drag-with-speech-during-join";
      const store = new ObservationStore(() => 1100);
      let now = 1001;
      let current = frame(1);
      const add = (f: LiveFrame) => {
        current = f;
        now = f.ts;
        store.record(f, meta(f.companionSeq));
      };
      add(current);
      const marked = {
        ...frame(2),
        pointerMarker: [30, 24] as [number, number],
      };
      const latest = frame(3);
      const fast: string[] = [],
        slow: string[] = [];
      const joins: number[] = [],
        bases: number[] = [];
      const model: LiveModel = {
        async joinVisionFrame(_session, jpeg) {
          joins.push(jpeg[0]!);
          if (drag && jpeg[0] === 1) {
            loop.pushLive({
              speech: "Move this card",
              onsetMs: now,
              anchorCompanionSeq: 1,
            });
          }
          if (jpeg[0] === 2 && (timing === "during-join" || drag)) add(latest);
          if (jpeg[0] === 2 && timing === "invalidated") store.clear();
          if (jpeg[0] === 2 && timing === "eviction") {
            for (let i = 3; i <= 18; i++) add(frame(i));
          }
          if (jpeg[0] === 2 && timing === "reset-and-refill") {
            store.clear();
            add(latest);
          }
          if (jpeg[0] === 2 && timing === "switch-and-return") {
            store.record(latest, { ...meta(3), capture_pid: 55 });
            add(frame(4));
          }
        },
        async *streamFast(messages) {
          fast.push(JSON.stringify(messages.at(-1)));
          if (fast.length === 1)
            yield drag ? "drag 200 300 310 417\n" : "click 310 410\n";
          else {
            if (timing === "before-review") add(latest);
            yield 'done "clicked"\n';
          }
        },
        async completeSlow(messages) {
          slow.push(JSON.stringify(messages.at(-1)));
          return {
            content:
              '{"goal_met":true,"keep_running":false,"next_plan":"","user_reply":""}',
            elapsedMs: 1,
          };
        },
        prefill: async () => {},
        detectMaxModelLen: async () => undefined,
      };
      const loop = new LiveLoop({
        clock: () => now,
        observations: store,
        model,
        getCoordinateSpace: () => "norm1000",
        params: { postActionSettleMs: 0 },
        frames: {
          latest: () => current,
          capture: async () => current,
          waitFresh: async () => {
            add(marked);
            if (timing === "before-wait") add(latest);
            return { frame: current, fresh: true };
          },
        },
        executor: {
          beginTask: () => {},
          endTask: async () => {},
          releaseAll: async () => {},
          freezeActionBasis: (f) => {
            bases.push(f.companionSeq);
          },
          execute: async (command) => ({
            command,
            ok: true,
            landing: [31, 25],
            startedAt: 1001,
            finishedAt: 1001,
          }),
        },
      });
      try {
        const result = await loop.submitTask(
          drag ? "Drag the card" : "Click the tab",
        );
        if (
          timing === "invalidated" ||
          timing === "reset-and-refill" ||
          timing === "switch-and-return"
        ) {
          expect(result.status).toBe("paused");
          expect(result.reason).toBe("observation_invalidated");
          expect(bases).toEqual([1]);
          expect(fast).toHaveLength(1);
          expect(slow).toHaveLength(0);
          return;
        }
        expect(result.status).toBe("completed");
        expect(fast).toHaveLength(2);
        expect(slow).toHaveLength(1);
        if (timing === "eviction") {
          expect(joins).toEqual([1, 2, 18]);
          expect(bases).toEqual([1, 18]);
          expect(fast[1]).toContain("frame seq=18");
          expect(fast[1]).toContain("base64,Eg==");
          expect(fast[1]).not.toContain("Check the red crosshair");
          expect(slow[0]).toContain("Post-action frame seq=18");
          return;
        }
        expect(joins).toEqual(timing === "before-wait" ? [1, 3, 3] : [1, 2, 3]);
        expect(bases).toEqual(timing === "before-review" ? [1, 2] : [1, 3]);
        if (timing !== "before-review") {
          expect(fast[1]).toContain("frame seq=3");
          expect(fast[1]).toContain("base64,Aw==");
          if (drag) {
            // Keep the speech anchor, but use the drag receipt rather than the superseded marker.
            expect(fast[1]).toContain("Speech-onset anchor (frame seq=1");
            expect(fast[1]).toContain(
              "Last drag grabbed at 200 300 and dropped at 310 417 (no matching crosshair",
            );
          } else {
            expect(fast[1]).toContain("Last pointer target: 300 400");
          }
          expect(fast[1]).not.toContain("Check the red crosshair");
          expect(slow[0]).not.toContain("base64,");
        } else {
          expect(fast[1]).toContain("300 400 (red crosshair)");
          expect(slow[0]).toContain("base64,Aw==");
        }
        expect(slow[0]).toContain("Post-action frame seq=3");
        expect(slow[0]).toContain(
          drag
            ? "Last pointer target: 310 417"
            : "Last pointer target: 300 400",
        );
        expect(slow[0]).not.toContain("(red crosshair)");
      } finally {
        await loop.close();
      }
    },
  );

  it.each([
    { display_id: 2 },
    { scale: 2 },
    { exclusion_epoch: 1 },
    { interruption_revision: 2 },
    { frontmost_bundle_id: "other" },
    { secure_input: true },
    { frame_gen: 2 },
  ])("cannot promote a frame across a capture boundary %o", (change) => {
    const store = new ObservationStore(() => 1100);
    const initial = frame(1);
    store.record(initial, meta(1));
    const revision = store.scopeOf(initial)!;
    store.record(
      { ...frame(2), frameGen: change.frame_gen ?? 1 },
      { ...meta(2), ...change },
    );
    expect(store.resolveJoin(initial, revision)).toBeUndefined();
  });

  it("isSameDisplayFocusShift accepts a single same-display focus shift and rejects frameGen, interruption, display, or A->B->A changes", () => {
    const store = new ObservationStore(() => 1100);
    const f1 = frame(1);
    store.record(f1, { ...meta(1), capture_pid: 21 });
    const rev1 = store.scopeOf(f1)!;

    // Single same-display focus shift -> allowed.
    const f2 = frame(2);
    store.record(f2, { ...meta(2), capture_pid: 22 });
    expect(store.isSameDisplayFocusShift(rev1, f2)).toBe(true);

    // Second shift (A -> B -> A bounce) -> rejected for rev1!
    const f3 = frame(3);
    store.record(f3, { ...meta(3), capture_pid: 21 });
    expect(store.isSameDisplayFocusShift(rev1, f3)).toBe(false);

    // interruption_revision change -> rejected!
    const rev3 = store.scopeOf(f3)!;
    const f4 = frame(4);
    store.record(f4, {
      ...meta(4),
      capture_pid: 22,
      interruption_revision: 9,
    });
    expect(store.isSameDisplayFocusShift(rev3, f4)).toBe(false);

    // frameGen change -> rejected!
    const rev4 = store.scopeOf(f4)!;
    const f5 = { ...frame(5), frameGen: 2 };
    store.record(f5, { ...meta(5), capture_pid: 23, interruption_revision: 9 });
    expect(store.isSameDisplayFocusShift(rev4, f5)).toBe(false);
  });

  it("requires a fresh matching image after eviction", () => {
    let now = 1100;
    const store = new ObservationStore(() => now);
    const initial = frame(1);
    store.record(initial, meta(1));
    const revision = store.scopeOf(initial)!;
    for (let id = 2; id <= 17; id++) store.record(frame(id), meta(id));
    expect(store.contains(initial)).toBe(false);
    now += 1600;
    expect(store.resolveJoin(initial, revision)).toBeUndefined();
  });

  it("only recovers a marker for the current action and capture scope", () => {
    const store = new ObservationStore(() => 1100);
    const before = frame(1),
      stamp = { ...frame(2), pointerMarker: [9, 10] as [number, number] },
      after = frame(3);
    for (const f of [before, stamp, after]) store.record(f, meta(f.seq));
    expect(store.landingFrame(before, after, 1001)).toBe(stamp);
    expect(store.landingFrame(before, after, 1003)).toBeUndefined();
    expect(store.landingFrame(stamp, after, 1001)).toBeUndefined();
    expect(store.landingFrame(before, before, 1001)).toBeUndefined();
    const other = frame(4);
    store.record(other, { ...meta(4), capture_pid: 55 });
    expect(store.landingFrame(before, other, 1001)).toBeUndefined();
  });

  it("advances identical observations and ignores late scans, actions and target changes", () => {
    let now = 1100;
    const store = new ObservationStore(() => now);
    const first = frame(1),
      same = frame(2, 1),
      next = frame(3);
    store.record(first, meta(1));
    store.record(same, meta(2));
    expect(store.select(first)).toBe(same);
    expect(store.recordAx(table(3))).toBe(true);
    expect(store.recordAx(table(2))).toBe(false);
    expect(store.hint(same, 0)).toBe(
      "[AX hints, verify visually] editable focused",
    );
    expect(store.hint(same, 1100)).toBeUndefined();
    expect(store.invalidate({ ...table(3), ax_generation: 2 })).toBe(true);
    expect(store.hint(same, 0)).toBeUndefined();
    expect(store.recordAx(table(4))).toBe(false);
    expect(store.recordAx(table(5, 2))).toBe(true);
    expect(store.invalidate({ ...table(5), ax_generation: 2 })).toBe(false);
    now += 1600;
    expect(store.hint(same, 0)).toBeUndefined();
    store.record(next, meta(3));
    expect(store.record(first, meta(1))).toBe("stale");
    expect(store.hint(next, 0)).toBeUndefined();
    expect(store.record(frame(4), { ...meta(4), capture_pid: 22 })).toBe(
      "changed",
    );
    expect(store.recordAx(table(6, 2))).toBe(false);
    expect(store.select(next)).toBe(next);
    expect(store.record(frame(5), { ...meta(5), secure_input: true })).toBe(
      "blocked",
    );
    expect(store.recordAx(table(7, 2))).toBe(false);
  });
  it("checks scan ordering and owner fields on the wire, allowing legacy tables", () => {
    const env = {
      type: "ax.elements",
      seq: 1,
      ts: 110,
      id: "ax",
      data: table(1),
    };
    expect(validateCompanionMessage(env).data).toMatchObject({
      scan: { id: 1 },
    });
    expect(() =>
      validateCompanionMessage({
        ...env,
        data: { ...table(1), scan: { ...table(1).scan, finished_ms: 20 } },
      }),
    ).toThrow();
    expect(
      validateCompanionMessage({
        ...env,
        data: { ...table(1), scan: undefined },
      }).type,
    ).toBe("ax.elements");
    const invalidated = {
      ...env,
      type: "ax.invalidated",
      data: {
        frame_seq: 1,
        target_pid: 21,
        target_bundle_id: "app",
        ax_generation: 2,
      },
    };
    expect(validateCompanionMessage(invalidated).type).toBe("ax.invalidated");
    expect(() =>
      validateCompanionMessage({
        ...invalidated,
        data: { ...invalidated.data, target_pid: 0 },
      }),
    ).toThrow();
  });
});

describe("asynchronous vision sampling", () => {
  it("leaves preflight and repeated images out of the queue without dropping verification", () => {
    const check = { ...meta(1), request_id: "preflight-xyz" };
    const fresh = { deduplicated: false, diffRatio: 0.15 };
    expect(captureVisionReason(check, fresh)).toBeUndefined();
    expect(
      captureVisionReason(meta(2), { ...fresh, deduplicated: true }),
    ).toBeUndefined();
    expect(
      captureVisionReason({ ...check, verification_cmd_id: "cmd" }, fresh),
    ).toBe("action");
    expect(
      captureVisionReason(
        { ...meta(3), last_pointer_marker: [4, 5] },
        { ...fresh, deduplicated: true },
      ),
    ).toBe("action");
    expect(
      captureVisionReason({ ...meta(4), request_id: "post-open" }, fresh),
    ).toBe("active");
    expect(captureVisionReason(meta(5), { ...fresh, diffRatio: 0.002 })).toBe(
      "stable",
    );
  });

  function reader(idle = true) {
    const requests: string[] = [];
    const client = new LiveModelClient({
      provider: "openai-compatible",
      model: "qwen",
      baseUrl: "http://127.0.0.1:3425/v1",
      sessionId: "s",
      frameDedup: true,
      fetchFn: async (input, init) => {
        const path = input instanceof Request ? input.url : String(input);
        if (path.endsWith("/loads")) {
          requests.push("load");
          return Response.json({ idle });
        }
        if (path.endsWith("/preencode")) {
          requests.push("pre");
          if (typeof init?.body !== "string") throw new Error("Expected JSON");
          const url = JSON.parse(init.body).image_url;
          return Response.json({
            status: "ready",
            image_id: computeFrameBlobKey(url),
          });
        }
        if (path.endsWith("/chat/completions")) requests.push("chat");
        return new Response(
          'data: {"choices":[{"delta":{"content":"ok"}}]}\n\ndata: [DONE]\n\n',
          { headers: { "content-type": "text/event-stream" } },
        );
      },
    });
    return { client, requests };
  }

  it("uses a single early load check for the next keyboard frame, never uploads before capture", async () => {
    vi.useFakeTimers();
    const { client, requests } = reader();
    client.prepareActionVision("s");
    await vi.advanceTimersByTimeAsync(60);
    expect(requests).toEqual(["load"]);
    client.offerVisionFrame(candidate(1, "stable"));
    await vi.advanceTimersByTimeAsync(5);
    expect(requests).toEqual(["load", "pre"]);
    client.offerVisionFrame(candidate(2, "action"));
    await vi.advanceTimersByTimeAsync(5);
    expect(requests).toEqual(["load", "pre", "load", "pre"]);
    client.clearVisionFrames();
  });

  it.each(["expired", "cleared", "session"] as const)(
    "rechecks a %s action probe before encoding",
    async (mode) => {
      vi.useFakeTimers();
      const { client, requests } = reader();
      client.prepareActionVision(mode === "session" ? "other" : "s");
      await vi.advanceTimersByTimeAsync(mode === "expired" ? 150 : 10);
      if (mode === "cleared") client.clearVisionFrames();
      client.offerVisionFrame(candidate(1, "action"));
      await vi.advanceTimersByTimeAsync(5);
      expect(requests).toEqual(["load", "load", "pre"]);
      client.clearVisionFrames();
    },
  );

  it("honors negative probes and does not prime through backoff", async () => {
    vi.useFakeTimers();
    const { client, requests } = reader(false);
    client.prepareActionVision("s");
    client.offerVisionFrame(candidate(1, "action"));
    await vi.advanceTimersByTimeAsync(15);
    client.prepareActionVision("s");
    client.offerVisionFrame(candidate(2, "action"));
    await vi.advanceTimersByTimeAsync(100);
    expect(requests).toEqual(["load"]);
    client.clearVisionFrames();
  });

  it("skips a queued foreground-confirmed blob only in its session", async () => {
    vi.useFakeTimers();
    const { client, requests } = reader();
    client.offerVisionFrame(candidate(1));
    for await (const _chunk of client.streamFast(
      [
        {
          role: "user",
          content: [
            {
              type: "image_url",
              image_url: { url: "data:image/jpeg;base64,AQ==" },
            },
          ],
        },
      ],
      new AbortController().signal,
    )) {
      /* drain */
    }
    await vi.advanceTimersByTimeAsync(10);
    expect(requests).toEqual(["chat"]);
    client.offerVisionFrame({ ...candidate(1, "action"), sessionId: "other" });
    await vi.advanceTimersByTimeAsync(10);
    expect(requests).toEqual(["chat", "load", "pre"]);
    client.clearVisionFrames();
  });
  it.each(["active", "stable"] as const)(
    "follows short bursts, bounds sustained %s frames and flushes the quiet tail",
    async (reason) => {
      vi.useFakeTimers();
      const ids: number[] = [];
      const queue = new VisionQueue(async (f) => {
        ids.push(f.jpeg[0]!);
        return ready;
      });
      for (let i = 1; i <= 5; i++) {
        queue.offer(candidate(i, reason));
        await vi.advanceTimersByTimeAsync(125);
      }
      expect(ids).toEqual([1, 2, 3, 4, 5]);
      for (let i = 6; i <= 16; i++) {
        queue.offer(candidate(i, reason));
        await vi.advanceTimersByTimeAsync(125);
      }
      expect(ids.at(-1)).toBeGreaterThan(10);
      expect(ids.length).toBeLessThan(11);
      await vi.advanceTimersByTimeAsync(200);
      expect(ids.at(-1)).toBe(16);
      const count = ids.length;
      await vi.advanceTimersByTimeAsync(5000);
      expect(ids).toHaveLength(count);
    },
  );
  it.each(["action", "stable", "settled"] as const)(
    "reschedules a motion timer when a %s frame arrives",
    async (reason) => {
      vi.useFakeTimers();
      const ids: number[] = [];
      const queue = new VisionQueue(async (f) => {
        ids.push(f.jpeg[0]!);
        return ready;
      });
      for (let i = 1; i <= 7; i++) {
        queue.offer(candidate(i));
        await vi.advanceTimersByTimeAsync(125);
      }
      expect(ids.at(-1)).toBe(6);
      queue.offer(candidate(8, reason));
      await vi.advanceTimersByTimeAsync(1);
      expect(ids.at(-1)).toBe(8);
      await vi.advanceTimersByTimeAsync(1000);
      expect(ids).not.toContain(7);
    },
  );
  it("wakes only the latest busy image once, then backs off again if still busy", async () => {
    vi.useFakeTimers();
    const ids: number[] = [];
    const queue = new VisionQueue(async (f) => {
      ids.push(f.jpeg[0]!);
      return { ok: false, status: "skipped_busy" };
    });
    queue.offer(candidate(1));
    await vi.advanceTimersByTimeAsync(125);
    queue.offer(candidate(2, "action"));
    queue.offer(candidate(3));
    queue.turnEnded("other");
    await vi.advanceTimersByTimeAsync(400);
    expect(ids).toEqual([1]);
    queue.turnEnded("s");
    queue.offer(candidate(3, "settled"));
    await vi.advanceTimersByTimeAsync(150);
    expect(ids).toEqual([1, 3]);
    await vi.advanceTimersByTimeAsync(1000);
    expect(ids).toEqual([1, 3]);
    await vi.advanceTimersByTimeAsync(300);
    expect(ids).toEqual([1, 3, 3]);
    queue.clear();
  });
  it("reprobes at foreground stream completion before the next task starts", async () => {
    vi.useFakeTimers();
    let probes = 0;
    const uploads: string[] = [];
    const client = new LiveModelClient({
      provider: "openai-compatible",
      model: "qwen",
      baseUrl: "http://127.0.0.1:3425/v1",
      sessionId: "s",
      frameDedup: true,
      fetchFn: async (input, init) => {
        const path = input instanceof Request ? input.url : String(input);
        if (path.endsWith("/loads"))
          return Response.json({ idle: ++probes > 1 });
        if (path.endsWith("/preencode")) {
          const url = JSON.parse(
            typeof init?.body === "string" ? init.body : "",
          ).image_url;
          uploads.push(url);
          return Response.json({
            status: "ready",
            image_id: computeFrameBlobKey(url),
          });
        }
        return new Response(
          'data: {"choices":[{"delta":{"content":"done"}}]}\n\ndata: [DONE]\n\n',
          { headers: { "content-type": "text/event-stream" } },
        );
      },
    });
    for await (const _chunk of client.streamFast(
      [{ role: "user", content: "read" }],
      new AbortController().signal,
    )) {
      client.offerVisionFrame(candidate(1));
      await vi.advanceTimersByTimeAsync(100);
      client.offerVisionFrame(candidate(2));
      await vi.advanceTimersByTimeAsync(400);
      expect(probes).toBe(1);
    }
    await vi.advanceTimersByTimeAsync(5);
    expect(probes).toBe(2);
    expect(uploads).toEqual(["data:image/jpeg;base64,Ag=="]);
    client.clearVisionFrames();
  });
  it("handles a turn ending during a load probe without parallel encodes", async () => {
    vi.useFakeTimers();
    let finish!: (result: PreencodeFrameResult) => void;
    const ids: number[] = [];
    const queue = new VisionQueue(async (f) => {
      ids.push(f.jpeg[0]!);
      if (ids.length === 1)
        return new Promise<PreencodeFrameResult>((resolve) => {
          finish = resolve;
        });
      return ready;
    });
    queue.offer(candidate(1));
    await vi.advanceTimersByTimeAsync(5);
    queue.offer(candidate(2, "settled"));
    await vi.advanceTimersByTimeAsync(5);
    expect(ids).toEqual([1]);
    finish({ ok: false, status: "skipped_busy" });
    await vi.advanceTimersByTimeAsync(5);
    expect(ids).toEqual([1, 2]);
    queue.offer(candidate(2, "settled"));
    await vi.advanceTimersByTimeAsync(1500);
    expect(ids).toEqual([1, 2]);
  });
  it.each([
    { status: "error" },
    { status: "skipped_busy", httpStatus: 429 },
  ] as const)("does not bypass $status HTTP backoff", async (failure) => {
    vi.useFakeTimers();
    const encode = vi.fn(async () => ({ ok: false, ...failure }));
    const queue = new VisionQueue(encode);
    queue.offer(candidate(1));
    await vi.advanceTimersByTimeAsync(100);
    queue.offer(candidate(2, "settled"));
    await vi.advanceTimersByTimeAsync(599);
    expect(encode).toHaveBeenCalledTimes(1);
    await vi.advanceTimersByTimeAsync(2);
    expect(encode).toHaveBeenCalledTimes(2);
    queue.clear();
  });
  it("finishes the running image, keeps one keyframe and the latest ordinary candidate", async () => {
    vi.useFakeTimers();
    const ids: number[] = [];
    let finish!: (r: PreencodeFrameResult) => void;
    const queue = new VisionQueue(async (f) => {
      ids.push(f.jpeg[0]!);
      if (ids.length === 1)
        return new Promise<PreencodeFrameResult>((resolve) => {
          finish = resolve;
        });
      return ready;
    });
    queue.offer(candidate(1));
    await vi.advanceTimersByTimeAsync(1);
    queue.offer(candidate(2));
    queue.offer(candidate(3, "action"));
    for (let i = 4; i <= 20; i++) queue.offer(candidate(i));
    await vi.advanceTimersByTimeAsync(300);
    expect(ids).toEqual([1]);
    finish(ready);
    await vi.advanceTimersByTimeAsync(400);
    expect(ids).toEqual([1, 3, 20]);
    queue.offer(candidate(20));
    await vi.advanceTimersByTimeAsync(400);
    expect(ids).toEqual([1, 3, 20]);
    queue.clear();
  });
  it("backs off busy readers and cancels pending and in-flight work", async () => {
    vi.useFakeTimers();
    const signals: AbortSignal[] = [];
    const queue = new VisionQueue(async (_f, _url, signal) => {
      signals.push(signal);
      if (signals.length === 1) return { ok: false, status: "skipped_busy" };
      return new Promise<PreencodeFrameResult>(() => {});
    });
    queue.offer(candidate(1));
    await vi.advanceTimersByTimeAsync(699);
    expect(signals).toHaveLength(1);
    await vi.advanceTimersByTimeAsync(2);
    expect(signals).toHaveLength(2);
    queue.offer(candidate(2));
    queue.clear();
    await vi.advanceTimersByTimeAsync(5000);
    expect(signals[1]?.aborted).toBe(true);
    expect(signals).toHaveLength(2);
  });
  it("only joins the same session and byte-identical foreground request up to bounded joinTimeoutMs and returns early when encode completes", async () => {
    vi.useFakeTimers();
    const queue = new VisionQueue(() => new Promise(() => {}));
    queue.offer(candidate(1));
    await vi.advanceTimersByTimeAsync(1);
    const signal = new AbortController().signal;
    expect(await queue.join("other", Uint8Array.of(1), signal)).toBe(false);
    expect(await queue.join("s", Uint8Array.of(2), signal)).toBe(false);
    let released = false;
    let joinedResult: boolean | undefined;
    const wait = queue.join("s", Uint8Array.of(1), signal).then((ok) => {
      released = true;
      joinedResult = ok;
    });
    await vi.advanceTimersByTimeAsync(DEFAULT_VISION_JOIN_TIMEOUT_MS - 1);
    expect(released).toBe(false);
    await vi.advanceTimersByTimeAsync(1);
    await wait;
    expect(released).toBe(true);
    expect(joinedResult).toBe(false);
    queue.clear();

    // Early completion before timeout resolves immediately with `true`.
    let finishEncode!: (r: PreencodeFrameResult) => void;
    const fastQueue = new VisionQueue(
      () =>
        new Promise<PreencodeFrameResult>((resolve) => {
          finishEncode = resolve;
        }),
    );
    fastQueue.offer(candidate(9));
    await vi.advanceTimersByTimeAsync(1);
    let fastJoined: boolean | undefined;
    const fastWait = fastQueue
      .join("s", Uint8Array.of(9), signal)
      .then((ok) => {
        fastJoined = ok;
      });
    await vi.advanceTimersByTimeAsync(25);
    expect(fastJoined).toBeUndefined();
    finishEncode(ready);
    await vi.advanceTimersByTimeAsync(0);
    await fastWait;
    expect(fastJoined).toBe(true);
    expect(fastQueue.hasReady("s", Uint8Array.of(9))).toBe(true);
    fastQueue.clear();
  });

  it("isolates background calls from foreground prepareActionVision/turnEnded and wakes queue on completeSlow end", async () => {
    vi.useFakeTimers();
    let loadsIdle = false;
    let loadCalls = 0;
    const uploads: string[] = [];
    let releaseBg!: () => void;
    const bgGate = new Promise<void>((resolve) => {
      releaseBg = resolve;
    });
    const client = new LiveModelClient({
      provider: "openai-compatible",
      model: "qwen",
      baseUrl: "http://127.0.0.1:3425/v1",
      sessionId: "s",
      frameDedup: true,
      fetchFn: async (input, init) => {
        const path = input instanceof Request ? input.url : String(input);
        if (path.endsWith("/loads")) {
          loadCalls += 1;
          return Response.json({ idle: loadsIdle });
        }
        if (path.endsWith("/preencode")) {
          const url = JSON.parse(
            typeof init?.body === "string" ? init.body : "",
          ).image_url;
          uploads.push(url);
          return Response.json({
            status: "ready",
            image_id: computeFrameBlobKey(url),
          });
        }
        const headers = new Headers(init?.headers);
        if (headers.get("x-skydive-priority") === "background") {
          await bgGate;
        }
        return new Response(
          'data: {"choices":[{"delta":{"content":"{\\"goal_met\\":true,\\"keep_running\\":false,\\"next_plan\\":\\"\\",\\"user_reply\\":\\"\\"}"}}]}\n\ndata: [DONE]\n\n',
          { headers: { "content-type": "text/event-stream" } },
        );
      },
    });

    // Start an in-flight background call; foreground prepareActionVision must NOT be blocked.
    const bgPromise = client.completeSlow(
      [{ role: "user", content: "bg task" }],
      new AbortController().signal,
      { priority: "background" },
    );
    await vi.advanceTimersByTimeAsync(1);
    loadsIdle = true;
    client.prepareActionVision("s");
    await vi.advanceTimersByTimeAsync(1);
    expect(loadCalls).toBe(1);

    // Expire the primed action probe so the next offer issues a fresh /loads probe.
    await vi.advanceTimersByTimeAsync(150);

    // Now test completeSlow foreground completion waking a previously busy queued frame.
    loadsIdle = false;
    client.offerVisionFrame(candidate(4));
    await vi.advanceTimersByTimeAsync(5);
    expect(uploads).toHaveLength(0);

    loadsIdle = true;
    await client.completeSlow(
      [{ role: "user", content: "fg slow review" }],
      new AbortController().signal,
      { priority: "foreground", sessionId: "s" },
    );
    await vi.advanceTimersByTimeAsync(5);
    expect(uploads).toEqual(["data:image/jpeg;base64,BA=="]);

    releaseBg();
    await bgPromise;
    client.clearVisionFrames();
  });

  it.each(["skipped_busy", "error", "clear"] as const)(
    "returns false from VisionQueue.join() when in-flight encode ends with %s",
    async (outcome) => {
      vi.useFakeTimers();
      let finishEncode!: (r: PreencodeFrameResult) => void;
      const queue = new VisionQueue(
        () =>
          new Promise<PreencodeFrameResult>((resolve) => {
            finishEncode = resolve;
          }),
      );
      queue.offer(candidate(5));
      await vi.advanceTimersByTimeAsync(1);
      const joinPromise = queue.join(
        "s",
        Uint8Array.of(5),
        new AbortController().signal,
      );
      if (outcome === "clear") {
        queue.clear();
        finishEncode(ready);
      } else {
        finishEncode({ ok: false, status: outcome });
      }
      expect(await joinPromise).toBe(false);
      queue.clear();
    },
  );

  it("keeps promoteOrdinary=false action probes shielded from routine mid-action frames and upgrades without duplicate /loads", async () => {
    vi.useFakeTimers();
    const { client, requests } = reader();
    // Pre-execute prime with promoteOrdinary=false must NOT promote routine active/stable frames.
    client.prepareActionVision("s", { promoteOrdinary: false });
    await vi.advanceTimersByTimeAsync(10);
    expect(requests).toEqual(["load"]);

    // Ordinary mid-action frame is NOT promoted and must NOT consume the early #actionProbe
    // (it performs its own ordinary load+preencode cycle, leaving #actionProbe intact).
    client.offerVisionFrame(candidate(1, "active"));
    await vi.advanceTimersByTimeAsync(2);
    expect(requests).toEqual(["load", "load", "pre"]);

    // Post-execute upgrade within 40ms reuses the intact #actionProbe (no duplicate /loads)
    // and now promotes the next ordinary frame to consume it directly with 0 extra /loads.
    client.prepareActionVision("s", { promoteOrdinary: true });
    await vi.advanceTimersByTimeAsync(2);
    expect(requests).toEqual(["load", "load", "pre"]);
    client.offerVisionFrame(candidate(2, "stable"));
    await vi.advanceTimersByTimeAsync(5);
    expect(requests).toEqual(["load", "load", "pre", "pre"]);
    client.clearVisionFrames();
  });

  it("deduplicates byte-identical SHM verification frames across monotonic descriptors and skips non-SHM offers when frameDedup=false", async () => {
    vi.useFakeTimers();
    let preencodeCalls = 0;
    const queue = new VisionQueue(
      async () => {
        preencodeCalls += 1;
        return ready;
      },
      Date.now,
      undefined,
      { canUseShm: () => true },
    );
    const bytes = Uint8Array.of(10, 20, 30, 40);
    queue.offer({
      jpeg: bytes,
      sessionId: "s",
      reason: "action",
      visionShm: {
        name: "/sv_in_dedup_1",
        len: bytes.byteLength,
        width: 16,
        height: 16,
        fmt: "jpeg",
      },
    });
    await vi.advanceTimersByTimeAsync(5);
    expect(preencodeCalls).toBe(1);
    // Byte-identical verification frame under a new monotonic SHM descriptor must dedup within 15s TTL.
    queue.offer({
      jpeg: new Uint8Array(bytes),
      sessionId: "s",
      reason: "action",
      visionShm: {
        name: "/sv_in_dedup_2",
        len: bytes.byteLength,
        width: 16,
        height: 16,
        fmt: "jpeg",
      },
    });
    await vi.advanceTimersByTimeAsync(5);
    expect(preencodeCalls).toBe(1);
    queue.clear();

    // frameDedup=false + visionShm=true must not enqueue non-SHM frames or emit visionRejected.
    const events: string[] = [];
    const fetchFn = vi.fn(async () => Response.json({ idle: true }));
    const shmOnlyClient = new LiveModelClient({
      provider: "openai-compatible",
      model: "qwen",
      baseUrl: "http://127.0.0.1:3425/v1",
      sessionId: "s",
      frameDedup: false,
      visionShm: true,
      fetchFn,
      onObservation: (evt) => events.push(evt),
    });
    shmOnlyClient.offerVisionFrame(candidate(7, "action"));
    await vi.advanceTimersByTimeAsync(50);
    expect(fetchFn).not.toHaveBeenCalled();
    expect(events).not.toContain("visionRejected");
    shmOnlyClient.clearVisionFrames();
  });
  it.each(["ready", "invalid", "pending", "cancelled"])(
    "uses exact receipts on chat and falls back inline (%s)",
    async (mode) => {
      vi.useFakeTimers();
      const url = "data:image/jpeg;base64,AQ==";
      const key = computeFrameBlobKey(url);
      let body = "";
      const calls: string[] = [];
      const client = new LiveModelClient({
        provider: "openai-compatible",
        model: "qwen",
        baseUrl: "http://127.0.0.1:3425/v1",
        frameDedup: true,
        sessionId: "s",
        fetchFn: async (input, init) => {
          const path =
            typeof input === "string"
              ? input
              : input instanceof URL
                ? input.href
                : input.url;
          calls.push(path);
          if (path.endsWith("/loads")) return Response.json({ idle: true });
          if (path.endsWith("/preencode")) {
            expect(
              JSON.parse(typeof init?.body === "string" ? init.body : "")
                .image_url,
            ).toBe(url);
            if (mode === "cancelled") client.clearVisionFrames();
            return Response.json({
              status: mode === "pending" ? "pending" : "ready",
              image_id: mode === "invalid" ? "b".repeat(24) : key,
            });
          }
          body = typeof init?.body === "string" ? init.body : "";
          return new Response(
            'data: {"choices":[{"delta":{"content":"done"}}]}\n\ndata: [DONE]\n\n',
            { headers: { "content-type": "text/event-stream" } },
          );
        },
      });
      client.offerVisionFrame(candidate(1));
      await vi.advanceTimersByTimeAsync(5);
      expect(calls.some((path) => path.endsWith("/preencode"))).toBe(true);
      for await (const _chunk of client.streamFast(
        [
          {
            role: "user",
            content: [{ type: "image_url", image_url: { url } }],
          },
        ],
        new AbortController().signal,
      )) {
        /* drain */
      }
      expect(body).toContain(mode === "ready" ? "linger-blob://" + key : url);
      client.clearVisionFrames();
    },
  );
  it.each([
    "first offer",
    "in flight",
    "burst",
    "cleared",
    "unsupported",
    "model switch",
  ])(
    "holds bounded vision candidates until local discovery finishes (%s)",
    async (scenario) => {
      vi.useFakeTimers();
      let finish!: (response: Response) => void;
      const health = new Promise<Response>((resolve) => {
        finish = resolve;
      });
      const requests: string[] = [];
      const uploads: string[] = [];
      const transport = vi
        .spyOn(globalThis, "fetch")
        .mockImplementation(async (input, init) => {
          const path = new URL(
            input instanceof Request ? input.url : String(input),
          ).pathname;
          requests.push(path);
          if (path === "/health") return health;
          if (path === "/v1/models") return Response.json({ data: [] });
          if (path === "/v1/loads") return Response.json({ idle: true });
          if (
            path === "/v1/vision/preencode" &&
            typeof init?.body === "string"
          ) {
            const url = JSON.parse(init.body).image_url;
            uploads.push(url);
            return Response.json({
              status: "ready",
              image_id: computeFrameBlobKey(url),
            });
          }
          return new Response(null, { status: 404 });
        });
      const client = new LiveModelClient({
        provider: "openai-compatible",
        model: "qwen",
        baseUrl: "http://127.0.0.1:3425/v1",
      });
      try {
        if (scenario === "in flight") await client.detectMaxModelLen();
        client.offerVisionFrame(candidate(1));
        if (scenario === "burst") {
          client.offerVisionFrame(candidate(2, "action"));
          client.offerVisionFrame(candidate(3));
          client.offerVisionFrame(candidate(4));
        }
        await vi.advanceTimersByTimeAsync(50);
        expect(requests.filter((path) => path !== "/v1/models")).toEqual([
          "/health",
        ]);
        if (scenario === "cleared") client.clearVisionFrames();
        if (scenario === "model switch")
          client.updateConfig({
            model: "next",
            baseUrl: "http://127.0.0.1:3426/v1",
          });
        finish(
          Response.json({ linger_frame_dedup: scenario !== "unsupported" }),
        );
        await vi.advanceTimersByTimeAsync(500);
        if (scenario === "burst") {
          expect(uploads).toEqual([
            "data:image/jpeg;base64,Ag==",
            "data:image/jpeg;base64,BA==",
          ]);
        } else if (scenario === "first offer" || scenario === "in flight") {
          expect(uploads).toEqual(["data:image/jpeg;base64,AQ=="]);
        } else {
          expect(requests).toEqual(["/health"]);
        }
      } finally {
        client.clearVisionFrames();
        transport.mockRestore();
      }
    },
  );
  it("never probes public or disabled readers for speculative images", async () => {
    vi.useFakeTimers();
    const fetchFn = vi.fn(async () => new Response());
    for (const [baseUrl, frameDedup] of [
      ["https://example.org/v1", true],
      ["http://127.0.0.1:3425/v1", false],
    ] as const) {
      const client = new LiveModelClient({
        provider: "openai-compatible",
        model: "x",
        baseUrl,
        frameDedup,
        fetchFn,
      });
      client.prepareActionVision("s");
      client.offerVisionFrame(candidate(1));
      await vi.advanceTimersByTimeAsync(1000);
    }
    expect(fetchFn).not.toHaveBeenCalled();
  });
});

describe("macOS AX negotiation and table lifetime", () => {
  afterEach(() => {
    vi.unstubAllEnvs();
    vi.useRealTimers();
  });
  it("keeps default peers on automatic delivery and reads both flags per session", () => {
    expect(DEFAULT_HOST_CAPABILITIES).not.toContain("ax_on_demand_v1");
    expect(DEFAULT_COMPANION_CAPABILITIES).not.toContain("ax_on_demand_v1");
    vi.stubEnv("SKYDIVE_AX_ON_DEMAND", undefined);
    vi.stubEnv("SKYDIVE_FAST_AX_HINTS", undefined);
    const baseline = resolveLiveParams();
    expect(baseline).toMatchObject({
      macosAxOnDemand: true,
      fastAxHints: "auto",
    });
    vi.stubEnv("SKYDIVE_AX_ON_DEMAND", "1");
    expect(resolveLiveParams()).toEqual(baseline);
    vi.stubEnv("SKYDIVE_FAST_AX_HINTS", "1");
    expect(resolveLiveParams().fastAxHints).toBe(true);
    vi.stubEnv("SKYDIVE_AX_ON_DEMAND", "0");
    vi.stubEnv("SKYDIVE_FAST_AX_HINTS", "0");
    expect(resolveLiveParams()).toMatchObject({
      macosAxOnDemand: false,
      fastAxHints: false,
    });
    expect(resolveLiveParams({ macosAxOnDemand: true }).macosAxOnDemand).toBe(
      true,
    );
    expect(baseline).toMatchObject({
      macosAxOnDemand: true,
      fastAxHints: "auto",
    });
  });

  it("retires rejected evidence immediately without cancelling a different request", async () => {
    vi.useFakeTimers();
    const demand = new DemandAxCoordinator();
    const m = meta(1),
      reply = { ...table(1), request_id: "id1" };
    const abort = new AbortController();
    const wait = demand.request(
      m,
      abort.signal,
      () => "id1",
      () => true,
    );
    expect(demand.matches(reply, m)).toBe(true);
    expect(demand.matches(reply, { ...m })).toBe(false);
    expect(demand.matches({ ...reply, target_pid: 42 }, m)).toBe(false);
    demand.cancel();
    await wait;
    expect(vi.getTimerCount()).toBe(0);
    const next = demand.request(
      m,
      abort.signal,
      () => "id2",
      () => true,
    );
    expect(demand.matches(reply, m)).toBe(false);
    expect(demand.matches({ ...reply, request_id: "id2" }, m)).toBe(true);
    abort.abort();
    await next;
    expect(vi.getTimerCount()).toBe(0);
  });
});
