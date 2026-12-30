// A page-local, read-only accessibility source. Only Chromium's computed AX
// fields may supply labels. Never inspect app state, test IDs or input values.
export function parseAx(value) {
  if (value !== "on" && value !== "off")
    throw new Error("--ax expects on or off");
  return value;
}

const axVersion = "chromium-v3";
export function axPolicy(mode, os, params) {
  if (mode === "off") return "off";
  const drive = os === "macos" && params.macosAxOnDemand ? "demand" : "frame";
  return axVersion + "/" + drive + "/hints-" + params.fastAxHints;
}

export class AxSetupError extends Error {}

export function webCapabilities(defaults, ax) {
  return [
    ...defaults.filter((name) => !name.startsWith("ax")),
    ...(ax ? ["ax", "ax_revision_v1", "ax_on_demand_v1"] : []),
  ];
}

const roles = new Map(
  Object.entries({
    dialog: "AXDialog",
    alertdialog: "AXDialog",
    button: "AXButton",
    link: "AXLink",
    checkbox: "AXCheckBox",
    switch: "AXCheckBox",
    radio: "AXRadioButton",
    tab: "AXTab",
    menuitem: "AXMenuItem",
    menuitemcheckbox: "AXMenuItem",
    menuitemradio: "AXMenuItem",
    combobox: "AXComboBox",
    slider: "AXSlider",
    textbox: "AXTextField",
    searchbox: "AXSearchField",
    StaticText: "AXStaticText",
  }),
);
// Keep transfers small and mark incomplete tables explicitly. A partial table
// is never proof that a label is unique.
const maxNodes = 128;
const prop = (node, name) =>
  node.properties?.find((p) => p.name === name)?.value?.value;
function controlState(node) {
  const value =
    prop(node, "checked") ?? prop(node, "selected") ?? prop(node, "pressed");
  return value === undefined ? undefined : String(value);
}

const label = (node) => String(node.name?.value ?? "").slice(0, 256);

function candidates(nodes) {
  const parents = new Map(nodes.map((n) => [n.nodeId, n]));
  return nodes.filter((n) => {
    if (n.ignored || !n.backendDOMNodeId || !roles.has(n.role?.value))
      return false;
    if (n.role?.value !== "StaticText") return true;
    if (!label(n).trim()) return false;
    // Text inside a control duplicates its name or contains an editable value.
    for (let p = parents.get(n.parentId); p; p = parents.get(p.parentId)) {
      if (
        (roles.has(p.role?.value) && roles.get(p.role?.value) !== "AXDialog") ||
        prop(p, "editable")
      )
        return false;
    }
    return true;
  });
}

// Runs on the AX node's backing node. Only geometry leaves this function.
// Check the center against overlays at each same-origin iframe boundary.
function visibleBox(point) {
  const isText = this.nodeType === 3;
  const el = isText ? this.parentElement : this;
  if (
    !el?.isConnected ||
    el.matches('input[type="password"]') ||
    (el.closest("input, textarea, [contenteditable]") && isText)
  )
    return;
  let box = el;
  if (isText) {
    box = el.ownerDocument.createRange();
    box.selectNodeContents(this);
  }
  let { x, y, width, height } = box.getBoundingClientRect();
  if (width < 1 || height < 1) return;
  const owners = [];
  for (
    let view = el.ownerDocument.defaultView;
    view !== view.top;
    view = view.parent
  ) {
    const owner = view.frameElement;
    if (!owner) return;
    const rect = owner.getBoundingClientRect();
    // Do not guess the coordinate mapping for transformed frames.
    if (
      Math.abs(rect.width - owner.offsetWidth) > 1 ||
      Math.abs(rect.height - owner.offsetHeight) > 1
    )
      return;
    const dx = rect.x + owner.clientLeft,
      dy = rect.y + owner.clientTop;
    owners.push({ owner, dx, dy });
    x += dx;
    y += dy;
  }
  const center = [x + width / 2, y + height / 2];
  let [px, py] =
    point === "center" ? center.map(Math.round) : (point ?? center);
  if (px < x || px >= x + width || py < y || py >= y + height) return;
  const hit = (node) =>
    node.checkVisibility({ checkOpacity: true, checkVisibilityCSS: true }) &&
    node.contains(node.ownerDocument.elementFromPoint(px, py));
  for (const { owner, dx, dy } of owners.reverse()) {
    if (!hit(owner)) return;
    px -= dx;
    py -= dy;
  }
  if (hit(el)) return [x, y, width, height];
}

async function geometry(cdp, node, group, point) {
  const { object } = await cdp.send("DOM.resolveNode", {
    backendNodeId: node.backendDOMNodeId,
    objectGroup: group,
  });
  const { result, exceptionDetails } = await cdp.send(
    "Runtime.callFunctionOn",
    {
      objectId: object.objectId,
      functionDeclaration: visibleBox.toString(),
      arguments: point ? [{ value: point }] : [],
      returnByValue: true,
    },
  );
  if (exceptionDetails) throw new Error("AX visibility check failed");
  return result.value;
}

async function readControls(cdp, id) {
  const { frameTree } = await cdp.send("Page.getFrameTree");
  const frames = [frameTree];
  for (const f of frames) frames.push(...(f.childFrames ?? []));
  const groups = await Promise.all(
    frames.map(async ({ frame }) => {
      const { nodes } = await cdp.send("Accessibility.getFullAXTree", {
        frameId: frame.id,
      });
      return candidates(nodes);
    }),
  );
  const controls = groups
    .flat()
    .sort(
      (a, b) =>
        Number(a.role?.value === "StaticText") -
        Number(b.role?.value === "StaticText"),
    );
  // A stale scan may finish while a newer one still uses its own handles.
  const group = "skydive-ax-" + id;
  const rows = [];
  try {
    const boxes = await Promise.allSettled(
      controls.slice(0, maxNodes).map((n) => geometry(cdp, n, group)),
    );
    let truncated = controls.length > maxNodes;
    for (const [i, box] of boxes.entries()) {
      if (box.status === "rejected") {
        truncated = true;
        continue;
      }
      if (!box.value) continue;
      const node = controls[i];
      const role = roles.get(node.role?.value);
      const value = controlState(node);
      const enabled = !prop(node, "disabled");
      rows.push({
        backendId: node.backendDOMNodeId,
        entry: {
          n: rows.length + 3,
          parent_n: 2,
          role,
          name: label(node),
          bounds: box.value,
          enabled,
          ...(value !== undefined ? { value } : {}),
          ...(prop(node, "focused") &&
          prop(node, "editable") &&
          ["AXTextField", "AXSearchField"].includes(role)
            ? { is_focused_editable: true }
            : {}),
          actions:
            enabled &&
            ![
              "AXDialog",
              "AXStaticText",
              "AXTextField",
              "AXSearchField",
              "AXSlider",
            ].includes(role)
              ? ["AXPress"]
              : [],
        },
      });
    }
    return { truncated, rows };
  } finally {
    await cdp
      .send("Runtime.releaseObjectGroup", { objectGroup: group })
      .catch(() => {});
  }
}

export class ChromiumAx {
  static async connect(page) {
    try {
      return await ChromiumAx.#open(page);
    } catch (cause) {
      throw new AxSetupError(
        "Cannot open Chromium AX. Check the browser build or use --ax off.",
        { cause },
      );
    }
  }

  static async #open(page) {
    const context = page.context();
    const browser = await context.browser().newBrowserCDPSession();
    try {
      const { processInfo } = await browser.send("SystemInfo.getProcessInfo");
      const pid = processInfo.find((p) => p.type === "browser")?.id;
      if (!(pid > 1)) throw new Error("Missing Chromium browser PID");
      const cdp = await context.newCDPSession(page);
      await cdp.send("Accessibility.enable");
      const { windowId } = await cdp.send("Browser.getWindowForTarget");
      return new ChromiumAx(cdp, pid, windowId);
    } finally {
      await browser.detach();
    }
  }

  #history = new Map();
  #stats = {
    requests: 0,
    scans: 0,
    nonempty: 0,
    controls: 0,
    truncated: 0,
    failures: 0,
    stale: 0,
    bound: 0,
    rejected: 0,
    recentered: 0,
    scanMs: 0,
    maxScanMs: 0,
  };
  constructor(cdp, pid, windowId) {
    this.windowId = windowId;
    this.cdp = cdp;
    this.pid = pid;
  }

  negotiate(session, mode) {
    this.demand =
      mode === "drive" &&
      session.negotiated_capabilities?.includes("ax_on_demand_v1") === true;
  }

  checkDelivery(policy, mode) {
    const expected =
      mode === "drive" && policy.startsWith(axVersion + "/demand/");
    if (this.demand !== expected)
      throw new AxSetupError(
        "Chromium AX negotiation does not match the benchmark policy",
      );
  }

  async frame(meta) {
    if (
      meta.secure_input ||
      meta.capture_pid !== this.pid ||
      !meta.frontmost_bundle_id ||
      meta.roi_rect
    ) {
      this.latest = undefined;
      this.#history.clear();
      return;
    }
    this.latest = meta;
    if (!this.demand) return this.#scan();
  }

  async request(request) {
    this.#stats.requests++;
    if (
      !this.demand ||
      !this.latest ||
      request.ax_frame_seq !== this.latest.seq ||
      !request.request_id
    ) {
      this.#stats.stale++;
      return;
    }
    return this.#scan(request.request_id);
  }

  async #scan(requestId) {
    const frame = this.latest;
    const start = performance.now();
    const id = ++this.#stats.scans;
    try {
      const { rows, truncated } = await readControls(this.cdp, id);
      if (frame !== this.latest) {
        this.#stats.stale++;
        return;
      }
      const elements = rows.map((r) => ({
        ...r.entry,
        window_id: this.windowId,
      }));
      // Model only the client viewport. Never expose browser chrome or
      // unrelated tabs as if they were present in the supplied screenshot.
      const viewport = {
        window_id: this.windowId,
        bounds: frame.active_display_rect,
        name: "",
        enabled: true,
        actions: [],
      };

      const tableId = "web-" + id;
      this.#history.set(tableId, rows);
      if (this.#history.size > 32)
        this.#history.delete(this.#history.keys().next().value);
      this.#stats.nonempty += Number(elements.length > 0);
      this.#stats.controls += elements.filter(
        (el) => el.role !== "AXStaticText",
      ).length;
      this.#stats.truncated += Number(truncated);
      const started = Math.max(frame.capture_monotonic_ms ?? start, start);
      return {
        frame_seq: frame.seq,
        target_pid: this.pid,
        target_bundle_id: frame.frontmost_bundle_id,
        table_id: tableId,
        ...(requestId ? { request_id: requestId } : {}),
        truncated,
        elements: [
          { ...viewport, role: "AXWindow", n: 1 },
          { ...viewport, role: "AXWebArea", n: 2, parent_n: 1 },
          ...elements,
        ],
        scan: {
          id,
          revision: id,
          generation: 1,
          started_ms: started,
          finished_ms: started + performance.now() - start,
        },
      };
    } catch {
      this.#stats.failures++;
    } finally {
      const ms = performance.now() - start;
      this.#stats.scanMs += ms;
      this.#stats.maxScanMs = Math.max(this.#stats.maxScanMs, ms);
    }
  }

  // Keep the original pointer action. A handle must never silently turn
  // into a click at stale coordinates when the page changes beneath it.
  async verify(item) {
    const { table_id, index } = item.element;
    const row = this.#history.get(table_id)?.find((r) => r.entry.n === index);
    const group = "skydive-check-" + ++this.#stats.bound;
    try {
      if (
        !row ||
        !row.entry.enabled ||
        item.element.cue_index !== undefined ||
        !item.target ||
        !Number.isFinite(item.target.x) ||
        !Number.isFinite(item.target.y) ||
        !["click", "double"].includes(item.verb)
      )
        throw new Error("Invalid AX target");
      const { nodes } = await this.cdp.send("Accessibility.getPartialAXTree", {
        backendNodeId: row.backendId,
        fetchRelatives: false,
      });
      const node = nodes.find((n) => n.backendDOMNodeId === row.backendId);
      if (
        !node ||
        node.ignored ||
        prop(node, "disabled") ||
        label(node) !== row.entry.name ||
        controlState(node) !== row.entry.value ||
        roles.get(node.role?.value) !== row.entry.role
      )
        throw new Error("Changed AX target");
      // Match the macOS foreground executor: AXSnapshotBuilder.staleReason
      // checks Euclidean center drift in points. The web viewport is 1:1.
      // A positional binding keeps the requested point, all other bindings
      // use the freshly validated center. Hit-test the actual rounded pixel.
      const [x, y, w, h] = row.entry.bounds;
      const { x: tx, y: ty } = item.target;
      if (tx < x || tx >= x + w || ty < y || ty >= y + h)
        throw new Error("Target outside original AX control");
      const preserve = item.element.preserve_point === true;
      const box = await geometry(
        this.cdp,
        node,
        group,
        preserve ? [Math.round(tx), Math.round(ty)] : "center",
      );
      if (!box) throw new Error("AX target not visible");
      const cx = box[0] + box[2] / 2;
      const cy = box[1] + box[3] / 2;
      if (Math.hypot(cx - (x + w / 2), cy - (y + h / 2)) > 16)
        throw new Error("Moved AX target");
      if (preserve) return item.target;
      if (
        Math.round(cx) !== Math.round(tx) ||
        Math.round(cy) !== Math.round(ty)
      )
        this.#stats.recentered++;
      return { ...item.target, x: cx, y: cy };
    } catch {
      this.#stats.rejected++;
      throw new Error("AX target no longer verified");
    } finally {
      await this.cdp
        .send("Runtime.releaseObjectGroup", { objectGroup: group })
        .catch(() => {});
    }
  }

  report(snapshot) {
    const obs = snapshot?.observations;
    return {
      delivery: this.demand ? "demand" : "frame",
      ...this.#stats,
      accepted: obs?.axScans ?? 0,
      consulted: obs?.axTablesConsulted ?? 0,
      effective: obs?.axTablesEffective ?? 0,
      late: obs?.axLateTables ?? 0,
      hints: obs?.axHints ?? 0,
    };
  }
}
