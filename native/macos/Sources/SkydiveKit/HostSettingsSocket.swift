import Foundation
import Network

/// The optional launcher channel shares no framing or credentials with the media socket.
final class HostSettingsSocket: @unchecked Sendable {
    private let queue = DispatchQueue(label: "skydive.settings")
    private let path: String
    private let token: String
    private var connection: NWConnection?
    private var pending = Data()
    private var stopped = false
    private var ready = false
    private var hasSettingsWindow = true
    private let initialStandaloneSettings: Bool
    private var standaloneSettings: Bool
    private var canRelaunch = true
    private var delay = 0.25
    private var lastState: String?
    var onMessage: (@Sendable ([String: JSONValue]) -> Void)?

    init?(environment: [String: String], parentPID: pid_t = getppid()) {
        // Inherited settings belong to the direct host launch. An orphan or
        // system launch can still use the independent control channel.
        guard parentPID > 1,
              let path = environment["SKYDIVE_SETTINGS_SOCKET"], path.hasPrefix("/"),
              let token = environment["SKYDIVE_SETTINGS_TOKEN"], token.utf8.count == 64,
              token.allSatisfy({ $0.isHexDigit }) else { return nil }
        self.path = path
        self.token = token
        let standaloneFlag = environment["SKYDIVE_STANDALONE_SETTINGS"] == "1"
        self.initialStandaloneSettings = standaloneFlag
        self.standaloneSettings = standaloneFlag
        self.hasSettingsWindow = !standaloneFlag
    }

    func start() { queue.async { self.connect() } }
    func stop() {
        queue.async {
            self.stopped = true
            self.connection?.cancel()
            self.connection = nil
            self.ready = false
        }
    }
    func state(visible: Bool, working: Bool, returning: Bool, sessionReady: Bool) {
        let line = """
        {"sequence":-1,"visible":\(visible),"working":\(working),"returning":\(returning),"settingsReady":\(sessionReady),"canReopen":\(sessionReady),"supportsReveal":false}
        """
        queue.async {
            self.lastState = line
            if self.ready { self.write(line) }
        }
    }
    func setShortcut(_ shortcut: String, fallback: @escaping @Sendable () -> Void) {
        let record: [String: JSONValue] = ["sequence": .int(1), "id": .string("launcherShortcut"), "value": .string(shortcut)]
        guard let bytes = try? JSONEncoder().encode(record) else { return fallback() }
        request(String(decoding: bytes, as: UTF8.self), fallback: fallback)
    }
    func request(_ line: String, fallback: @escaping @Sendable () -> Void) {
        queue.async {
            if self.ready, line != "open-settings" || self.hasSettingsWindow,
               line != "relaunch-after-permissions" || self.canRelaunch {
                self.write(line)
            } else {
                fallback()
            }
        }
    }
    /// Routes a settings request strictly by host capability:
    /// 1) Linger Desktop host (`hasSettingsWindow == true`) -> opens host settings over socket.
    /// 2) Standalone CLI (`standaloneSettings == true && !hasSettingsWindow`) -> opens native standalone settings window.
    /// 3) All other hosts / embedded / disconnected Linger host -> falls back to lightweight menu only.
    func openSettings(
        openStandalone: @escaping @Sendable () -> Void,
        fallbackMenu: @escaping @Sendable () -> Void
    ) {
        queue.async {
            if self.ready, self.hasSettingsWindow {
                self.write("open-settings")
            } else if !self.hasSettingsWindow && self.standaloneSettings {
                openStandalone()
            } else {
                fallbackMenu()
            }
        }
    }
    private func write(_ line: String) {
        connection?.send(content: Data((line + "\n").utf8), completion: .contentProcessed { _ in })
    }
    private func connect() {
        guard !stopped, connection == nil else { return }
        let conn = NWConnection(to: .unix(path: path), using: .tcp)
        connection = conn
        hasSettingsWindow = !initialStandaloneSettings
        standaloneSettings = initialStandaloneSettings
        canRelaunch = true
        conn.stateUpdateHandler = { [weak self, weak conn] state in
            guard let self, let conn, conn === self.connection else { return }
            switch state {
            case .ready:
                self.write(self.token)
                self.receive(conn)
            case .failed, .cancelled, .waiting:
                self.retry(conn)
            default: break
            }
        }
        conn.start(queue: queue)
        queue.asyncAfter(deadline: .now() + 5) { [weak self, weak conn] in
            guard let self, let conn, !self.ready else { return }
            self.retry(conn)
        }
    }
    private func retry(_ conn: NWConnection) {
        guard connection === conn else { return }
        connection = nil
        conn.cancel()
        pending.removeAll()
        ready = false
        queue.asyncAfter(deadline: .now() + delay) { [weak self] in self?.connect() }
        delay = min(8, delay * 2)
    }
    private func receive(_ conn: NWConnection) {
        conn.receive(minimumIncompleteLength: 1, maximumLength: 65536) { [weak self] bytes, _, done, error in
            guard let self, conn === self.connection else { return }
            if let bytes { self.pending.append(bytes) }
            if self.pending.count > 1_048_576 { self.retry(conn); return }
            while let newline = self.pending.firstIndex(of: 10) {
                let line = self.pending[..<newline]
                self.pending.removeSubrange(...newline)
                guard let object = try? JSONDecoder().decode([String: JSONValue].self, from: line),
                      object["sequence"]?.intValue != nil else { self.retry(conn); return }
                if object["refresh"]?.boolValue == true {
                    self.hasSettingsWindow = object["hasSettingsWindow"]?.boolValue ?? true
                    self.standaloneSettings = object["standaloneSettings"]?.boolValue ?? false
                    self.canRelaunch = object["canRelaunch"]?.boolValue ?? true
                }
                if !self.ready {
                    self.ready = true
                    self.delay = 0.25
                    let build = Bundle.main.object(forInfoDictionaryKey: "CFBundleVersion") as? String ?? "dev"
                    self.write("agent-ready " + build)
                    self.write("{\"sequence\":-2,\"measureLauncher\":true}")
                    if let state = self.lastState { self.write(state) }
                }
                self.onMessage?(object)
            }
            if done || error != nil { self.retry(conn) } else { self.receive(conn) }
        }
    }
}
