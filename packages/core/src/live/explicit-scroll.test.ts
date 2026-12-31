import * as jpegCodec from "./jpeg-codec.js";
import { describe, expect, it } from "vitest";
import { DesktopActuatorLeaseManager } from "../protocol/contracts.js";
import { validateCompanionMessage } from "../protocol/codec.js";
import type {
  AxElementsData,
  ComputerCommandsData,
  MediaFrameMetaData,
} from "../protocol/types.js";
import { CompanionExecutor } from "./companion-executor.js";
import { LiveFrameStore } from "./frames.js";
import { LiveLoop } from "./loop.js";

const bounds = [-1024, 0, 1024, 576] as const;
const bundle = "org.example.browser";
const windowEntry = {
  n: 1,
  role: "AXWindow",
  window_id: 7,
  enabled: true,
  actions: [],
  bounds,
  name: "Window",
};
const pane = { ...windowEntry, n: 2, role: "AXWebArea", name: "Page" };
const elements = [windowEntry, pane];

// A deterministic 64x36 native luma grid. Positive scroll moves page content
// towards the top/left. Test the actual frame store, executor and loop together.
function grid(dx: number, dy: number) {
  return Buffer.from(
    Array.from({ length: 64 * 36 }, (_, i) => {
      const x = (i % 64) + dx,
        y = Math.floor(i / 64) + dy;
      const v = Math.sin(x * 132.91 + y * 781.2) * 23542;
      return Math.floor((v - Math.floor(v)) * 255);
    }),
  ).toString("base64");
}

function harness(
  options: {
    meta?: Partial<MediaFrameMetaData>;
    ax?: Partial<AxElementsData>;
    after?: Partial<MediaFrameMetaData>;
    afterAx?: Partial<AxElementsData>;
    movement?: [number, number];
    textureShift?: number;
    modelCommand?: string;
    reject?: "stale_context" | "stale_lease_epoch";
    stop?: boolean | "wake";
    alsoAmend?: boolean;
    screen?: boolean;
    privacy?: boolean;
    demand?: "full" | "no-post" | "smooth";
    beforeInput?:
      | "lease"
      | "mode"
      | "denied"
      | "amend"
      | "frame"
      | "timeout"
      | "secure"
      | "session";
  } = {},
) {
  let now = 1700000000000;
  const clock = () => now;
  const frames = new LiveFrameStore({ clock });
  const calls = { fast: 0, slow: 0 };
  const requests: string[] = [];
  const sent: ComputerCommandsData[] = [];
  const lookups: number[] = [];
  const events: string[] = [];
  let session = "scroll-test";
  let mode: "drive" | "guide" = "drive";
  let leaseTime = now;
  const leaseManager = new DesktopActuatorLeaseManager({
    now: () => leaseTime,
    wallClockNow: clock,
    enableExpiryTimer: false,
  });
  const executor = new CompanionExecutor({
    leaseManager,
    targetOs: "macos",
    getCoordinateSpace: () => "norm1000",
    onDemandAx: () => !!options.demand,
    onAxObservation: (event) => events.push(event),
    getMode: () => mode,
    getSessionId: () => session,
    onBeforePhysicalInput: async () => {
      await Promise.resolve();
      if (options.beforeInput === "amend" || options.alsoAmend)
        loop.amendActiveTask("查看页面标题");
      if (options.beforeInput === "mode") mode = "guide";
      if (options.beforeInput === "lease")
        leaseTime += leaseManager.currentSnapshot()!.ttlMs + 1;
      if (options.beforeInput === "denied") return { allowed: false };
      if (options.beforeInput === "frame") present(2);
      if (options.beforeInput === "timeout") now += 501;
      if (options.beforeInput === "secure") executor.setSecureInput(true);
      if (options.beforeInput === "session") session = "another-session";
      return { allowed: true };
    },
    clock,
    isScreenCaptureAvailable: () => options.screen !== false,
    isSecureInputActive: () => !!options.privacy,
    transport: {
      isClientConnected: true,
      sendJson<T extends object>(type: string, data: T) {
        if (type === "computer.inspect.request" && options.demand) {
          const { ax_frame_seq: seq, request_id } = data as {
            ax_frame_seq: number;
            request_id: string;
          };
          lookups.push(seq);
          if (seq > 1 && options.demand === "no-post") return false;
          publishTable(seq, request_id);
          return true;
        }
        if (type !== "computer.commands") return true;
        const payload = data as unknown as ComputerCommandsData;
        const scroll = payload.cmds[0]?.verb === "scroll";
        if (scroll) sent.push(payload);
        queueMicrotask(() => {
          if (scroll && options.stop === "wake") loop.invalidateCapture();
          else if (scroll && options.stop) void loop.stop("user_stop");
          if (scroll && options.reject) {
            executor.onCommandResult({
              cmd_id: payload.cmd_id,
              ok: false,
              status: "error",
              code: options.reject,
            });
            return;
          }
          if (scroll) {
            now += 8;
            present(2);
          }
          executor.onCommandResult({
            cmd_id: payload.cmd_id,
            ok: true,
            status: "succeeded",
            code: "ok",
            completed_monotonic_ms: now - 1,
            post_state: { settled_frame_seq: 2 },
          });
        });
        return true;
      },
    },
  });
  function present(seq: number, publish = true) {
    const meta: MediaFrameMetaData = {
      seq,
      frame_gen: 1,
      width: 1024,
      height: 576,
      display_id: 1,
      active_display_rect: bounds,
      displays: [],
      scale: 1,
      cursor: { x: -512, y: 288 },
      capture_pid: 42,
      frontmost_bundle_id: bundle,
      capture_bundle_id: bundle,
      frontmost_app: "Browser",
      capture_monotonic_ms: now,
      luma_grid_64x36_b64:
        seq === 1 ? grid(0, 0) : grid(...(options.movement ?? [0, 9])),
      ...options.meta,
      ...(seq > 1 ? options.after : {}),
    };
    executor.onFrameMeta(meta);
    if (publish && !options.demand) publishTable(seq);
    let image: Uint8Array = Uint8Array.of(1, seq, 3);
    if (options.textureShift !== undefined) {
      const width = meta.width,
        height = meta.height;
      const data = Buffer.alloc(width * height * 4, 255);
      for (let y = 0; y < height; y++)
        for (let x = 0; x < width; x++) {
          const row = y + (seq > 1 ? options.textureShift : 0);
          const luminance = (x * 13 + row * 29 + (x ^ row) * 7) & 255;
          const idx = (y * width + x) * 4;
          data[idx] = data[idx + 1] = data[idx + 2] = luminance;
        }
      image = jpegCodec.encode({ width, height, data }, 85).data;
    }
    return frames.ingestCompanionFrame(meta, image).frame;
  }
  function publishTable(seq: number, request_id?: string) {
    executor.onAxElements({
      request_id,
      frame_seq: seq,
      table_id: "t" + seq,
      target_pid: 42,
      target_bundle_id: bundle,
      truncated: false,
      elements,
      ...options.ax,
      ...(seq > 1 ? options.afterAx : {}),
    });
  }
  const first = present(1);
  if (options.demand === "smooth") {
    // The first settled frame already arrived with the command receipt,
    // so the loop can skip waitFresh. Advance after reading that snapshot.
    const latest = frames.latest.bind(frames);
    frames.latest = () => {
      const snapshot = latest();
      if (snapshot?.companionSeq === 2) {
        frames.latest = latest;
        now += 8;
        present(3);
      }
      return snapshot;
    };
  }
  const loop = new LiveLoop({
    os: "macos",
    frames,
    executor,
    clock,
    sleep: async (ms) => {
      now += ms;
    },
    getCoordinateSpace: () => "norm1000",
    model: {
      lastTtftMs: 123,
      lastUsage: { promptTokens: 87, completionTokens: 50 },
      async *streamFast(messages) {
        requests.push(JSON.stringify(messages));
        calls.fast++;
        now += 250;
        yield calls.fast === 1
          ? (options.modelCommand ?? "scroll 500 500 0 144\n")
          : "done\n";
      },
      async completeSlow() {
        calls.slow++;
        now += 400;
        return {
          elapsedMs: 400,
          content:
            '{"task_completed":true,"should_continue":false,"next_action_plan":""}',
        };
      },
      async detectMaxModelLen() {
        return undefined;
      },
      async prefill() {},
    },
  });
  return {
    first,
    present,
    executor,
    loop,
    calls,
    requests,
    sent,
    events,
    lookups,
    advance: (ms: number) => {
      now += ms;
    },
    async close() {
      await loop.close();
      executor.dispose();
      leaseManager.dispose();
    },
  };
}

describe("explicit wheel gesture", () => {
  it("binds smooth scroll evidence to the newest post-action frame", async () => {
    const h = harness({ demand: "smooth" });
    try {
      const result = await h.loop.submitTask("scroll down", "voice");
      expect(h.lookups).toEqual([1, 3]);
      expect(h.sent).toHaveLength(1);
      expect(result.status).toBe("completed");
    } finally {
      await h.close();
    }
  });
  it.each(["full", "no-post"] as const)(
    "needs independent post-scroll evidence in demand mode (%s)",
    async (demand) => {
      const h = harness({ demand });
      try {
        const result = await h.loop.submitTask("scroll down", "voice");
        expect(result.status).toBe(demand === "full" ? "completed" : "paused");
        expect(h.lookups).toEqual([1, 2]);
        expect(h.sent).toHaveLength(1);
        expect(h.events.filter((e) => e === "axTablesEffective")).toHaveLength(
          demand === "full" ? 2 : 0,
        );
        expect(h.events.includes("axLocalConfirmed")).toBe(demand === "full");
      } finally {
        await h.close();
      }
    },
  );

  it.each(["denied", "secure", "session", "mode", "lease"] as const)(
    "does not resume on an amendment concurrent with %s",
    async (beforeInput) => {
      const h = harness({
        beforeInput,
        alsoAmend: true,
        modelCommand: "done\n",
      });
      try {
        const res = await h.loop.submitTask("往下滑", "voice");
        expect(h.sent).toHaveLength(0);
        expect(h.calls).toEqual({ fast: 0, slow: 0 });
        expect(res).toMatchObject({ status: "paused", steps: 0 });
        expect(res.firstActionMs).toBeUndefined();
        if (beforeInput === "lease") expect(res.reason).toBe("lease_preempted");
      } finally {
        await h.close();
      }
    },
  );

  it("does not restore the pre-wake image when a sent gesture settles late", async () => {
    const h = harness({ stop: "wake" });
    try {
      const res = await h.loop.submitTask("往下滑", "voice");
      expect(h.sent).toHaveLength(1);
      expect(res.status).toBe("cancelled");
      expect(h.loop.ledger.stats().attachedImages).toBe(0);
    } finally {
      await h.close();
    }
  });
  it("serves a scroll amendment without charging the unsent gesture", async () => {
    const h = harness({ beforeInput: "amend", modelCommand: "done\n" });
    try {
      const turn = await h.loop.submitTask("往下滑", "voice");
      expect(h.sent).toHaveLength(0);
      expect(h.requests[0]).toContain("查看页面标题");
      expect(h.requests[0]).not.toContain('"role":"assistant"');
      expect(turn.steps).toBe(1);
      expect(turn.firstActionMs).toBeUndefined();
    } finally {
      await h.close();
    }
  });
  it.each(["pause", "denied"] as const)(
    "does not count a refused scroll (%s)",
    async (reason) => {
      const h = harness(reason === "denied" ? { beforeInput: "denied" } : {});
      const events: string[] = [];
      h.loop.on((ev) => {
        if (ev.type === "command.dispatched") {
          events.push(ev.command.verb);
          if (reason === "pause") h.loop.softPause(true);
        }
        if (ev.type === "command.result")
          events.push(ev.result.notDispatched ? "unsent" : "result");
      });
      try {
        const turn = await h.loop.submitTask("往下滑", "voice");
        expect(h.sent).toHaveLength(0);
        expect(events).toEqual(["scroll", "unsent"]);
        expect(turn).toMatchObject({ steps: 0, status: "paused" });
        expect(turn.firstActionMs).toBeUndefined();
        expect(h.loop.ledger.turns).toHaveLength(0);
        expect(h.calls).toEqual({ fast: 0, slow: 0 });
      } finally {
        await h.close();
      }
    },
  );

  it.each([
    ["再往下滑。", 0, 9, 0, 144],
    ["向上滑动", 0, -9, 0, -144],
    ["scroll left", -16, 0, -256, 0],
    ["往右滚一下", 16, 0, 256, 0],
    ["往下滑往下滑。", 0, 9, 0, 144],
  ] as const)(
    "verifies %s on the current display without model calls",
    async (goal, mx, my, dx, dy) => {
      const h = harness({ movement: [mx, my] });
      try {
        const res = await h.loop.submitTask(goal, "voice");
        expect(h.calls).toEqual({ fast: 0, slow: 0 });
        expect(h.sent).toHaveLength(1);
        expect(h.sent[0]?.input_capture_pid).toBe(42);
        expect(h.sent[0]?.cmds[0]?.line).toBe(
          ["scroll", -512, 288, dx, dy].join(" "),
        );
        expect(res.ttftMs).toBeUndefined();
        expect(res.status).toBe("completed");
      } finally {
        await h.close();
      }
    },
  );

  it.each([
    "往上",
    "往下滑两次",
    "往下滑到最底部",
    "向下滑然后点开第一项",
    "不要往下滑",
    "往下滑？",
    "按住往下滑",
    "scroll down and click",
    "往下滑往上滑",
  ])("does not shorten %s", async (goal) => {
    const h = harness();
    try {
      expect(h.executor.prepareScroll(goal, h.first)).toBeUndefined();
    } finally {
      await h.close();
    }
  });

  it("falls through to the normal model path on incomplete AX", async () => {
    const h = harness({ ax: { truncated: true } });
    try {
      const res = await h.loop.submitTask("往下滑", "voice");
      expect(h.calls.fast).toBeGreaterThan(0);
      // main measures the first visible chunk (250 ms), not lastTtftMs (123).
      expect(res.ttftMs).toBe(250);
      expect(h.sent).toHaveLength(1);
      expect(h.sent[0]?.input_capture_pid).toBeUndefined();
    } finally {
      await h.close();
    }
  });

  const blocked: Record<string, Parameters<typeof harness>[0]> = {
    "delayed capture": { meta: { capture_ntp_ms: 1699999999400 } },
    "missing image": { meta: { luma_grid_64x36_b64: "" } },
    "small viewport": {
      ax: { elements: [windowEntry, { ...pane, bounds: [-530, 260, 48, 48] }] },
    },
    "stale AX": { ax: { frame_seq: 0 } },
    "missing window": { ax: { elements: [pane] } },
    "multiple panes": { ax: { elements: [...elements, { ...pane, n: 3 }] } },
    "another window": {
      ax: { elements: [windowEntry, { ...pane, window_id: 8 }] },
    },
    "focused editor": {
      ax: {
        elements: [
          ...elements,
          { ...pane, n: 3, role: "AXTextField", is_focused_editable: true },
        ],
      },
    },
    "slider under pointer": {
      ax: { elements: [...elements, { ...pane, n: 3, role: "AXSlider" }] },
    },
    disabled: { ax: { elements: [windowEntry, { ...pane, enabled: false }] } },
    dialog: { ax: { elements: [{ ...windowEntry, in_dialog: true }, pane] } },
    "wrong owner": { meta: { capture_pid: 43 } },
    "different foreground app": {
      meta: { frontmost_bundle_id: "org.example.other" },
    },
    "off-screen cursor": { meta: { cursor: { x: 15, y: 20 } } },
    "human takeover": { meta: { resume_ready: false } },
    "secure input": { meta: { secure_input: true } },
    "static display peek": { meta: { peek_static: true } },
    ROI: { meta: { roi_rect: bounds } },
    "ROI at native resolution": { meta: { roi_native_1x: true } },
    "screen capture revoked": { screen: false },
    "privacy hold": { privacy: true },
  };
  it.each(Object.keys(blocked))("falls through for %s", async (name) => {
    const h = harness(blocked[name]);
    try {
      expect(h.executor.prepareScroll("往下滑", h.first)).toBeUndefined();
    } finally {
      await h.close();
    }
  });

  it("does not plan against stale frames", async () => {
    const h = harness();
    try {
      h.advance(501);
      expect(h.executor.prepareScroll("往下滑", h.first)).toBeUndefined();
    } finally {
      await h.close();
    }
  });

  it.each(["frame", "permission or speech epoch"] as const)(
    "rechecks %s before dispatch",
    async (change) => {
      const h = harness();
      try {
        let allowed = true;
        h.executor.beginTask();
        const plan = h.executor.prepareScroll(
          "往下滑",
          h.first,
          () => allowed,
        )!;
        if (change === "frame") h.present(2);
        else allowed = false;
        expect(
          (
            await h.executor.execute(
              plan.command,
              h.first,
              new AbortController().signal,
            )
          ).ok,
        ).toBe(false);
        expect(h.sent).toHaveLength(0);
        await h.executor.endTask();
      } finally {
        await h.close();
      }
    },
  );

  const unconfirmed: Record<string, Parameters<typeof harness>[0]> = {
    unchanged: { movement: [0, 0] },
    opposite: { movement: [0, -9] },
    "other axis": { movement: [12, 0] },
    "cursor blink": {
      after: {
        luma_grid_64x36_b64: Buffer.from(grid(0, 0), "base64")
          .fill(0, 256, 263)
          .toString("base64"),
      },
    },
    "display changed": { after: { display_id: 2 } },
    "app switched": { after: { frontmost_bundle_id: "org.example.other" } },
    "human takeover": { after: { interruption_revision: 1 } },
    "capture epoch changed": { after: { exclusion_epoch: 2 } },
    "stale context": { reject: "stale_context" },
    "stale lease": { reject: "stale_lease_epoch" },
  };
  it.each(Object.keys(unconfirmed))(
    "does not complete or replay on %s",
    async (name) => {
      const h = harness(unconfirmed[name]);
      try {
        const res = await h.loop.submitTask("往下滑", "voice");
        expect(res.status).toBe("paused");
        expect(h.calls).toEqual({ fast: 0, slow: 0 });
        expect(h.sent).toHaveLength(1);
      } finally {
        await h.close();
      }
    },
  );

  const proof = {
    table_id: "t1",
    table_frame_seq: 1,
    frame_seq: 2,
    target_pid: 42,
    target_bundle_id: bundle,
  };
  it("accepts a fresh identical native scan for one scroll frame only", async () => {
    const h = harness();
    try {
      const f = h.present(2, false);
      expect(h.executor.prepareScroll("往下滑", f)).toBeUndefined();
      h.executor.onAxUnchanged(proof);
      expect(h.executor.prepareScroll("往下滑", f)?.command.verb).toBe(
        "scroll",
      );
      expect(h.executor.latestAxElements?.frame_seq).toBe(1);
      const newer = h.present(3, false);
      h.executor.onAxUnchanged(proof);
      expect(h.executor.prepareScroll("往下滑", newer)).toBeUndefined();
      h.executor.onAxUnchanged({ ...proof, frame_seq: 3 });
      expect(h.executor.prepareScroll("往上滑", newer)).toBeDefined();
    } finally {
      await h.close();
    }
  });

  it.each([
    { table_id: "wrong" },
    { table_frame_seq: 0 },
    { target_pid: 55 },
    { target_bundle_id: "other" },
    { frame_seq: 3 },
  ])("rejects mismatched revalidation %o", async (change) => {
    const h = harness();
    try {
      const f = h.present(2, false);
      h.executor.onAxUnchanged({ ...proof, ...change });
      expect(h.executor.prepareScroll("往下滑", f)).toBeUndefined();
    } finally {
      await h.close();
    }
  });
  it.each([
    { frame_gen: 2 },
    { display_id: 2 },
    { exclusion_epoch: 1 },
    { interruption_revision: 1 },
    { resume_ready: false },
    { capture_pid: 43 },
    { secure_input: true },
  ])("invalidates revalidation across a surface change %o", async (after) => {
    const h = harness({ after });
    try {
      const f = h.present(2, false);
      h.executor.onAxUnchanged(proof);
      expect(h.executor.prepareScroll("往下滑", f)).toBeUndefined();
    } finally {
      await h.close();
    }
  });

  it.each(["frame", "timeout", "secure", "session"] as const)(
    "rejects a scroll after a change during the input barrier (%s)",
    async (beforeInput) => {
      const h = harness({ beforeInput, after: { capture_pid: 55 } });
      try {
        const turn = await h.loop.submitTask("往下滑", "voice");
        expect(h.sent).toHaveLength(0);
        expect(turn).toMatchObject({
          status: "paused",
          steps: 0,
          reason: "stale_scroll_target",
        });
        expect(h.calls).toEqual({ fast: 0, slow: 0 });
      } finally {
        await h.close();
      }
    },
  );

  it("invalidates the original scroll target on a suppressed display switch", async () => {
    const h = harness({ after: { display_id: 2 } });
    try {
      h.executor.beginTask();
      expect(h.executor.prepareScroll("往下滑", h.first)).toBeDefined();
      const other = h.present(2, false);
      h.executor.onAxUnchanged(proof);
      expect(h.executor.prepareScroll("往下滑", h.first)).toBeUndefined();
      expect(h.executor.prepareScroll("往下滑", other)).toBeUndefined();
    } finally {
      await h.executor.endTask();
      await h.close();
    }
  });

  it("validates message chronology and numeric scrollbar positions", () => {
    const env = { type: "ax.unchanged", id: "a", seq: 3, ts: 123, data: proof };
    expect(validateCompanionMessage(env).type).toBe("ax.unchanged");
    expect(() =>
      validateCompanionMessage({ ...env, data: { ...proof, frame_seq: 1 } }),
    ).toThrow();
    expect(() =>
      validateCompanionMessage({
        ...env,
        type: "ax.elements",
        data: {
          ...proof,
          truncated: false,
          elements: [{ ...pane, scroll_y: 2 }],
        },
      }),
    ).toThrow();
  });
  it.each([
    [0.6, 0, "completed"],
    [0.4, 9, "paused"],
    [0.5, 9, "paused"],
  ] as const)(
    "prefers a fresh, bound scrollbar reading of %s over grid motion",
    async (value, dy, status) => {
      const h = harness({
        movement: [0, dy],
        ax: { elements: [windowEntry, { ...pane, scroll_y: 0.5 }] },
        afterAx: { elements: [windowEntry, { ...pane, scroll_y: value }] },
      });
      try {
        expect((await h.loop.submitTask("往下滑", "voice")).status).toBe(
          status,
        );
        expect(h.sent).toHaveLength(1);
      } finally {
        await h.close();
      }
    },
  );
  it.each([
    [elements, 9, "completed"],
    [elements, -9, "paused"],
    [elements, 0, "paused"],
    [[windowEntry], 9, "paused"],
    [
      [
        { ...windowEntry, window_id: 8 },
        { ...pane, window_id: 8 },
      ],
      9,
      "paused",
    ],
  ] as const)(
    "checks movement and the original binding when post-scroll AX is truncated",
    async (rows, dy, status) => {
      const h = harness({
        movement: [0, dy],
        afterAx: { truncated: true, elements: rows },
      });
      try {
        expect((await h.loop.submitTask("往下滑", "voice")).status).toBe(
          status,
        );
        expect(h.sent).toHaveLength(1);
      } finally {
        await h.close();
      }
    },
  );
  it("rejects equally strong opposite motion in a split viewport", async () => {
    const down = Buffer.from(grid(0, 9), "base64"),
      up = Buffer.from(grid(0, -9), "base64");
    for (let i = 0; i < down.length; i++) if (i % 64 >= 30) down[i] = up[i]!;
    const h = harness({
      after: { luma_grid_64x36_b64: down.toString("base64") },
    });
    try {
      expect((await h.loop.submitTask("往下滑", "voice")).status).toBe(
        "paused",
      );
      expect(h.sent).toHaveLength(1);
    } finally {
      await h.close();
    }
  });

  it.each([
    [36, "completed"],
    [-36, "paused"],
    [0, "paused"],
  ] as const)(
    "checks full-resolution direction when repeated rows alias on the grid (%s pixels)",
    async (textureShift, status) => {
      const h = harness({
        meta: { width: 256, height: 144 },
        movement: [0, -1],
        textureShift,
      });
      try {
        expect((await h.loop.submitTask("往下滑", "voice")).status).toBe(
          status,
        );
        expect(h.sent).toHaveLength(1);
      } finally {
        await h.close();
      }
    },
  );
  it("honors a stop even with a late successful receipt", async () => {
    const h = harness({ stop: true });
    try {
      const res = await h.loop.submitTask("往下滑", "voice");
      expect(res.status).toBe("cancelled");
      expect(h.sent).toHaveLength(1);
    } finally {
      await h.close();
    }
  });
});
