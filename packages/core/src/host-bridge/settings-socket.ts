import { createServer, type Socket } from "node:net";
import { chmodSync, rmSync } from "node:fs";
import { once } from "node:events";
import {
  createSecureSocketDir,
  generateAuthToken,
  isWindowsNamedPipePath,
  verifyAuthToken,
} from "../transport/socket-dir.js";
import type { LiveSkydiveHost } from "../live/host.js";

export interface SettingsHost {
  openSettings?: () => void;
  standaloneSettings?: boolean;
  reloadStandaloneConfig?: () => void | Promise<void>;
  relaunchAfterPermissions?: () => void;
  measureLauncher?: () =>
    | { x: number; y: number; diameter: number }
    | undefined;
  removeMiniShortcut?: (shortcut: string) => void;
  onState?: (state: Record<string, unknown>) => void;
  onReady?: (build: string) => void;
  login?: { userID: string; accountID: string };
}

/** Optional host channel. No media or command authority is granted by this token. */
export async function startSettingsSocket(
  engine: LiveSkydiveHost,
  host: SettingsHost = {},
) {
  const location = createSecureSocketDir({ socketName: "settings.sock" });
  const token = generateAuthToken();
  const clients = new Set<Socket>();
  let active: Socket | undefined;
  let canReopen = false;
  let sequence = 0;
  let hostUI = false;
  let pendingUI:
    | { sequence: number; finish: (ok: boolean) => void }
    | undefined;
  const send = (message: object) => {
    if (!active || active.destroyed || active.writableLength > 1_048_576)
      return false;
    active.write(JSON.stringify(message) + "\n");
    return true;
  };
  const hostUISnapshot = () => ({
    sequence: ++sequence,
    refresh: true,
    hostUI,
    hasSettingsWindow: !!host.openSettings,
    standaloneSettings: host.standaloneSettings === true,
    canRelaunch: !!host.relaunchAfterPermissions,
  });
  function refresh() {
    send({ ...hostUISnapshot(), sections: engine.getSettings() });
  }
  // A menu can contain a user's full history. Wait for the companion to
  // suspend capture before displaying it. Reapply the state on reconnect.
  function setHostUI(open: boolean): Promise<boolean> {
    pendingUI?.finish(false);
    hostUI = open;
    const id = ++sequence;
    if (!send({ sequence: id, hostUI: open })) return Promise.resolve(false);
    return new Promise((resolve) => {
      const finish = (ok: boolean) => {
        clearTimeout(timer);
        if (pendingUI?.sequence === id) pendingUI = undefined;
        resolve(ok);
      };
      const timer = setTimeout(() => finish(false), 1500);
      pendingUI = { sequence: id, finish };
    });
  }
  function handle(line: string) {
    if (line === "open-composer") return engine.open();
    if (line === "relaunch-after-permissions")
      return host.relaunchAfterPermissions?.();
    if (line === "open-settings") return host.openSettings?.();
    if (line === "reload-standalone-config") {
      void Promise.resolve(host.reloadStandaloneConfig?.()).catch(
        () => undefined,
      );
      return;
    }
    if (line.startsWith("agent-ready ")) return host.onReady?.(line.slice(12));
    if (line.startsWith("remove-mini-shortcut "))
      return host.removeMiniShortcut?.(line.slice(21));
    const message = JSON.parse(line) as Record<string, unknown>;
    const seq = message?.sequence;
    if (typeof seq !== "number" || !Number.isSafeInteger(seq))
      throw new Error("invalid sequence");
    if (pendingUI?.sequence === seq && message.hostUI === hostUI)
      return pendingUI.finish(true);
    if (seq === -1) {
      canReopen = message.canReopen === true && message.settingsReady === true;
      return host.onState?.(message);
    }
    if (seq < -1 && message.measureLauncher === true) {
      send({ sequence: seq, anchor: host.measureLauncher?.() ?? null });
    } else if (
      seq > 0 &&
      (message.refresh === true || typeof message.id === "string")
    ) {
      if (message.refresh === true && message.hostUIOnly === true) {
        // Order this observation with setHostUI. A refresh never acknowledges
        // an in-flight pause and does not need to enumerate user settings.
        send(hostUISnapshot());
      } else if (message.refresh === true) {
        send({ sequence: seq, sections: engine.getSettings() });
      } else if (
        typeof message.id === "string" &&
        typeof message.value === "string"
      ) {
        const peer = active;
        engine.handleSettingRequest(message.id, message.value, (result) => {
          if (peer === active) send({ sequence: seq, ...result });
        });
      } else {
        send({ sequence: seq, ok: false, error: "Missing id or value" });
      }
    }
  }
  const server = createServer((socket) => {
    clients.add(socket);
    socket.on("error", () => socket.destroy());
    const timer = setTimeout(() => socket.destroy(), 5000);
    socket.on("close", () => {
      clearTimeout(timer);
      clients.delete(socket);
      if (active === socket) {
        active = undefined;
        pendingUI?.finish(false);
      }
    });
    let pending = "";
    socket.setEncoding("utf8");
    socket.on("data", (chunk: string) => {
      pending += chunk;
      while (!socket.destroyed) {
        const end = pending.indexOf("\n");
        const limit = socket === active ? 262144 : 64;
        if ((end < 0 ? pending.length : end) > limit) {
          socket.destroy();
          return;
        }
        if (end < 0) return;
        const line = pending.slice(0, end);
        pending = pending.slice(end + 1);
        if (active !== socket) {
          if (!verifyAuthToken(token, line)) {
            socket.destroy();
            return;
          }
          clearTimeout(timer);
          pendingUI?.finish(false);
          active?.destroy();
          active = socket;
          canReopen = false;
          if (host.login) send({ sequence: 0, login: host.login });
          refresh();
        } else {
          try {
            handle(line);
          } catch {
            socket.destroy();
            return;
          }
        }
      }
    });
  });
  server.maxConnections = 8;
  try {
    server.listen(location.socketPath);
    await once(server, "listening");
    if (
      process.platform !== "win32" &&
      !isWindowsNamedPipePath(location.socketPath)
    ) {
      chmodSync(location.socketPath, 0o600);
    }
  } catch (error) {
    server.close();
    rmSync(location.dirPath, { recursive: true, force: true });
    throw error;
  }
  engine.on("settingsUpdated", refresh);
  let closed = false;
  return {
    environment: {
      SKYDIVE_SETTINGS_SOCKET: location.socketPath,
      SKYDIVE_SETTINGS_TOKEN: token,
    },
    get connected() {
      return !!active && !active.destroyed;
    },
    refresh,
    setHostUI,
    open: () =>
      canReopen &&
      send({
        sequence: 0,
        open: true,
        sidebar: false,
        anchor: host.measureLauncher?.(),
      }),
    showGuide: (automatic = false) =>
      send({ sequence: 0, showGuide: automatic }),
    stop: () => send({ sequence: 0, stop: true }),
    handoff: (shortcut: string) =>
      send({ sequence: 0, handoff: { launcherShortcut: shortcut } }),
    async close() {
      if (closed) return;
      closed = true;
      pendingUI?.finish(false);
      engine.off("settingsUpdated", refresh);
      for (const client of clients) client.destroy();
      await new Promise<void>((resolve) => server.close(() => resolve()));
      rmSync(location.dirPath, { recursive: true, force: true });
    },
  };
}
