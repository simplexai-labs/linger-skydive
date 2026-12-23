// Window ownership for the optional real-desktop portion of Gate A.
// Normal app interaction and evidence capture remain in the signed probe.
import { randomUUID } from "node:crypto";
import { setTimeout as wait } from "node:timers/promises";
import { requireGate } from "./practice-gate.mjs";

// This only determines when to verify the window. Native input checks still
// run for every command. Never delay an emergency release or an ink preview.
export function needsWindowCheck(data) {
  return (
    data.cmds.some(
      (c) => !["release", "wait", "sleep", "inspect"].includes(c.verb),
    ) ||
    (data.stream_updates ?? []).some(
      (u) =>
        u.op !== "cancelled" &&
        (u.command != null || !["ink", "label"].includes(u.command_type)),
    )
  );
}

const sites = {
  web: "https://www.google.com/",
  tiles: "https://play2048.co/",
  chess: "https://lichess.org/analysis/standard",
  survivor: "https://pokesurvivor.com/",
};

export async function liveWindow(live, { env, status, launch, until, probe }) {
  env.SKYDIVE_LIVE_TRIAL = live;
  const previous = await status();
  const pid = previous.state.taskPid;
  const ids = new Set(
    previous.windows.filter((w) => w.surface === "task").map((w) => w.id),
  );
  if (live === "calc") {
    // Skydive itself must open Calculator with the first request.
    requireGate(pid === -1 && !ids.size, "calculator_in_use");
  } else {
    requireGate(
      Object.hasOwn(sites, live) &&
        pid > 0 &&
        previous.state.front === "practice",
      "browser_unavailable",
    );
    env.SKYDIVE_EXPECT_TASK_PID = String(pid);
    // Chrome app mode opens cross-site links in another browser window.
    // Only the web trial needs a new, normal window with the same profile.
    // Distinguish a new Google window from any restored by another user.
    // The fragment is local. Verify it via AX before accepting a window ID.
    if (live === "web") env.SKYDIVE_BIND_FRAGMENT = "skydive-" + randomUUID();
    launch("/Applications/Google Chrome.app/Contents/MacOS/Google Chrome", [
      "--new-window",
      live === "web"
        ? sites[live] + "#" + env.SKYDIVE_BIND_FRAGMENT
        : "--app=" + sites[live],
    ]);
  }
  let owned;
  const bind = async () => {
    if (owned) return owned;
    const created = await until(async () => {
      const { state, windows } = await status();
      if (state.front !== "task" || state.taskPid <= 0) return;
      const tasks = windows.filter(
        (w) => w.surface === "task" && w.level === 0 && !w.accessory,
      );
      const found = tasks.filter((w) => !ids.has(w.id));
      requireGate(found.length <= 1, "ambiguous_window");
      if (!found.length || tasks[0].id !== found[0].id) return;
      return { id: found[0].id, pid: state.taskPid };
    }, "new_window_timeout");
    env.SKYDIVE_EXPECT_TASK_PID = String(created.pid);
    env.SKYDIVE_EXPECT_TASK_WINDOW = String(created.id);
    const verified = await until(
      async () => {
        const { windows } = await status();
        return windows.find(
          (w) =>
            w.id === created.id &&
            w.trial &&
            (live !== "web" || w.tabs?.length === 1),
        );
      },
      "unverified_window",
      18000,
    );
    if (live === "web") env.SKYDIVE_BOUND_TABS = verified.tabs[0];
    delete env.SKYDIVE_BIND_FRAGMENT;
    owned = created;
    // Allow asynchronous canvas assets to load before the operator check.
    await wait(
      { calc: 900, web: 1800, tiles: 5000, chess: 14000, survivor: 8500 }[live],
    );
    return owned;
  };
  let reachedArticle = false;
  let destinationTabs;
  const confirmNavigation = (details) => {
    // Only adopt a newly selected article tab following a verified single
    // click. The original tab and its order must have survived navigation.
    requireGate(
      reachedArticle &&
        destinationTabs &&
        !details.interruptions.length &&
        details.ok &&
        !details.cancelled &&
        details.actions.filter(([v, s]) => v === "click" && s === "ok")
          .length === 1,
      "unverified_tab_change",
    );
    env.SKYDIVE_BOUND_TABS = destinationTabs;
  };
  const waitForPage = async () => {
    if (!owned || live !== "web") return;
    env.SKYDIVE_LIVE_REQUEST = "paragraph";
    // The document attribute can be absent while Chrome is navigating.
    // Never follow a focus change or accept a replacement window.
    let stableSince;
    await until(
      async () => {
        const { state, windows } = await status();
        const current = windows.find(
          (w) => w.surface === "task" && w.level === 0 && !w.accessory,
        );
        requireGate(
          state.taskPid === owned.pid &&
            windows.some(
              (w) => w.surface === "task" && w.level === 0 && w.id === owned.id,
            ) &&
            ["task", "preview"].includes(state.front),
          "changed_trial_window",
        );
        // Chrome can briefly insert a layer-zero popover while navigating.
        // Wait only. A different window can never satisfy this check.
        if (
          current?.id !== owned.id ||
          !current.trial ||
          current.tabs?.[0] !== env.SKYDIVE_BOUND_TABS ||
          ![1, 2].includes(current.tabs.length)
        ) {
          stableSince = undefined;
          destinationTabs = undefined;
        } else {
          const tabs = current.tabs.join(",");
          if (destinationTabs !== tabs) {
            stableSince = performance.now();
            destinationTabs = tabs;
          }
        }
        return (
          stableSince !== undefined && performance.now() - stableSince >= 900
        );
      },
      "unverified_destination",
      8500,
    );
    reachedArticle = true;
  };
  const close = async () => {
    if (!owned) return;
    // If navigation failed, the original search window is still ours.
    if (!reachedArticle) delete env.SKYDIVE_LIVE_REQUEST;
    const [row] = await probe("close-trial", "preview");
    requireGate(row.closed === owned.id, "unconfirmed_close");
    await until(
      async () => !(await status()).windows.some((w) => w.id === owned.id),
      "unconfirmed_close",
      4500,
    );
  };
  return { bind, close, waitForPage, confirmNavigation };
}
