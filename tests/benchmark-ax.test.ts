import { describe, expect, it } from "vitest";
import { parseBenchArgs } from "../benchmarks/run-all.mjs";
import {
  ChromiumAx,
  axPolicy,
  webCapabilities,
} from "../benchmarks/shared/chromium-ax.mjs";

const frame = {
  seq: 4,
  frame_gen: 1,
  display_id: 1,
  width: 800,
  height: 600,
  scale: 1,
  active_display_rect: [0, 0, 800, 600],
  displays: [],
  cursor: { x: 0, y: 0 },
  capture_pid: 123,
  frontmost_bundle_id: "org.chromium.Chromium",
  capture_monotonic_ms: 100,
} as const;
const request = {
  request_id: "scan",
  tier: "standard",
  ax_frame_seq: frame.seq,
} as const;
const demand = {
  negotiated_capabilities: ["ax_revision_v1", "ax_on_demand_v1"],
};

function barrier() {
  let release!: () => void;
  const ready = new Promise<void>((resolve) => {
    release = resolve;
  });
  return { ready, release };
}

async function browser(
  options: {
    extra?: unknown[];
    beforeLookup?: () => Promise<void>;
    cleanupFails?: boolean;
  } = {},
) {
  const properties = [{ name: "checked", value: { value: false } }];
  const button = {
    nodeId: "a",
    backendDOMNodeId: 2,
    role: { value: "checkbox" },
    name: { value: "Setting" },
    properties,
  };
  const nodes = [
    button,
    {
      ...button,
      backendDOMNodeId: 3,
      nodeId: "b",
      ignored: true,
      name: { value: "private" },
    },
    {
      ...button,
      backendDOMNodeId: 4,
      nodeId: "c",
      role: { value: "textbox" },
      name: { value: "Field" },
      value: { value: "private" },
    },
    {
      ...button,
      backendDOMNodeId: 5,
      nodeId: "d",
      parentId: "c",
      role: { value: "StaticText" },
      name: { value: "private" },
    },
    { ...button, backendDOMNodeId: 6, nodeId: "e", name: { value: "covered" } },
  ];
  const bounds = [10, 20, 60, 40];
  let hits = 0;
  const objects = new Map<string, { group: string; backend: number }>();
  let handle = 0;
  const cdp = {
    async send(
      method: string,
      params: {
        backendNodeId?: number;
        objectId?: string;
        objectGroup?: string;
      } = {},
    ) {
      switch (method) {
        case "SystemInfo.getProcessInfo":
          return { processInfo: [{ id: 123, type: "browser" }] };
        case "Browser.getWindowForTarget":
          return { windowId: 44 };
        case "Page.getFrameTree":
          return { frameTree: { frame: { id: "top" } } };
        case "Accessibility.getFullAXTree":
          hits++;
          return { nodes: [...nodes, ...(options.extra ?? [])] };
        case "Accessibility.getPartialAXTree":
          return { nodes: [button] };
        case "DOM.resolveNode": {
          const objectId = String(++handle);
          objects.set(objectId, {
            group: params.objectGroup!,
            backend: params.backendNodeId!,
          });
          return { object: { objectId } };
        }
        case "Runtime.callFunctionOn": {
          await options.beforeLookup?.();
          const object = objects.get(params.objectId!);
          if (!object) throw new Error("Handle released during lookup");
          return {
            result: { value: object.backend === 6 ? undefined : [...bounds] },
          };
        }
        case "Runtime.releaseObjectGroup":
          for (const [id, obj] of objects)
            if (obj.group === params.objectGroup) objects.delete(id);
          if (options.cleanupFails) throw new Error("Session detached");
          return {};
        case "Accessibility.enable":
          return {};
        default:
          throw new Error(method);
      }
    },
    detach() {},
  };
  const ax = await ChromiumAx.connect({
    context: () => ({
      browser: () => ({ newBrowserCDPSession: () => cdp }),
      newCDPSession: () => cdp,
    }),
  });
  return { ax, button, bounds, objects, reads: () => hits };
}

describe("Chromium AX companion", () => {
  it("defaults interactive CLI runs to AX and isolates cache policies", () => {
    const params = { macosAxOnDemand: true, fastAxHints: "auto" } as const;
    expect(parseBenchArgs([], {}).ax).toBe("on");
    expect(parseBenchArgs(["--ax", "off"], {}).ax).toBe("off");
    expect(() => parseBenchArgs(["--ax", "maybe"], {})).toThrow(/--ax/);
    expect(axPolicy("on", "macos", params)).not.toBe(
      axPolicy("on", "macos", { ...params, macosAxOnDemand: false }),
    );
    expect(axPolicy("on", "macos", params)).not.toBe(
      axPolicy("on", "macos", { ...params, fastAxHints: true }),
    );
    expect(axPolicy("off", "macos", params)).toBe("off");
    expect(webCapabilities(["ax", "ax_revision_v1", "vision"])).toEqual([
      "vision",
    ]);
  });

  it("correlates demand scans and drops stale replies without advancing a frame", async () => {
    const { ax, reads } = await browser();
    ax.negotiate(demand, "drive");
    expect(webCapabilities(["ax.unchanged_v1"], ax)).toEqual([
      "ax",
      "ax_revision_v1",
      "ax_on_demand_v1",
    ]);
    expect(await ax.frame(frame)).toBeUndefined();
    expect(await ax.request({ ...request, ax_frame_seq: 2 })).toBeUndefined();
    expect(reads()).toBe(0);
    expect(() =>
      ax.checkDelivery("chromium-v3/frame/hints-auto", "drive"),
    ).toThrow(/negotiation/);
    ax.checkDelivery("chromium-v3/demand/hints-auto", "drive");
    const table = await ax.request(request);
    expect(table).toMatchObject({
      target_pid: 123,
      frame_seq: 4,
      request_id: "scan",
      target_bundle_id: frame.frontmost_bundle_id,
      truncated: false,
    });
    expect(table?.elements.map((e) => e.role)).toEqual([
      "AXWindow",
      "AXWebArea",
      "AXCheckBox",
      "AXTextField",
    ]);
    expect(table?.elements[2]).toMatchObject({
      name: "Setting",
      value: "false",
      window_id: 44,
      actions: ["AXPress"],
      bounds: [10, 20, 60, 40],
    });
    expect(JSON.stringify(table)).not.toMatch(/private|covered/);
    const old = ax.request(request);
    await ax.frame({ ...frame, seq: 5 });
    expect(await old).toBeUndefined();
    expect(ax.report()).toMatchObject({
      delivery: "demand",
      requests: 3,
      scans: 2,
      stale: 2,
    });
  });

  it("keeps the newer scan's handles alive when a stale scan releases its group", async () => {
    const started = [barrier(), barrier()];
    const finish = [barrier(), barrier()];
    let active = 0;
    const { ax, objects } = await browser({
      beforeLookup: async () => {
        started[active]!.release();
        await finish[active]!.ready;
      },
    });
    const old = ax.frame(frame);
    await started[0]!.ready;
    active = 1;
    const current = ax.frame({ ...frame, seq: frame.seq + 1 });
    await started[1]!.ready;
    finish[0]!.release();
    expect(await old).toBeUndefined();
    finish[1]!.release();
    const table = await current;
    expect(table?.truncated).toBe(false);
    expect(table?.elements.map((el) => el.name)).toContain("Setting");
    expect(objects.size).toBe(0);
    expect(ax.report()).toMatchObject({ stale: 1, failures: 0 });
  });

  it("ignores roleless ancestors and nodes without losing eligible controls", async () => {
    const { ax } = await browser({
      extra: [
        { nodeId: "u", ignored: true },
        {
          nodeId: "v",
          parentId: "u",
          backendDOMNodeId: 8,
          role: { value: "StaticText" },
          name: { value: "Visible" },
        },
        { nodeId: "w", backendDOMNodeId: 9, name: { value: "Roleless" } },
      ],
    });
    const table = await ax.frame(frame);
    expect(table?.elements.map((el) => el.name)).toEqual([
      "",
      "",
      "Setting",
      "Field",
      "Visible",
    ]);
    expect(ax.report().failures).toBe(0);
  });

  it("keeps completed geometry if the CDP session detaches during cleanup", async () => {
    const { ax } = await browser({ cleanupFails: true });
    const table = await ax.frame(frame);
    expect(table?.truncated).toBe(false);
    expect(ax.report().failures).toBe(0);
  });

  it("matches macOS center drift and honors preserved positions", async () => {
    const { ax, bounds } = await browser();
    const table = await ax.frame(frame);
    const click = {
      line: "click #3 left",
      verb: "click",
      args: ["#3", "left"],
      element: { table_id: table!.table_id, index: 3 },
      target: { x: 40, y: 40 },
    };
    bounds[0] = 26;
    expect(await ax.verify(click)).toEqual({ x: 56, y: 40 });
    expect(
      await ax.verify({
        ...click,
        element: { ...click.element, preserve_point: true },
      }),
    ).toEqual(click.target);
    bounds[1] = 21;
    await expect(ax.verify(click)).rejects.toThrow(/no longer verified/);
    expect(ax.report()).toMatchObject({ bound: 3, recentered: 1, rejected: 1 });
  });

  it("delivers tables for Guide and unnegotiated Drive, rechecking a bound click", async () => {
    const { ax, button } = await browser();
    ax.negotiate(demand, "guide");
    const table = await ax.frame(frame);
    expect(table?.elements[2]?.n).toBe(3);
    const click = {
      line: "click #3 left",
      verb: "click",
      args: ["#3", "left"],
      element: { table_id: table!.table_id, index: 3 },
      target: { x: 40, y: 40 },
    };
    await ax.verify(click);
    button.name.value = "Replaced";
    await expect(ax.verify(click)).rejects.toThrow(/no longer verified/);
    ax.negotiate({}, "drive");
    expect((await ax.frame({ ...frame, seq: 5 }))?.table_id).not.toBe(
      table?.table_id,
    );
    expect(ax.report()).toMatchObject({
      delivery: "frame",
      bound: 2,
      rejected: 1,
    });
  });
});

it.runIf(process.env.PLAYWRIGHT_MODULE_PATH)(
  "checks live hit targets in Chromium, including children of an iframe",
  async () => {
    const { loadPlaywright } =
      await import("../benchmarks/shared/runtime-config.mjs");
    const { playwright } = await loadPlaywright(
      process.env.PLAYWRIGHT_MODULE_PATH,
    );
    const browser = (await playwright.chromium.launch({
      headless: true,
      executablePath: process.env.PLAYWRIGHT_CHROMIUM_EXECUTABLE,
    })) as {
      newPage(options: {
        viewport: { width: number; height: number };
      }): Promise<{
        setContent(html: string): Promise<void>;
        focus(selector: string): Promise<void>;
        evaluate(expr: string): Promise<unknown>;
      }>;
      close(): Promise<void>;
    };
    try {
      const page = await browser.newPage({
        viewport: { width: 800, height: 600 },
      });
      const ax = await ChromiumAx.connect(page);
      await page.setContent(`
        <button style="position:absolute;left:10px;top:14px;">Covered</button>
        <div style="position:absolute;left:0;top:0;width:120px;height:100px;background:black"></div>
        <button style="opacity:0">Invisible</button>
        <input type="password" aria-label="Password" value="private">
        <input id="text" style="position:absolute;left:350px;top:20px" aria-label="Name" value="private">
        <iframe style="position:absolute;left:200px;top:150px" srcdoc="<button><span>Nested</span></button>"></iframe>`);
      await page.focus("#text");
      const table = await ax.frame({ ...frame, capture_pid: ax.pid });
      expect(
        table?.elements.find((e) => e.name === "Name")?.is_focused_editable,
      ).toBe(true);
      const nested = table?.elements.find((e) => e.name === "Nested");
      expect(nested?.bounds[0]).toBeGreaterThan(200);
      expect(nested?.bounds[1]).toBeGreaterThan(150);
      expect(JSON.stringify(table)).not.toMatch(
        /Covered|Invisible|Password|private/,
      );
      const [x, y, w, h] = nested!.bounds;
      const click = {
        line: "click",
        verb: "click",
        args: [],
        element: { table_id: table!.table_id, index: nested!.n },
        target: { x: x + w / 2, y: y + h / 2 },
      };
      await ax.verify(click);
      await expect(
        ax.verify({ ...click, target: { x: 20, y: 20 } }),
      ).rejects.toThrow(/no longer verified/);
      await page.evaluate(
        'document.querySelector("iframe").style.left = "208px"',
      );
      expect((await ax.verify(click)).x).toBeCloseTo(click.target.x + 8);
      await page.evaluate(
        'document.querySelector("iframe").style.left = "218px"',
      );
      await expect(ax.verify(click)).rejects.toThrow(/no longer verified/);
      await page.setContent("<button>Replacement</button>");
      await expect(ax.verify(click)).rejects.toThrow(/no longer verified/);
    } finally {
      await browser.close();
    }
  },
);
