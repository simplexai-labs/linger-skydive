import { openCommandKey } from "./open-target.js";
import { describe, expect, it, vi } from "vitest";
import { DesktopActuatorLeaseManager } from "../protocol/contracts.js";
import type {
  ComputerCommandsData,
  ConfirmRequestData,
  MediaFrameMetaData,
  SessionLeaseData,
} from "../protocol/types.js";
import { CompanionExecutor } from "./companion-executor.js";
import {
  validateCompanionMessage,
  validateHostMessage,
} from "../protocol/codec.js";
import { parseLiveCommand } from "./grammar.js";
import type { LiveFrame } from "./types.js";

function makeFrameMeta(seq = 1, monoMs = 1_000): MediaFrameMetaData {
  return {
    seq,
    frame_gen: 1,
    display_id: 1,
    width: 1280,
    height: 800,
    scale: 1,
    active_display_rect: [0, 0, 1280, 800],
    displays: [
      {
        display_id: 1,
        rect: [0, 0, 1280, 800],
        scale: 1,
        is_active: true,
        is_primary: true,
      },
    ],
    cursor: { x: 100, y: 100 },
    frontmost_app: "Calculator",
    frontmost_bundle_id: "com.apple.calculator",
    capture_monotonic_ms: monoMs,
  };
}

function makeFrame(seq = 1, ts = 1_000): LiveFrame {
  return {
    seq,
    ts,
    jpeg: new Uint8Array([0xff, 0xd8, 0x01, 0xff, 0xd9]),
    width: 1280,
    height: 800,
    companionSeq: seq,
    frameGen: 1,
    captureMonotonicMs: ts,
    frontmostApp: "Calculator",
  };
}

it.each([false, true])(
  "releases in the original drive mode, rejecting contradictory receipts (%s)",
  async (contradiction) => {
    let mode: "drive" | "dry-run" = "drive";
    const sent: ComputerCommandsData[] = [];
    const executor = new CompanionExecutor({
      getMode: () => mode,
      transport: {
        isClientConnected: true,
        sendJson(type, data) {
          if (type === "computer.commands") {
            const payload = data as ComputerCommandsData;
            sent.push(payload);
            const error =
              contradiction && payload.cmds[0]!.line === "release all"
                ? "release_unverified"
                : undefined;
            queueMicrotask(() =>
              executor.onCommandResult({
                cmd_id: payload.cmd_id,
                ok: true,
                status: "succeeded",
                error,
              }),
            );
          }
          return true;
        },
      },
    });
    executor.onFrameMeta(makeFrameMeta());
    executor.beginTask();
    try {
      expect(
        (
          await executor.execute(
            parseLiveCommand("key_down shift")!,
            makeFrame(),
            new AbortController().signal,
          )
        ).ok,
      ).toBe(true);
      mode = "dry-run";
      await executor.endTask();
      expect(sent.map((s) => [s.mode, s.cmds[0]!.line])).toEqual([
        ["drive", "hold shift"],
        ["drive", "release all"],
      ]);
      expect(executor.hasUnverifiedRelease).toBe(contradiction);
    } finally {
      executor.dispose();
    }
  },
);

describe("open arrival evidence", () => {
  const frame = {
    ...makeFrameMeta(2, 1300),
    capture_pid: 1234,
    capture_window_id: 456,
    capture_bundle_id: "com.apple.calculator",
  };
  const proof = {
    open_verified: "app",
    open_pid: "1234",
    open_window_id: "456",
    open: "com.apple.calculator",
  };
  it.each(['type "22"', "hold_key space 100", 'open_app "Calculator"'])(
    "does not send %s if launch intent or its target changes before transport",
    async (raw) => {
      for (const at of ["permission", "send"]) {
        const sent: string[] = [];
        const executor = new CompanionExecutor({
          transport: {
            isClientConnected: true,
            sendJson(type) {
              sent.push(type);
              return type !== "computer.commands";
            },
          },
          getMode: () => "drive",
          getSessionId: () => "open-barrier",
          onBeforePhysicalInput: async () => {
            if (at === "permission") change();
            return { allowed: true };
          },
          onBeforeDispatch: () => {
            if (at === "send") change();
          },
        });
        const opened = {
          commandId: "launch",
          kind: "app" as const,
          pid: 1234,
          windowId: 456,
          frameSeq: 2,
        };
        let changed = false;
        function change() {
          changed = true;
          executor.onFrameMeta({
            ...frame,
            seq: 3,
            capture_monotonic_ms: 1350,
            capture_window_id: 457,
          });
        }
        executor.onFrameMeta(frame);
        executor.beginTask();
        try {
          const r = await executor.execute(
            parseLiveCommand(raw)!,
            makeFrame(2, 1300),
            new AbortController().signal,
            () => executor.isOpenCurrent(opened),
          );
          expect(changed).toBe(true);
          expect.soft(sent).not.toContain("computer.commands");
          expect(r).toMatchObject({
            ok: false,
            error: "open_not_observed",
            notDispatched: true,
          });
          expect(executor.hasUnsettledInput("open-barrier")).toBe(false);
          expect(executor.hasActiveHeldInput).toBe(false);
        } finally {
          await executor.endTask();
          executor.dispose();
        }
      }
    },
  );
  it.each(["display", "same app", "peek", "region"] as const)(
    "tracks the original open across an intervening %s frame",
    async (kind) => {
      const executor = new CompanionExecutor({
        transport: { isClientConnected: true, sendJson: () => true },
      });
      const opened = {
        commandId: "open-1",
        kind: "app" as const,
        pid: 1234,
        windowId: 456,
        frameSeq: 2,
      };
      const initial = { ...frame, verification_cmd_id: opened.commandId };
      try {
        executor.onFrameMeta(initial);
        executor.onFramePaired(initial);
        executor.beginTask();
        expect(executor.isOpenCurrent(opened)).toBe(true);
        const auxiliary = kind === "peek" || kind === "region";
        executor.onFrameMeta({
          ...frame,
          seq: 3,
          frame_gen: 2,
          capture_window_id: 457,
          display_id: kind === "same app" ? 1 : 2,
          ...(kind === "peek"
            ? { peek_static: true }
            : kind === "region"
              ? { roi_native_1x: true }
              : {}),
        });
        expect.soft(executor.isOpenCurrent(opened)).toBe(auxiliary);
        await executor.endTask();
        executor.beginTask();
        executor.onFrameMeta({ ...frame, seq: 4 });
        expect(executor.isOpenCurrent(opened)).toBe(auxiliary);
      } finally {
        await executor.endTask();
        executor.dispose();
      }
    },
  );
  it("does not reuse a partial launch after the page or target window changes", () => {
    const executor = new CompanionExecutor({
      transport: { isClientConnected: true, sendJson: () => true },
    });
    const opened = {
      commandId: "open-1",
      pid: 1234,
      windowId: 456,
      frameSeq: 2,
      kind: "app" as const,
    };
    const page = { ...opened, kind: "url" as const };
    const verification = {
      ...frame,
      tile_budget_tier: "standard" as const,
      verification_cmd_id: opened.commandId,
    };
    try {
      executor.onFrameMeta(verification);
      executor.onFramePaired(verification);
      expect(executor.isOpenCurrent(opened)).toBe(true);
      expect(executor.isOpenCurrent(page)).toBe(true);
      const next = {
        ...frame,
        seq: 3,
        capture_monotonic_ms: 1400,
        verified_page_cmd_id: opened.commandId,
      };
      executor.onFrameMeta(next);
      executor.onFramePaired(next);
      expect(executor.isOpenCurrent(page)).toBe(true);
      executor.onFrameMeta({ ...frame, seq: 4, capture_monotonic_ms: 1500 });
      expect(executor.isOpenCurrent(page)).toBe(false);
      expect(executor.isOpenCurrent(opened)).toBe(true);
      executor.onFrameMeta({ ...next, seq: 5, capture_monotonic_ms: 1600 });
      expect(executor.isOpenCurrent(page)).toBe(false);
      executor.onFrameMeta({
        ...frame,
        seq: 6,
        capture_monotonic_ms: 1700,
        capture_window_id: 457,
      });
      expect(executor.isOpenCurrent(opened)).toBe(false);
      executor.onDisconnected();
      expect(executor.isOpenCurrent(opened)).toBe(false);
    } finally {
      executor.dispose();
    }
  });
  it("accepts an open-only command id on a standard window capture without a luma comparison", () => {
    const data = {
      ...frame,
      tile_budget_tier: "standard",
      verification_cmd_id: "open-1",
    };
    const validate = (d: unknown) =>
      validateCompanionMessage({
        type: "media.frame.meta",
        id: "1",
        seq: 1,
        ts: 1,
        data: d,
      });
    expect(() => validate(data)).not.toThrow();
    const continuation = { ...frame, verified_page_cmd_id: "open-1" };
    expect(() => validate(continuation)).not.toThrow();
    for (const bad of ["", 1, "x".repeat(257)]) {
      expect(() =>
        validate({ ...continuation, verified_page_cmd_id: bad }),
      ).toThrow();
    }
    for (const field of [
      "capture_window_id",
      "capture_pid",
      "capture_bundle_id",
      "tile_budget_tier",
    ]) {
      expect(() => validate({ ...data, [field]: undefined })).toThrow();
    }
  });
  it("normalizes all Windows Feishu aliases to one launch intent", () => {
    const keys = ["飞书", "Feishu", "Lark"].map((name) =>
      openCommandKey(parseLiveCommand(`open_app "${name}"`)!, "windows"),
    );
    expect(new Set(keys).size).toBe(1);
  });
  it("keeps exact launch evidence across a newer paired stream frame", async () => {
    expect((await attempt({ overtake: true })).result.ok).toBe(true);
    expect((await attempt({ overtake: true, pair: false })).result.ok).toBe(
      false,
    );
    const result = await attempt({
      overtake: true,
      raw: 'open_url "https://example.com/"',
      observed: { ...proof, open_verified: "url" },
    });
    expect(result.result.openProof?.frameSeq).toBe(2);
  });
  async function attempt({
    meta = frame,
    observed = proof,
    raw = 'open_app "Calculator"',
    direct = false,
    code = "ok",
    pair = true,
    settled = 2,
    windows = false,
    ordinary = false,
    overtake = false,
  }: {
    meta?: MediaFrameMetaData;
    observed?: Record<string, string>;
    raw?: string;
    direct?: boolean;
    code?: string;
    pair?: boolean;
    settled?: number | null;
    windows?: boolean;
    ordinary?: boolean;
    overtake?: boolean;
  } = {}) {
    const sent: string[] = [];
    const executor = new CompanionExecutor({
      hasCapability: (name) => name === "open_verified_v1",
      targetOs: windows ? "windows" : "macos",
      getMode: () => "drive",
      enableHostDirectOpen: direct,
      postOpenFreshMetaTimeoutMs: 5,
      receiptTimeoutMs: 50,
      staleContextFreshMetaTimeoutMs: 5,
      transport: {
        isClientConnected: true,
        sendJson(type, data) {
          if (type === "computer.commands") {
            const payload = data as ComputerCommandsData;
            sent.push(payload.cmds[0]!.line);
            queueMicrotask(() => {
              const verification: MediaFrameMetaData = {
                tile_budget_tier: "standard",
                ...(!ordinary ? { verification_cmd_id: payload.cmd_id } : {}),
                ...meta,
              };
              executor.onFrameMeta(verification);
              if (pair) executor.onFramePaired(verification);
              if (overtake) {
                const next = {
                  ...meta,
                  seq: 3,
                  capture_monotonic_ms: 1400,
                  verified_page_cmd_id: payload.cmd_id,
                };
                executor.onFrameMeta(next);
                executor.onFramePaired(next);
              }
              executor.onCommandResult({
                cmd_id: payload.cmd_id,
                ok: code === "ok",
                status: code === "ok" ? "succeeded" : "error",
                observed,
                error: code === "ok" ? undefined : code,
                ...(settled !== null
                  ? { post_state: { settled_frame_seq: settled } }
                  : {}),
              });
            });
          }
          return true;
        },
      },
    });
    executor.onFrameMeta({
      ...makeFrameMeta(),
      frontmost_bundle_id: "com.apple.Notes",
      frontmost_app: "Notes",
    });
    executor.beginTask();
    try {
      const result = await executor.execute(
        parseLiveCommand(raw)!,
        makeFrame(),
        new AbortController().signal,
      );
      return { sent, result };
    } finally {
      await executor.endTask();
      executor.dispose();
    }
  }
  it.each([
    { ordinary: true },
    { meta: { ...frame, verification_cmd_id: "other" } },
    { meta: { ...frame, seq: 3 } },
    { pair: false },
    { settled: null },
    { settled: 1 },
    { settled: 3 },
    { observed: {} },
    { meta: { ...frame, seq: 1 } },
    { meta: { ...frame, capture_window_id: 999 } },
    { meta: { ...frame, capture_pid: 444 } },
    { meta: { ...frame, frontmost_bundle_id: "com.apple.Notes" } },
    { observed: { ...proof, open: "com.apple.Notes" } },
    { observed: { ...proof, open_verified: "url" } },
    { meta: { ...frame, secure_input: true } },
    { code: "stale_context" },
    { code: "stale_lease_epoch" },
  ])("refuses mismatched, stale or unknown open evidence %o", async (opts) => {
    const { sent, result } = await attempt(opts);
    expect(sent).toHaveLength(1);
    expect(result.ok).toBe(false);
  });
  it("accepts a matching native proof and newer frame for an app alias", async () => {
    const { result } = await attempt({ raw: 'open_app "计算器"' });
    expect(result).toMatchObject({
      ok: true,
      openProof: { kind: "app", pid: 1234, windowId: 456, frameSeq: 2 },
    });
  });
  it.each([
    [true, "https://example.org"],
    [false, "https://example.org"],
    [true, "C:/Temp/WinApp.exe"],
    [true, "Folder/subdir"],
  ] as const)(
    "refuses a URL or Windows path in an app command before dispatch (%s, %s)",
    async (windows, target) => {
      const { sent, result } = await attempt({
        raw: 'open_app "' + target + '"',
        windows,
      });
      expect(sent).toHaveLength(0);
      expect(result.ok).toBe(false);
    },
  );
  it("accepts a verified Windows application frame on the same window", async () => {
    const id = "ApplicationFrameHost.exe";
    const { result } = await attempt({
      raw: 'open_app "calc.exe"',
      windows: true,
      observed: { ...proof, open: id },
      meta: { ...frame, frontmost_bundle_id: id, capture_bundle_id: id },
    });
    expect(result).toMatchObject({
      ok: true,
      openProof: { kind: "app", pid: 1234, windowId: 456, frameSeq: 2 },
    });
  });
  it("requires local page verification for a URL, even with a new browser frame", async () => {
    const browser = {
      ...frame,
      frontmost_app: "Safari",
      frontmost_bundle_id: "com.apple.Safari",
      capture_bundle_id: "com.apple.Safari",
    };
    const raw = 'open_url "https://example.com/A?x=B#one"';
    const bad = await attempt({ raw, meta: browser, observed: {} });
    expect(bad.result).toMatchObject({ ok: false, error: "effect_unknown" });
    const good = await attempt({
      raw,
      meta: browser,
      observed: { ...proof, open_verified: "url", open: "com.apple.Safari" },
    });
    expect(good.result).toMatchObject({ ok: true, openProof: { kind: "url" } });
    expect(JSON.stringify(good.result.openProof)).not.toContain("example.com");
  });
});

describe("background input confinement", () => {
  it.each(["on request", "after send"])(
    "closes a pending confirmation exactly once on abort %s",
    async (when) => {
      const ctrl = new AbortController();
      const events: string[] = [];
      const resolved = vi.fn();
      const executor = new CompanionExecutor({
        supportsCompanionConfirm: () => true,
        getMode: () => "drive",
        onConfirmRequested: () => {
          if (when === "on request") ctrl.abort();
        },
        onConfirmResolved: resolved,
        transport: {
          isClientConnected: true,
          sendJson(type) {
            events.push(type);
            if (type === "confirm.request") {
              ctrl.abort();
              queueMicrotask(() => {
                void executor.endTask();
              });
            }
            return true;
          },
        },
      });
      vi.spyOn(executor, "assessCommandSafetySync").mockReturnValue({
        rule: "rule3_always_confirm",
        outcome: "confirm",
        risk: 0.7,
        reason: "test",
      });
      executor.onFrameMeta(makeFrameMeta());
      executor.beginTask();
      try {
        expect(
          await executor.execute(
            parseLiveCommand("press right")!,
            makeFrame(),
            ctrl.signal,
          ),
        ).toMatchObject({ ok: false });
        expect(events.filter((e) => e === "confirm.request")).toHaveLength(
          when === "on request" ? 0 : 1,
        );
        expect(events).not.toContain("computer.commands");
        expect(resolved).toHaveBeenCalledExactlyOnceWith(
          expect.objectContaining({ approved: false, source: "cancel" }),
        );
        expect(executor.hasPendingConfirmation).toBe(false);
      } finally {
        await executor.endTask();
        executor.dispose();
      }
    },
  );
  const observed = {
    ...makeFrameMeta(),
    capture_pid: 1111,
    capture_bundle_id: "com.apple.Notes",
    capture_window_id: 812,
    frontmost_bundle_id: "com.apple.TextEdit",
    frontmost_app: "TextEdit",
  };
  const expected = {
    mode: "background",
    target_bundle_id: "com.apple.Notes",
    input_capture_pid: 1111,
    input_capture_window_id: 812,
    frame_seq: 1,
    frame_gen: 1,
    display_id: 1,
    lease_epoch: expect.any(Number),
  };
  function session({
    meta = observed,
    capable = true,
    confirm = false,
    change,
    code = "ok",
    windows = false,
  }: {
    meta?: MediaFrameMetaData;
    capable?: boolean;
    confirm?: boolean;
    change?: Partial<MediaFrameMetaData>;
    code?: string;
    windows?: boolean;
  } = {}) {
    const sent: ComputerCommandsData[] = [];
    const confirmations: ConfirmRequestData[] = [];
    const executor = new CompanionExecutor({
      getMode: () => "background",
      targetOs: windows ? "windows" : "macos",
      hasCapability: () => capable,
      supportsCompanionConfirm: () => true,
      staleContextFreshMetaTimeoutMs: 5,
      receiptTimeoutMs: 100,
      transport: {
        isClientConnected: true,
        sendJson(type, data) {
          if (type === "computer.commands") {
            const payload = data as ComputerCommandsData;
            sent.push(payload);
            queueMicrotask(() =>
              executor.onCommandResult({
                cmd_id: payload.cmd_id,
                ok: code === "ok",
                status: code === "ok" ? "succeeded" : "error",
                error: code === "ok" ? undefined : code,
              }),
            );
          }
          if (type === "confirm.request") {
            const req = data as ConfirmRequestData;
            confirmations.push(req);
            queueMicrotask(() => {
              if (change)
                executor.onFrameMeta({ ...observed, seq: 2, ...change });
              executor.onConfirmResponse({
                ...req,
                source: "tab",
                approved: true,
              });
            });
          }
          return true;
        },
      },
    });
    if (confirm)
      vi.spyOn(executor, "assessCommandSafetySync").mockReturnValue({
        rule: "rule3_always_confirm",
        outcome: "confirm",
        risk: 0.7,
        reason: "test_confirmation",
      });
    executor.onFrameMeta(meta);
    executor.beginTask();
    const dispatch = async (raw = 'type "demo"', frame = makeFrame()) => {
      try {
        return await executor.execute(
          parseLiveCommand(raw)!,
          frame,
          new AbortController().signal,
        );
      } finally {
        await executor.endTask();
        executor.dispose();
      }
    };
    return { sent, confirmations, dispatch, executor };
  }
  it.each(['type "demo"', "press right", "click 220 200"])(
    "uses the captured PID and window instead of frontmost for %s",
    async (raw) => {
      const { dispatch, sent } = session();
      expect(await dispatch(raw)).toMatchObject({ ok: true });
      expect(sent).toHaveLength(1);
      expect(sent[0]).toMatchObject(expected);
    },
  );
  it("uses one binding across confirmation, a newer frame and dispatch", async () => {
    const { dispatch, sent, confirmations } = session({
      confirm: true,
      change: {},
    });
    expect(await dispatch()).toMatchObject({ ok: true });
    expect(confirmations[0]).toMatchObject(expected);
    const grant = confirmations[0]!;
    expect(sent[0]).toMatchObject({
      ...expected,
      cmd_id: grant.cmd_id,
      check_id: grant.check_id,
      lease_epoch: grant.lease_epoch,
    });
    for (const [type, payload] of [
      ["confirm.request", grant],
      ["computer.commands", sent[0]!],
    ] as const) {
      const envelope = { type, id: "1", seq: 1, ts: 1, data: payload };
      expect(() => validateHostMessage(envelope)).not.toThrow();
      for (const field of [
        "input_capture_window_id",
        "input_capture_pid",
        "lease_epoch",
        "display_id",
        "target_bundle_id",
        "frame_seq",
        "frame_gen",
      ]) {
        expect(() =>
          validateHostMessage({
            ...envelope,
            data: { ...payload, [field]: undefined },
          }),
        ).toThrow();
      }
    }
  });
  it.each([
    { display_id: 2 },
    { capture_pid: 1122 },
    { capture_window_id: 813 },
    { capture_bundle_id: "com.apple.TextEdit" },
    { frame_gen: 2 },
    { secure_input: true },
  ])("invalidates confirmation on %o", async (change) => {
    const { dispatch, sent } = session({ confirm: true, change });
    expect(await dispatch()).toMatchObject({ ok: false });
    expect(sent).toEqual([]);
  });
  it.each([
    { capable: false },
    { windows: true },
    { meta: { ...observed, capture_pid: undefined } },
    { meta: { ...observed, capture_window_id: undefined } },
    { meta: { ...observed, capture_bundle_id: "" } },
    { meta: { ...observed, capture_bundle_id: "com.apple.keychainaccess" } },
  ])("blocks missing, protected or unsupported targets %o", async (opts) => {
    const { dispatch, sent } = session(opts);
    expect(await dispatch()).toMatchObject({ ok: false });
    expect(sent).toEqual([]);
  });
  it.each(["stale_context", "stale_lease_epoch", "stale_display_frame"])(
    "never rebinds a rejected %s action",
    async (code) => {
      const { dispatch, sent } = session({ code });
      expect(await dispatch()).toMatchObject({ ok: false });
      expect(sent).toHaveLength(1);
    },
  );
  it.each([
    "hold_key a 300",
    'open_app "Notes"',
    "press cmd+v",
    "mouse_down 220 200",
    "mouse_up 220 200",
  ])("does not downgrade %s to foreground input", async (raw) => {
    const { dispatch, sent } = session();
    expect(await dispatch(raw)).toMatchObject({ ok: false });
    expect(sent).toHaveLength(0);
  });
  it("does not bind the same captured frame after a window change and return", async () => {
    const { dispatch, executor, sent } = session();
    executor.onFrameMeta({ ...observed, seq: 2, capture_window_id: 813 });
    executor.onFrameMeta({ ...observed, seq: 3 });
    expect(await dispatch()).toMatchObject({ ok: false });
    expect(sent).toEqual([]);
  });
});

describe("CompanionExecutor lease heartbeat & late-receipt input settlement (spec §21.1)", () => {
  it.each([
    "click 420 310",
    "hold_key space 100",
    "key_down space",
    "mouse_down 420 310",
  ])(
    "does not send %s when its lease expires during the input barrier",
    async (raw) => {
      let now = 1000;
      const leaseManager = new DesktopActuatorLeaseManager({
        now: () => now,
        wallClockNow: () => now,
        enableExpiryTimer: false,
      });
      const sent: string[] = [];
      const executor = new CompanionExecutor({
        transport: {
          isClientConnected: true,
          sendJson(type) {
            sent.push(type);
            return true;
          },
        },
        getMode: () => "drive",
        getSessionId: () => "lease-test",
        leaseManager,
        clock: () => now,
        onBeforePhysicalInput: async () => {
          const lease = leaseManager.currentSnapshot()!;
          now += lease.ttlMs + 1;
          return { allowed: true };
        },
      });
      executor.onFrameMeta(makeFrameMeta());
      executor.beginTask();
      try {
        const result = await executor.execute(
          parseLiveCommand(raw)!,
          makeFrame(),
          new AbortController().signal,
        );
        expect(result).toMatchObject({ ok: false, error: "lease_preempted" });
        expect(sent).not.toContain("computer.commands");
        expect(executor.hasUnsettledInput("lease-test")).toBe(false);
        expect(executor.hasActiveHeldInput).toBe(false);
      } finally {
        await executor.endTask();
      }
      expect(sent).not.toContain("computer.commands");
    },
  );

  it("settles mid-flight aborted command via late onCommandResult so a 2nd task acquires the lease without lease_preempted", async () => {
    let clockMs = 5_000;
    const leaseManager = new DesktopActuatorLeaseManager({
      defaultTtlMs: 30_000,
      now: () => clockMs,
      wallClockNow: () => clockMs,
      enableExpiryTimer: false,
    });

    const dispatched: ComputerCommandsData[] = [];
    const leaseNotices: SessionLeaseData[] = [];
    const executorRef: { current?: CompanionExecutor } = {};

    const transport = {
      isClientConnected: true,
      sendJson<TData extends object>(type: string, data: TData): boolean {
        if (type === "session.lease") {
          leaseNotices.push(data as unknown as SessionLeaseData);
        } else if (type === "computer.commands") {
          const payload = data as unknown as ComputerCommandsData;
          dispatched.push(payload);
          const firstVerb = payload.cmds[0]?.verb;
          // Auto-ack Task 2's click (and any release all if sent), but hold Task 1's click until after abort!
          if (dispatched.length > 1 || firstVerb === "release") {
            queueMicrotask(() => {
              executorRef.current!.onCommandResult({
                cmd_id: payload.cmd_id,
                ok: true,
                status: "succeeded",
                code: "ok",
              });
            });
          }
        }
        return true;
      },
    };

    const executor = new CompanionExecutor({
      transport,
      getMode: () => "drive",
      getSessionId: () => "sess-late-receipt",
      leaseManager,
      clock: () => clockMs,
    });
    executorRef.current = executor;
    executor.onFrameMeta(makeFrameMeta(1, clockMs));

    const clickCmd = parseLiveCommand("click 420 310")!;
    const frame = makeFrame(1, clockMs);

    // Task 1: dispatch click and abort mid-flight BEFORE companion receipt arrives.
    executor.beginTask();
    const ac1 = new AbortController();
    const exec1Promise = executor.execute(clickCmd, frame, ac1.signal);
    await Promise.resolve();
    expect(dispatched).toHaveLength(1);
    const abortedCmdId = dispatched[0]!.cmd_id;
    expect(executor.hasUnsettledInput("sess-late-receipt")).toBe(true);

    ac1.abort();
    const res1 = await exec1Promise;
    expect(res1.ok).toBe(false);
    expect(res1.error).toBe("aborted");
    // Reservation stays tracked while awaiting companion settlement.
    expect(executor.hasUnsettledInput("sess-late-receipt")).toBe(true);

    // Companion delivers late settled receipt for the aborted cmd_id before endTask().
    expect(
      executor.onCommandResult({
        cmd_id: abortedCmdId,
        ok: false,
        status: "skipped",
        code: "cancelled",
        error: "cancelled",
      }),
    ).toBe(true);
    expect(executor.hasUnsettledInput("sess-late-receipt")).toBe(false);
    await executor.endTask();

    // Task 2: uses stable leaseId `live-skydive-sess-late-receipt` and must acquire & execute cleanly.
    clockMs += 100;
    executor.beginTask();
    const res2 = await executor.execute(
      clickCmd,
      frame,
      new AbortController().signal,
    );
    expect(res2.ok).toBe(true);
    expect(res2.error).toBeUndefined();
    // Acquire #1 (lock_display: true), EndTask #1 (lock_display: false), Acquire #2 (lock_display: true)
    expect(leaseNotices).toHaveLength(3);
    expect(leaseNotices[0]?.lease_id).toBe("live-skydive-sess-late-receipt");
    expect(leaseNotices[1]?.lock_display).toBe(false);
    expect(leaseNotices[2]?.lease_id).toBe("live-skydive-sess-late-receipt");
    await executor.endTask();
    executor.dispose();
  });

  it("settles mid-flight aborted command via endTask() -> releaseAll() receipt when late receipt never arrives", async () => {
    let clockMs = 10_000;
    const leaseManager = new DesktopActuatorLeaseManager({
      defaultTtlMs: 30_000,
      now: () => clockMs,
      wallClockNow: () => clockMs,
      enableExpiryTimer: false,
    });

    const dispatched: ComputerCommandsData[] = [];
    const executorRef: { current?: CompanionExecutor } = {};

    const transport = {
      isClientConnected: true,
      sendJson<TData extends object>(type: string, data: TData): boolean {
        if (type === "computer.commands") {
          const payload = data as unknown as ComputerCommandsData;
          dispatched.push(payload);
          const isFirstAbortedClick = dispatched.length === 1;
          // Drop receipt for the 1st aborted click completely; reply ok to `release all` and Task 2's click!
          if (!isFirstAbortedClick) {
            queueMicrotask(() => {
              executorRef.current!.onCommandResult({
                cmd_id: payload.cmd_id,
                ok: true,
                status: "succeeded",
                code: "ok",
              });
            });
          }
        }
        return true;
      },
    };

    const executor = new CompanionExecutor({
      transport,
      getMode: () => "drive",
      getSessionId: () => "sess-release-all",
      leaseManager,
      clock: () => clockMs,
    });
    executorRef.current = executor;
    executor.onFrameMeta(makeFrameMeta(1, clockMs));

    const clickCmd = parseLiveCommand("click 500 320")!;
    const frame = makeFrame(1, clockMs);

    // Task 1: plain click (neither `#mouseHeld` nor `#anyHeldDuringTask` was set prior to abort).
    executor.beginTask();
    const ac1 = new AbortController();
    const p1 = executor.execute(clickCmd, frame, ac1.signal);
    await Promise.resolve();
    expect(executor.hasUnsettledInput("sess-release-all")).toBe(true);

    ac1.abort();
    const r1 = await p1;
    expect(r1.ok).toBe(false);
    expect(r1.error).toBe("aborted");
    expect(executor.hasUnsettledInput("sess-release-all")).toBe(true);

    // `endTask()` detects `hasUnsettledInput("sess-release-all")`, sends `release all`, awaits receipt, and settles reservations!
    await executor.endTask();
    expect(
      dispatched.some(
        (d) =>
          d.cmds.length === 1 &&
          d.cmds[0]?.verb === "release" &&
          d.cmds[0]?.line === "release all",
      ),
    ).toBe(true);
    expect(executor.hasUnsettledInput("sess-release-all")).toBe(false);

    // Task 2: acquires lease cleanly without `LEASE_HELD_BY_OTHER` / `lease_preempted`.
    clockMs += 50;
    executor.beginTask();
    const r2 = await executor.execute(
      clickCmd,
      frame,
      new AbortController().signal,
    );
    expect(r2.ok).toBe(true);
    expect(r2.error).toBeUndefined();
    await executor.endTask();
    executor.dispose();
  });

  it.each([true, false])(
    "settles unknown input only with a confirmed native cleanup after takeover (confirmed=%s)",
    async (allowCleanup) => {
      const sent: ComputerCommandsData[] = [];
      const executor = new CompanionExecutor({
        transport: {
          isClientConnected: true,
          sendJson(type, data) {
            if (type !== "computer.commands") return true;
            const packet = data as ComputerCommandsData;
            sent.push(packet);
            // macOS ComputerCommandsPayload.isHeldInputCleanup forbids
            // capture provenance on the standalone release packet.
            const release = packet.cmds[0]?.verb === "release";
            const clean =
              release &&
              packet.cmds.length === 1 &&
              packet.input_capture_monotonic_ms === undefined &&
              packet.input_capture_ntp_ms === undefined &&
              packet.input_capture_pid === undefined &&
              packet.check_id === undefined &&
              !packet.stream_updates?.length;
            const ok = release ? clean && allowCleanup : sent.length > 1;
            queueMicrotask(() =>
              executor.onCommandResult({
                cmd_id: packet.cmd_id,
                ok,
                status: ok ? "succeeded" : "error",
                code: ok
                  ? "ok"
                  : release
                    ? "stale_lease_epoch"
                    : "effect_unknown",
              }),
            );
            return true;
          },
        },
        getMode: () => "drive",
        getSessionId: () => "test-takeover",
        getCoordinateSpace: () => "norm1000",
      });
      try {
        const now = Date.now();
        executor.onFrameMeta({ ...makeFrameMeta(1, now), capture_ntp_ms: now });
        const execute = (raw: string) =>
          executor.execute(
            parseLiveCommand(raw)!,
            makeFrame(1, now),
            new AbortController().signal,
          );
        executor.beginTask();
        expect(await execute('type "draft"')).toMatchObject({
          ok: false,
          error: "effect_unknown",
        });
        expect(executor.hasUnsettledInput()).toBe(true);
        executor.onInputNack({
          reason: "user_takeover",
          scope: "pointer",
          held_released: [],
        });
        await executor.endTask();
        expect(executor.hasUnsettledInput()).toBe(!allowCleanup);
        executor.beginTask();
        const next = await execute("scroll 500 500 0 -5");
        expect(next.ok).toBe(allowCleanup);
        if (!allowCleanup) expect(next.error).toBe("lease_preempted");
        expect(sent.map((p) => p.cmds[0]?.verb)).toEqual(
          allowCleanup ? ["type", "release", "scroll"] : ["type", "release"],
        );
        expect(sent[0]?.input_capture_monotonic_ms).toBe(now);
        expect(sent[1]?.input_capture_monotonic_ms).toBeUndefined();
        expect(sent[1]?.input_capture_ntp_ms).toBeUndefined();
        await executor.endTask();
      } finally {
        executor.dispose();
      }
    },
  );
  it("auto-heartbeats across a multi-step task running past leaseTtlMs without lease_preempted", async () => {
    vi.useFakeTimers();
    try {
      let clockMs = 1_000;
      const leaseTtlMs = 2_000;
      const leaseManager = new DesktopActuatorLeaseManager({
        defaultTtlMs: leaseTtlMs,
        now: () => clockMs,
        wallClockNow: () => clockMs,
        enableExpiryTimer: false,
      });
      const heartbeatSpy = vi.spyOn(leaseManager, "heartbeat");

      const leaseMessages: SessionLeaseData[] = [];
      const commandEpochs: Array<number | undefined> = [];
      const executorRef: { current?: CompanionExecutor } = {};

      const transport = {
        isClientConnected: true,
        sendJson<TData extends object>(type: string, data: TData): boolean {
          if (type === "session.lease") {
            leaseMessages.push(data as unknown as SessionLeaseData);
          } else if (type === "computer.commands") {
            const payload = data as unknown as ComputerCommandsData;
            commandEpochs.push(payload.lease_epoch);
            queueMicrotask(() => {
              executorRef.current!.onCommandResult({
                cmd_id: payload.cmd_id,
                ok: true,
                status: "succeeded",
                code: "ok",
              });
            });
          }
          return true;
        },
      };

      const executor = new CompanionExecutor({
        transport,
        getMode: () => "drive",
        getSessionId: () => "sess-heartbeat",
        leaseManager,
        leaseTtlMs,
        clock: () => clockMs,
      });
      executorRef.current = executor;
      executor.onFrameMeta(makeFrameMeta(1, clockMs));

      const clickCmd = parseLiveCommand("click 320 240")!;
      const frame = makeFrame(1, clockMs);

      executor.beginTask();

      // Step 1 at t = 1_000 ms (acquires epoch 1, expires at 3_000 ms).
      const step1 = await executor.execute(
        clickCmd,
        frame,
        new AbortController().signal,
      );
      expect(step1.ok).toBe(true);

      // Advance 1_400 ms (remaining TTL = 600 ms < 40% of 2_000 ms = 800 ms) -> Step 2 heartbeats & re-sends session.lease!
      clockMs += 1_400;
      const step2 = await executor.execute(
        clickCmd,
        frame,
        new AbortController().signal,
      );
      expect(step2.ok).toBe(true);
      expect(heartbeatSpy.mock.calls.length).toBeGreaterThanOrEqual(1);

      // Also advance real/fake interval timer across another 2_200 ms (total elapsed 3_600 ms > 2_000 ms TTL) with zero GUI calls during Slow-gear reflection.
      clockMs += 1_100;
      await vi.advanceTimersByTimeAsync(1_100);
      clockMs += 1_100;
      await vi.advanceTimersByTimeAsync(1_100);

      // Step 3 at t = 4_600 ms (3.6 s after initial 2.0 s lease was acquired!) still holds epoch 1 and succeeds!
      const step3 = await executor.execute(
        clickCmd,
        frame,
        new AbortController().signal,
      );
      expect(step3.ok).toBe(true);
      expect(commandEpochs).toEqual([1, 1, 1]);
      expect(leaseMessages.length).toBeGreaterThanOrEqual(2);
      expect(leaseMessages.every((m) => m.epoch === 1)).toBe(true);
      expect(
        leaseMessages[leaseMessages.length - 1]!.expires_at_ms,
      ).toBeGreaterThan(leaseMessages[0]!.expires_at_ms);

      await executor.endTask();
      executor.dispose();
    } finally {
      vi.useRealTimers();
    }
  });

  it("keeps unsettled input reservations pinned across crash disconnect + endTask() until createInputRecoveryConfirm() runs (R1-1)", async () => {
    const clockMs = 20_000;
    const leaseManager = new DesktopActuatorLeaseManager({
      defaultTtlMs: 30_000,
      now: () => clockMs,
      wallClockNow: () => clockMs,
      enableExpiryTimer: false,
    });

    let connected = true;
    const transport = {
      get isClientConnected(): boolean {
        return connected;
      },
      sendJson(): boolean {
        // Simulate companion accepting the wire write and then crashing before emitting any receipt.
        return connected;
      },
    };

    const executor = new CompanionExecutor({
      transport,
      getMode: () => "drive",
      getSessionId: () => "sess-crash-barrier",
      leaseManager,
      clock: () => clockMs,
    });
    executor.onFrameMeta(makeFrameMeta(1, clockMs));

    executor.beginTask();
    const execPromise = executor.execute(
      parseLiveCommand("drag 200 200 500 400")!,
      makeFrame(1, clockMs),
      new AbortController().signal,
    );
    await Promise.resolve();
    expect(executor.hasUnsettledInput("sess-crash-barrier")).toBe(true);

    // Companion crashes: socket disconnects before any command result arrives.
    connected = false;
    executor.onDisconnected();
    const res = await execPromise;
    expect(res.ok).toBe(false);
    expect(res.error).toBe("companion_disconnected");

    // `endTask()` -> `releaseAll()` while disconnected MUST NOT unpin unsettled inputs prematurely!
    await executor.endTask();
    expect(executor.hasUnsettledInput("sess-crash-barrier")).toBe(true);

    // Another actuator owner (or different session) is blocked by the unsettled input reservation barrier.
    const blockedOther = leaseManager.acquire({
      owner: "computer-daemon",
      leaseId: "other-actuator-owner",
      preempt: true,
    });
    expect(blockedOther).toMatchObject({
      ok: false,
      code: "LEASE_HELD_BY_OTHER",
    });

    // Only after the host's process-exit + `--verify-input-idle` check confirms recovery does the barrier lift.
    const confirmRecovery =
      executor.createInputRecoveryConfirm("sess-crash-barrier");
    expect(confirmRecovery).toBeDefined();
    expect(confirmRecovery!()).toBe(true);
    expect(executor.hasUnsettledInput("sess-crash-barrier")).toBe(false);

    const allowedAfterRecovery = leaseManager.acquire({
      owner: "computer-daemon",
      leaseId: "other-actuator-owner",
    });
    expect(allowedAfterRecovery.ok).toBe(true);
    executor.dispose();
  });

  it("absorbs a single redundant press Enter immediately after type ending in '=' on Calculator while allowing follow-up arithmetic", async () => {
    let clockMs = 1_000;
    const sentPayloads: ComputerCommandsData[] = [];
    const executorRef: { current?: CompanionExecutor } = {};
    const transport = {
      isClientConnected: true,
      sendJson<T extends object>(type: string, data: T): boolean {
        if (type === "computer.commands") {
          const payload = data as unknown as ComputerCommandsData;
          sentPayloads.push(payload);
          queueMicrotask(() => {
            executorRef.current?.onCommandResult({
              cmd_id: payload.cmd_id,
              ok: true,
              status: "succeeded",
              code: "ok",
              lease_epoch: payload.lease_epoch,
            });
          });
        }
        return true;
      },
    };
    const executor = new CompanionExecutor({
      transport,
      clock: () => clockMs,
    });
    executorRef.current = executor;
    executor.onFrameMeta({
      ...makeFrameMeta(1, clockMs),
      frontmost_bundle_id: "com.apple.calculator",
      frontmost_app: "Calculator",
    });

    executor.beginTask();
    const signal = new AbortController().signal;
    const frame = makeFrame(1, clockMs);

    // 1. `type "18*18="` dispatches to Calculator and marks trailing '=' evaluated.
    const r1 = await executor.execute(
      parseLiveCommand('type "18*18="')!,
      frame,
      signal,
    );
    expect(r1.ok).toBe(true);
    expect(sentPayloads).toHaveLength(1);

    // 2. Habitual `press Enter` on the immediately following turn is absorbed idempotently (324 stays 324, not 5832!).
    clockMs += 500;
    const r2 = await executor.execute(
      parseLiveCommand("press Enter")!,
      frame,
      signal,
    );
    expect(r2.ok).toBe(true);
    expect(sentPayloads).toHaveLength(1);

    // 3. Follow-up `type "+1"` (without '=') followed by `press Enter` dispatches BOTH commands cleanly (324 + 1 = 325).
    clockMs += 500;
    await executor.execute(parseLiveCommand('type "+1"')!, frame, signal);
    expect(sentPayloads).toHaveLength(2);
    await executor.execute(parseLiveCommand("press Enter")!, frame, signal);
    expect(sentPayloads).toHaveLength(3);

    await executor.endTask();
    executor.dispose();
  });

  it("omits capture timestamps on releaseAll() so macOS isHeldInputCleanup recovers after effect_unknown without stale_lease_epoch or lease_preempted (WHI-1993)", async () => {
    let clockMs = 20_000;
    const leaseManager = new DesktopActuatorLeaseManager({
      defaultTtlMs: 30_000,
      now: () => clockMs,
      wallClockNow: () => clockMs,
      enableExpiryTimer: false,
    });

    const dispatched: ComputerCommandsData[] = [];
    const executorRef: { current?: CompanionExecutor } = {};
    let activeCompanionLeaseEpoch: number | undefined;
    let activeCompanionLeaseExpiresMs = 0;

    // Mirror macOS `PrivacyAndFence.swift:isHeldInputCleanup` + `SkydiveCoordinator.swift:actuatorLease.failure`
    const isMacHeldInputCleanup = (p: ComputerCommandsData): boolean =>
      (p.mode === "drive" || p.mode === "background") &&
      p.cmd_id.length > 0 &&
      p.check_id === undefined &&
      p.input_capture_pid === undefined &&
      p.input_capture_monotonic_ms === undefined &&
      p.input_capture_ntp_ms === undefined &&
      p.sleep_mode === undefined &&
      (p.stream_updates === undefined || p.stream_updates.length === 0) &&
      p.cmds.length === 1 &&
      p.cmds[0]?.line === "release all" &&
      p.cmds[0]?.verb === "release" &&
      p.cmds[0]?.args.length === 1 &&
      p.cmds[0]?.args[0] === "all";

    const transport = {
      isClientConnected: true,
      sendJson<TData extends object>(type: string, data: TData): boolean {
        if (type === "session.lease") {
          const lease = data as unknown as {
            epoch: number;
            expires_at_ms: number;
          };
          activeCompanionLeaseEpoch = lease.epoch;
          activeCompanionLeaseExpiresMs = lease.expires_at_ms;
          return true;
        }
        if (type === "computer.commands") {
          const payload = data as unknown as ComputerCommandsData;
          dispatched.push(payload);
          const isFirstDrag = dispatched.length === 1;
          queueMicrotask(() => {
            if (isFirstDrag) {
              // Simulate Canary live-63: drag returns `effect_unknown` leaving input unsettled.
              executorRef.current!.onCommandResult({
                cmd_id: payload.cmd_id,
                ok: false,
                status: "error",
                code: "effect_unknown",
                error: "effect_unknown",
              });
              return;
            }
            if (isMacHeldInputCleanup(payload)) {
              // Matches macOS `isHeldInputCleanup`: succeeds without requiring an active lease!
              executorRef.current!.onCommandResult({
                cmd_id: payload.cmd_id,
                ok: true,
                status: "succeeded",
                code: "ok",
              });
              return;
            }
            const leaseValid =
              activeCompanionLeaseEpoch !== undefined &&
              activeCompanionLeaseExpiresMs > clockMs &&
              payload.lease_epoch === activeCompanionLeaseEpoch;
            if (!leaseValid) {
              executorRef.current!.onCommandResult({
                cmd_id: payload.cmd_id,
                ok: false,
                status: "skipped",
                code: "stale_lease_epoch",
                error: "stale_lease_epoch",
              });
              return;
            }
            executorRef.current!.onCommandResult({
              cmd_id: payload.cmd_id,
              ok: true,
              status: "succeeded",
              code: "ok",
              lease_epoch: payload.lease_epoch,
            });
          });
        }
        return true;
      },
    };

    const executor = new CompanionExecutor({
      transport,
      getMode: () => "drive",
      getSessionId: () => "sess-whi-1993",
      leaseManager,
      clock: () => clockMs,
    });
    executorRef.current = executor;
    executor.onFrameMeta(makeFrameMeta(1, clockMs));

    const dragCmd = parseLiveCommand("drag 500 50 0 50")!;
    const frame = makeFrame(1, clockMs);

    // Task 1: drag returns `effect_unknown`, then companion lease expires before `releaseAll()`.
    executor.beginTask();
    const r1 = await executor.execute(
      dragCmd,
      frame,
      new AbortController().signal,
    );
    expect(r1.ok).toBe(false);
    expect(r1.error).toBe("effect_unknown");
    expect(executor.hasUnsettledInput("sess-whi-1993")).toBe(true);

    // Simulate lease expiry / revocation (e.g. user_takeover or task boundary) before `releaseAll()`.
    activeCompanionLeaseEpoch = undefined;
    activeCompanionLeaseExpiresMs = 0;

    await executor.releaseAll();
    await executor.endTask();

    const releasePayloads = dispatched.filter(
      (p) => p.cmds.length === 1 && p.cmds[0]?.line === "release all",
    );
    expect(releasePayloads).toHaveLength(1);
    expect(releasePayloads[0]?.input_capture_monotonic_ms).toBeUndefined();
    expect(releasePayloads[0]?.input_capture_ntp_ms).toBeUndefined();
    expect(executor.hasUnsettledInput("sess-whi-1993")).toBe(false);

    // Task 2: MUST acquire a fresh lease cleanly without permanent `lease_preempted`!
    clockMs += 50;
    executor.beginTask();
    const r2 = await executor.execute(
      parseLiveCommand("click 400 300")!,
      frame,
      new AbortController().signal,
    );
    expect(r2.ok).toBe(true);
    expect(r2.error).toBeUndefined();

    await executor.endTask();
    executor.dispose();
  });
});
