import jpeg from "jpeg-js";
import { describe, expect, it } from "vitest";
import {
  BINARY_KIND_JPEG,
  type HostToCompanionMessage,
} from "../protocol/types.js";
import { createInMemoryCompanionTransportPair } from "../transport/companion-transport.js";
import { LiveSkydiveHost } from "./host.js";

const rect = [0, 0, 320, 180] as const;
const images = [0, 1, 2, 3].map((i) => {
  const data = Buffer.alloc(320 * 180 * 4, i === 3 ? 230 : 60);
  for (let y = 90; y < 110; y++)
    data.fill(220, (320 * y + 30 + i * 24) * 4, (320 * y + 48 + i * 24) * 4);
  return jpeg.encode({ data, width: 320, height: 180 }, 80).data;
});
const goal = "玩游戏，跳起来躲避敌人";
async function run(
  scenario: string,
  lines = "hold_key d 60 control=motion\nhold_key w 80\n",
  task = goal,
) {
  const { hostTransport, createCompanionClient } =
    createInMemoryCompanionTransportPair();
  const edges: string[] = [];
  const lookups: number[] = [];
  const when: number[] = [];
  const prompts: string[] = [];
  const host = new LiveSkydiveHost({
    transport: hostTransport,
    dbPath: ":memory:",
    storagePath: ":memory:",
    targetOs: "macos",
    settings: { mode: "drive", coordinateSpace: "norm1000" },
    enableHostDirectOpen: false,
    enableLocalScreenCaptureFallback: false,
    params: {
      postActionSettleMs: 1,
      postActionFreshTimeoutMs: scenario === "paced" ? 400 : 100,
    },
    liveModel: {
      async *streamFast(messages) {
        prompts.push(JSON.stringify(messages.at(-1)).split("data:image")[0]!);
        yield prompts.length === 1 ? lines : 'done "end"\n';
      },
      async completeSlow() {
        return {
          elapsedMs: 1,
          content: '{"goal_met":true,"keep_running":false}',
        };
      },
      async prefill() {},
      async detectMaxModelLen() {
        return 131072;
      },
    },
  });
  await host.start();
  const bundle = "test.play";
  const client = createCompanionClient();
  const publish = (seq: number) => {
    client.sendEnvelope("media.frame.meta", {
      seq,
      frame_gen: 1,
      display_id: 1,
      width: 320,
      height: 180,
      scale: 1,
      active_display_rect: rect,
      displays: [{ display_id: 1, rect, scale: 1, is_active: true }],
      frontmost_bundle_id: bundle,
      frontmost_app: "Practice",
      capture_bundle_id: bundle,
      capture_pid: scenario === "switch" && seq === 2 ? 9 : 7,
      ...(scenario === "native" || scenario === "late"
        ? {
            capture_monotonic_ms:
              seq === 2 && scenario === "late" ? 149 : seq * 100,
          }
        : {}),
      cursor: { x: 0, y: 0 },
    });
    client.sendBinary(
      BINARY_KIND_JPEG,
      Date.now(),
      seq,
      images[scenario === "scene" && seq === 2 ? 3 : (seq - 1) % 3]!,
    );
  };
  try {
    client.on("message", (m: HostToCompanionMessage) => {
      if (m.type === "computer.inspect.request" && m.data.ax_frame_seq) {
        const seq = m.data.ax_frame_seq;
        lookups.push(seq);
        if (scenario === "missing") return;
        if (scenario === "retire") {
          for (let i = 3; i <= 12; i++) publish(i);
        }
        client.sendEnvelope("ax.elements", {
          request_id: m.data.request_id,
          table_id: "view" + seq,
          frame_seq: seq,
          target_bundle_id: bundle,
          target_pid: 7,
          truncated: scenario === "partial",
          scan: {
            id: seq,
            generation: 0,
            revision: seq,
            started_ms: 100 * seq + 1,
            finished_ms: 100 * seq + 2,
          },
          elements: [
            {
              n: 1,
              role: "AXWindow",
              name: "Practice",
              actions: [],
              bounds: rect,
              window_id: 1,
            },
            {
              n: 2,
              role: scenario === "modal" ? "AXSheet" : "AXGroup",
              name: "view",
              actions: [],
              bounds: rect,
              window_id: 1,
              is_focused_editable: scenario === "editing",
            },
          ],
        });
      }
      if (m.type !== "computer.commands") return;
      const line = m.data.cmds[0]!.line;
      edges.push(line);
      when.push(performance.now());
      queueMicrotask(() => {
        if (line === "hold w" && scenario === "nack") {
          client.sendEnvelope("computer.command.results", {
            cmd_id: m.data.cmd_id,
            ok: false,
            code: "stale_lease_epoch",
            error: "stale_lease_epoch",
          });
          return;
        }
        client.sendEnvelope("computer.command.results", {
          cmd_id: m.data.cmd_id,
          ok: true,
          code: "ok",
          status: "succeeded",
          ...(line === "release d" &&
          ["native", "late", "no-clock"].includes(scenario)
            ? { completed_monotonic_ms: 150 }
            : {}),
        });
        if (
          line.startsWith("release ") &&
          edges.length === 2 &&
          scenario !== "stale"
        )
          setTimeout(
            () => {
              if (scenario === "amend") host.loop.amendActiveTask("停止移动");
              if (scenario === "stop") void host.loop.stop("user_stop");
              publish(2);
            },
            scenario === "paced" ? 145 : 10,
          );
        if (line.startsWith("release ") && edges.length === 4)
          setTimeout(() => publish(3), 10);
      });
    });
    client.connect();
    client.sendEnvelope("auth", {
      token: host.authToken,
      protocol_version: 1,
      protocol_minor: 1,
      app_version: "1.0-test",
      pid: 7070,
      capabilities: [
        "protocol.v1.1",
        "lease.actuator_epoch",
        "ax_revision_v1",
        "ax_on_demand_v1",
      ],
    });
    client.sendEnvelope("permissions.status", {
      microphone: "granted",
      screen_recording: "granted",
      accessibility: "granted",
      relaunch_required: false,
    });
    host.setBeforePhysicalInputHook(async ({ summary }) => {
      if (summary === "hold w") {
        if (scenario === "denied")
          return { allowed: false, reason: "foreground_lease_denied" };
        if (scenario === "interrupt")
          host.loop.pushLive({ speech: "停止移动" });
        if (scenario === "rebind") publish(3);
      }
      return { allowed: true };
    });
    if (scenario === "idle") {
      for (let i = 1; i <= 30; i++) publish(i);
    } else publish(1);
    await new Promise((resolve) => setImmediate(resolve));
    await host.loop.submitTask(task);
    return {
      edges: edges.filter((line) => line !== "release all"),
      when,
      prompts,
      lookups,
      observations: host.metrics.snapshot().observations,
    };
  } finally {
    await host.stop("shutdown");
  }
}

describe("guarded movement on a peer with on-demand AX", () => {
  it("executes only the requested two short holds in one model turn", async () => {
    const { edges, when, prompts } = await run("clean");
    expect(edges).toEqual(["hold d", "release d", "hold w", "release w"]);
    expect(when[2]! - when[1]!).toBeLessThan(260);
    expect(prompts[0]).toContain("perpendicular");
    expect(prompts[0]).toContain("control=motion");
    expect(prompts[1]).toContain("hold_key w 80");
    expect(prompts[1]).toContain("d=60 w=80");
    expect(prompts[1]).not.toMatch(/perpendicular|50-300ms|Prefer short holds/);
  });
  it("allows a capture one 7 fps interval after release", async () => {
    const { edges } = await run("paced");
    expect(edges).toEqual(["hold d", "release d", "hold w", "release w"]);
  });
  it("accepts a capture after the native release boundary", async () => {
    expect((await run("native")).edges).toEqual([
      "hold d",
      "release d",
      "hold w",
      "release w",
    ]);
  });
  it("caps the transition at two actions", async () => {
    const { edges } = await run(
      "clean",
      "hold_key d 60 control=motion\nhold_key w 80\nhold_key w 60\n",
    );
    expect(edges).toEqual(["hold d", "release d", "hold w", "release w"]);
  });
  it("never retries a jump on lease refusal", async () => {
    expect((await run("nack")).edges).toEqual([
      "hold d",
      "release d",
      "hold w",
    ]);
  });
  it.each([
    "stale",
    "late",
    "no-clock",
    "scene",
    "missing",
    "modal",
    "partial",
    "editing",
    "switch",
    "stop",
    "amend",
    "interrupt",
    "denied",
    "rebind",
  ])("drops the jump on %s", async (scenario) => {
    expect((await run(scenario)).edges).toEqual(["hold d", "release d"]);
  });
  it.each([
    "hold_key a 100",
    "hold_key w 500",
    "press w",
    "hold_key up 90",
    "hold_key d+w 90",
  ])("keeps the one-action cap for %s", async (tail) => {
    expect(
      (await run("clean", "hold_key d 60 control=motion\n" + tail + "\n"))
        .edges,
    ).toEqual(["hold d", "release d"]);
  });
});

it.each([
  ["用方向键控制小车沿轨道前进", "up", "left"],
  ["Steer the marker along the course", "d", "s"],
  ["Use WASD to follow the moving target", "s", "a"],
  ["操纵光标绕开障碍", "left", "down"],
  ["Termina el recorrido", "d", "w"],
  ["按照这个样子完成", "d", "w"],
])("preserves a model-specified turn for %s", async (task, a, b) => {
  const trace = await run(
    "clean",
    `hold_key ${a} 80 control=motion\nhold_key ${b} 100\n`,
    task,
  );
  expect(trace.edges).toEqual([
    `hold ${a}`,
    `release ${a}`,
    `hold ${b}`,
    `release ${b}`,
  ]);
});
it.each([
  "Click the Pilot button",
  "玩游戏，跳起来躲避敌人",
  "Steer the marker along the course",
  "Use arrow keys to move in the list",
  "Steer left and hold for 2s",
  "输入 WASD 控制移动",
  "按照这个样子完成",
])("does not arm a turn for %s", async (task) => {
  const trace = await run("clean", "hold_key d 60\nhold_key w 80\n", task);
  expect(trace.edges).toEqual(["hold d", "release d"]);
});

describe("action-driven AX counts", () => {
  it("receives 30 idle frames without a table request", async () => {
    const result = await run("idle", 'done "end"\n');
    expect(result.observations?.framesObserved).toBe(30);
    expect(result.lookups).toEqual([]);
    expect(result.observations?.axTableRequests ?? 0).toBe(0);
  });
  it("does not scan after a lone direction", async () => {
    const result = await run("clean", "hold_key d 60 control=motion\n");
    expect(result.edges).toEqual(["hold d", "release d"]);
    expect(result.lookups).toEqual([]);
  });
  it("requests exactly one table at the change of axis", async () => {
    const result = await run("clean");
    expect(result.lookups).toEqual([2]);
    expect(result.observations).toMatchObject({
      framesObserved: 3,
      axTableRequests: 1,
      axDirectionRequests: 1,
      axScans: 1,
      axTablesConsulted: 1,
    });
  });
  it("never follows a retired lookup across a stream of newer frames", async () => {
    const result = await run("retire");
    expect(result.lookups).toEqual([2]);
    expect(result.edges).toEqual(["hold d", "release d"]);
    expect(result.observations).toMatchObject({
      framesObserved: 12,
      axTableRequests: 1,
      axLateTables: 1,
    });
  });
  it("counts one timeout and does not retry", async () => {
    const result = await run("missing");
    expect(result.observations).toMatchObject({
      axTableRequests: 1,
      axRequestTimeouts: 1,
    });
    expect(result.lookups).toEqual([2]);
  });
});
