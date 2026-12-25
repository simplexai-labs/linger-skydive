import AppKit
import Carbon
import Security
import ServiceManagement

@objc protocol ShortcutAgent {
    func hello(path: String, reply: @escaping (String?) -> Void)
    func register(shortcut: String, reply: @escaping (Bool) -> Void)
    func ready()
    func retire(reply: @escaping () -> Void)
}

@objc protocol ShortcutClient {
    func shortcut(pressed: Bool)
    func showLauncher()
}

/// Bind both directions to the exact code next to the caller. An ad-hoc development
/// signature therefore also requires a match on the designated code hash.
enum ShortcutIdentity {
    static func requirement(for url: URL) -> String? {
        var code: SecStaticCode?
        var requirement: SecRequirement?
        var expression: CFString?
        let flags = SecCSFlags(rawValue: 0)
        guard SecStaticCodeCreateWithPath(url as CFURL, flags, &code) == errSecSuccess, let code,
              SecStaticCodeCheckValidity(code, flags, nil) == errSecSuccess,
              SecCodeCopyDesignatedRequirement(code, flags, &requirement) == errSecSuccess,
              let requirement, SecRequirementCopyString(requirement, flags, &expression) == errSecSuccess
        else { return nil }
        return expression as String?
    }

    static func host(of companion: URL) -> URL? {
        if let rawHost = ProcessInfo.processInfo.environment["SKYDIVE_HOST_APP_PATH"]?
            .trimmingCharacters(in: .whitespacesAndNewlines),
           !rawHost.isEmpty {
            let explicit = URL(fileURLWithPath: rawHost).standardizedFileURL
            if explicit.pathExtension == "app",
               let id = Bundle(url: explicit)?.bundleIdentifier,
               id.hasPrefix("com.simplexai.linger.") || id.hasPrefix("com.heylinger.") {
                return explicit
            }
        }
        let normalized = companion.standardizedFileURL
        let candidates = [
            "Contents/Resources/skydive/native/LingerSkydive.app",
            "Contents/Resources/skydive/LingerSkydive.app",
        ]
        var cursor = normalized.deletingLastPathComponent()
        for _ in 0..<6 {
            if cursor.pathExtension == "app",
               candidates.contains(where: {
                   cursor.appendingPathComponent($0).standardizedFileURL == normalized
               }),
               let id = Bundle(url: cursor)?.bundleIdentifier,
               id.hasPrefix("com.simplexai.linger.") || id.hasPrefix("com.heylinger.") {
                return cursor
            }
            let parent = cursor.deletingLastPathComponent()
            if parent == cursor { break }
            cursor = parent
        }
        return nil
    }
}

final class ShortcutService: NSObject, NSXPCListenerDelegate {
    private let hotKey = HotKeyManager()
    private let companion: URL
    private let host: URL
    private var active: NSXPCConnection?
    private var delivery = ShortcutDelivery()
    private let saved = "skydive.helper.shortcut"

    init(companion: URL, host: URL) {
        self.companion = companion
        self.host = host
        super.init()
        hotKey.onPressed = { [weak self] in
            guard let self else { return }
            self.perform(self.delivery.press())
        }
    }

    func restore() {
        if let shortcut = UserDefaults.standard.string(forKey: saved) { _ = install(shortcut) }
    }

    private func install(_ shortcut: String) -> Bool {
        let trimmed = shortcut.trimmingCharacters(in: .whitespacesAndNewlines)
        if trimmed.isEmpty || trimmed.lowercased() == "none" {
            hotKey.unregister()
            delivery.cancelPending()
            UserDefaults.standard.set("none", forKey: saved)
            return true
        }
        let previous = hotKey.current
        guard let spec = HotKeySpec.launcher(trimmed),
              hotKey.register(spec: spec) else { return false }
        if previous != spec { delivery.cancelPending() }
        UserDefaults.standard.set(trimmed, forKey: saved)
        return true
    }

    private func perform(_ effect: ShortcutDelivery.Effect) {
        switch effect {
        case .none:
            break
        case .deliver(let intent):
            let client = active?.remoteObjectProxyWithErrorHandler({ _ in }) as? ShortcutClient
            switch intent {
            case .show: client?.showLauncher()
            case .toggle: client?.shortcut(pressed: true)
            }
        case .launch(let token):
            let configuration = NSWorkspace.OpenConfiguration()
            configuration.activates = false
            configuration.addsToRecentItems = false
            NSWorkspace.shared.openApplication(at: host, configuration: configuration) { [weak self] app, error in
                let opened = app != nil && error == nil
                DispatchQueue.main.async {
                    guard let self, self.delivery.pending == token else { return }
                    guard opened else {
                        self.delivery.expire(token)
                        return
                    }
                    DispatchQueue.main.asyncAfter(deadline: .now() + ShortcutDelivery.timeout) { [weak self] in
                        self?.delivery.expire(token)
                    }
                }
            }
        }
    }

    func listener(_ listener: NSXPCListener, shouldAcceptNewConnection connection: NSXPCConnection) -> Bool {
        connection.exportedInterface = NSXPCInterface(with: ShortcutAgent.self)
        connection.remoteObjectInterface = NSXPCInterface(with: ShortcutClient.self)
        let peer = Peer()
        peer.service = self
        peer.connection = connection
        connection.exportedObject = peer
        connection.invalidationHandler = { [weak self, weak connection] in
            DispatchQueue.main.async {
                guard let self, let connection, self.active === connection else { return }
                self.active = nil
                self.delivery.disconnected()
            }
        }
        connection.resume()
        return true
    }

    private final class Peer: NSObject, ShortcutAgent {
        weak var service: ShortcutService?
        weak var connection: NSXPCConnection?

        func hello(path: String, reply: @escaping (String?) -> Void) {
            DispatchQueue.main.async {
                guard let service = self.service, let connection = self.connection,
                      service.companion.path == path else { reply(nil); return }
                if service.active !== connection { service.active?.invalidate() }
                service.active = connection
                service.delivery.disconnected()
                reply(Bundle.main.infoDictionary?["CFBundleVersion"] as? String ?? "dev")
            }
        }

        private var accepted: ShortcutService? {
            guard let connection, let service, service.active === connection else { return nil }
            return service
        }
        func register(shortcut: String, reply: @escaping (Bool) -> Void) {
            DispatchQueue.main.async { reply(self.accepted?.install(shortcut) ?? false) }
        }
        func ready() {
            DispatchQueue.main.async {
                guard let service = self.accepted else { return }
                service.perform(service.delivery.clientReady())
            }
        }
        func retire(reply: @escaping () -> Void) {
            DispatchQueue.main.async {
                guard let service = self.accepted else { reply(); return }
                service.hotKey.unregister()
                UserDefaults.standard.removeObject(forKey: service.saved)
                service.delivery.disconnected()
                service.delivery.cancelPending()
                reply()
            }
        }
    }
}

public enum ShortcutHelperMain {
    public static func run() throws {
        let companion = Bundle.main.bundleURL.deletingLastPathComponent()
            .deletingLastPathComponent().deletingLastPathComponent()
        guard let host = ShortcutIdentity.host(of: companion),
              let id = Bundle(url: companion)?.bundleIdentifier,
              let requirement = ShortcutIdentity.requirement(for: companion) else {
            throw CocoaError(.executableNotLoadable)
        }
        let app = NSApplication.shared
        app.setActivationPolicy(.prohibited)
        let service = ShortcutService(companion: companion, host: host)
        let listener = NSXPCListener(machServiceName: id + ".agent")
        listener.setConnectionCodeSigningRequirement(requirement)
        listener.delegate = service
        listener.resume()
        service.restore()
        withExtendedLifetime((service, listener)) { app.run() }
    }
}

protocol ShortcutBackground {
    var status: SMAppService.Status { get }
    func register() throws
    func openApproval()
    func unregister() throws
    func endpoint() -> (build: String, connect: () -> NSXPCConnection)?
}

private struct LoginItem: ShortcutBackground {
    private let service = SMAppService.agent(plistName: "SkydiveHelper.plist")
    var status: SMAppService.Status { service.status }

    init?() {
        guard ShortcutIdentity.host(of: Bundle.main.bundleURL) != nil else { return nil }
    }

    func register() throws { try service.register() }
    func openApproval() { SMAppService.openSystemSettingsLoginItems() }

    func unregister() throws { try service.unregister() }

    func endpoint() -> (build: String, connect: () -> NSXPCConnection)? {
        let peerURL = Bundle.main.bundleURL.appendingPathComponent("Contents/SharedSupport/SkydiveHelper.app")
        guard let id = Bundle.main.bundleIdentifier,
              let build = Bundle.main.object(forInfoDictionaryKey: "CFBundleVersion") as? String,
              let requirement = ShortcutIdentity.requirement(for: peerURL) else { return nil }
        return (build, {
            let connection = NSXPCConnection(machServiceName: id + ".agent")
            connection.setCodeSigningRequirement(requirement)
            return connection
        })
    }
}

/// Main-thread handoff. The launcher registers directly until the opt-in agent is ready.
final class ShortcutLink: NSObject {
    private var link: NSXPCConnection?
    private var revision = 0
    private var reconnect = ShortcutReconnect()
    private var agentReady = false
    private var retiring = false
    private let local: HotKeyManager
    private let service: ShortcutBackground?
    private var observedStatus: SMAppService.Status?
    private var approvalProbe: Timer?
    private var requested: String?
    private var installed: String?
    var showLauncher: () -> Void = {}
    var status: (String) -> Void = { _ in }
    var changed: (String, Bool) -> Void = { _, _ in }
    var available: Bool { service != nil }
    private var enabled: Bool { service?.status == .enabled }
    var backgroundState: NSControl.StateValue {
        if enabled { return agentReady && requested == installed && link != nil ? .on : .mixed }
        return service?.status == .requiresApproval ? .mixed : .off
    }
    var activeSpec: HotKeySpec? {
        local.current ?? (agentReady ? installed.flatMap(HotKeySpec.launcher) : nil)
    }

    convenience init(local: HotKeyManager) { self.init(local: local, service: LoginItem()) }

    init(local: HotKeyManager, service: ShortcutBackground?) {
        self.local = local
        self.service = service
        super.init()
        NotificationCenter.default.addObserver(self, selector: #selector(willTerminate(_:)),
            name: NSApplication.willTerminateNotification, object: nil)
    }

    @objc private func willTerminate(_ notification: Notification) { disconnect() }

    deinit { approvalProbe?.invalidate() }

    private final class Client: NSObject, ShortcutClient {
        weak var owner: ShortcutLink?
        weak var connection: NSXPCConnection?

        func shortcut(pressed: Bool) {
            if pressed { enqueue(.toggle) }
        }

        func showLauncher() { enqueue(.show) }

        private func enqueue(_ intent: LauncherShortcutIntent) {
            DispatchQueue.main.async {
                guard let owner = self.owner, let connection = self.connection,
                      owner.link === connection, owner.agentReady else { return }
                switch intent {
                case .show: owner.showLauncher()
                case .toggle: owner.local.onPressed?()
                }
            }
        }
    }

    // System Settings can grant access after register() returns, while the
    // non-activating launcher never becomes the foreground application.
    func refreshService() {
        guard let service, let requested, observedStatus != service.status else { return }
        install(requested)
    }

    private func observeApproval() {
        observedStatus = service?.status
        guard observedStatus == .requiresApproval else {
            approvalProbe?.invalidate()
            approvalProbe = nil
            return
        }
        guard approvalProbe == nil else { return }
        let timer = Timer(timeInterval: 1, repeats: true) { [weak self] _ in self?.refreshService() }
        timer.tolerance = 0.15
        RunLoop.main.add(timer, forMode: .common)
        approvalProbe = timer
    }

    func toggle() {
        guard let service, !retiring else { return }
        if enabled || service.status == .requiresApproval {
            retiring = true
            agentReady = false
            revision &+= 1
            let token = revision
            let finish: () -> Void = { [weak self] in
                DispatchQueue.main.async { self?.finishRetirement(token) }
            }
            guard let agent = link?.remoteObjectProxyWithErrorHandler({ _ in finish() }) as? ShortcutAgent
            else { finishRetirement(token); return }
            agent.retire(reply: finish)
            DispatchQueue.main.asyncAfter(deadline: .now() + 2) { [weak self] in
                self?.finishRetirement(token)
            }
        } else {
            do { try service.register() }
            catch {
                // ServiceManagement may report launch denied while awaiting approval.
                guard service.status == .requiresApproval else { status(error.localizedDescription); return }
            }
            if service.status == .requiresApproval { service.openApproval() }
            if let requested { install(requested) }
        }
    }

    private func finishRetirement(_ token: Int) {
        guard retiring, revision == token else { return }
        retiring = false
        dropConnection()
        do { try service?.unregister() }
        catch { status(error.localizedDescription) }
        // The peer may have released its key even when the OS refused to
        // unregister. Reacquire according to the service's actual status.
        guard let requested else { return }
        if enabled { install(requested) }
        else {
            observeApproval()
            installLocal(requested, waitingForRelease: 4)
        }
    }

    func disconnect() {
        approvalProbe?.invalidate()
        approvalProbe = nil
        observedStatus = nil
        requested = nil
        reconnect = ShortcutReconnect()
        // Quitting during an explicit opt-out must still remove the login
        // item. An ordinary quit leaves the background registration alone.
        if retiring { finishRetirement(revision) } else { dropConnection() }
    }

    private func dropConnection() {
        revision &+= 1
        agentReady = false
        let previous = link
        link = nil
        previous?.invalidate()
    }

    private func registrationResult(_ shortcut: String, success: Bool) {
        if success {
            installed = shortcut
        } else if let installed {
            requested = installed
        }
        changed(shortcut, success)
    }

    private static func isDisabledShortcut(_ shortcut: String) -> Bool {
        let trimmed = shortcut.trimmingCharacters(in: .whitespacesAndNewlines).lowercased()
        return trimmed.isEmpty || trimmed == "none"
    }

    private func installLocal(_ shortcut: String, retrying: Bool = false, waitingForRelease: Int = 0) {
        if Self.isDisabledShortcut(shortcut) {
            local.unregister()
            registrationResult("none", success: true)
            return
        }
        guard let spec = HotKeySpec.launcher(shortcut) else { return }
        let success = local.register(spec: spec)
        // unregister() does not wait for process exit. Give the old agent
        // a bounded window to relinquish its Carbon registration.
        if !success, waitingForRelease > 0, local.lastError == OSStatus(eventHotKeyExistsErr) {
            let token = revision
            DispatchQueue.main.asyncAfter(deadline: .now() + 0.25) { [weak self] in
                guard let self, self.revision == token, self.requested == shortcut else { return }
                if self.enabled { self.install(shortcut) }
                else { self.installLocal(shortcut, waitingForRelease: waitingForRelease - 1) }
            }
            return
        }
        // During reconnection an existing helper can still own the key.
        if retrying && (!success || installed == shortcut) { return }
        registrationResult(shortcut, success: success)
    }

    private func connectionLost(_ connection: NSXPCConnection) {
        guard link === connection else { return }
        if retiring { finishRetirement(revision); return }
        dropConnection()
        observeApproval()
        guard let requested else { return }
        let delay = enabled ? reconnect.nextDelay() : nil
        let token = revision
        installLocal(requested, retrying: delay != nil, waitingForRelease: enabled ? 0 : 4)
        guard let delay else { return }
        DispatchQueue.main.asyncAfter(deadline: .now() + delay) { [weak self] in
            guard let self, self.revision == token, self.link == nil, self.enabled,
                  self.requested == requested else { return }
            self.connect(requested)
        }
    }

    func install(_ shortcut: String) {
        if Self.isDisabledShortcut(shortcut) {
            let disabled = "none"
            if retiring { requested = disabled; return }
            observeApproval()
            local.unregister()
            requested = disabled
            reconnect = ShortcutReconnect()
            if enabled, let link, agentReady,
               let agent = link.remoteObjectProxyWithErrorHandler({ _ in }) as? ShortcutAgent {
                agent.register(shortcut: disabled) { _ in }
            }
            registrationResult(disabled, success: true)
            return
        }
        guard let spec = HotKeySpec.launcher(shortcut) else {
            changed(shortcut, false)
            return
        }
        if retiring { requested = shortcut; return }
        observeApproval()
        // A confirmed A must supersede an in-flight B on A → B → A. A
        // remembered preference alone does not imply a live registration.
        if requested == shortcut, installed == shortcut {
            if enabled && link != nil && agentReady { return }
            if !enabled && link == nil && local.current == spec { return }
        }
        requested = shortcut
        reconnect = ShortcutReconnect()
        connect(shortcut)
    }

    private func connect(_ shortcut: String) {
        guard enabled, let endpoint = service?.endpoint() else {
            let previousAgent = link != nil
            dropConnection()
            installLocal(shortcut, waitingForRelease: previousAgent ? 4 : 0)
            return
        }
        revision &+= 1
        agentReady = false
        let nonce = revision
        let connection = link ?? endpoint.connect()
        let fallback: () -> Void = { [weak self, weak connection] in
            DispatchQueue.main.async {
                guard let self, let connection, self.link === connection, self.revision == nonce else { return }
                self.connectionLost(connection)
            }
        }
        if link == nil {
            link = connection
            connection.exportedInterface = NSXPCInterface(with: ShortcutClient.self)
            let client = Client()
            client.owner = self
            client.connection = connection
            connection.exportedObject = client
            connection.remoteObjectInterface = NSXPCInterface(with: ShortcutAgent.self)
            connection.invalidationHandler = { [weak self, weak connection] in
                DispatchQueue.main.async {
                    guard let self, let connection else { return }
                    self.connectionLost(connection)
                }
            }
            connection.interruptionHandler = { [weak connection] in connection?.invalidate() }
            connection.resume()
        }
        guard let agent = connection.remoteObjectProxyWithErrorHandler({ _ in fallback() }) as? ShortcutAgent
        else { fallback(); return }
        DispatchQueue.main.asyncAfter(deadline: .now() + 2) { [weak self, weak connection] in
            guard let self, let connection, self.revision == nonce, !self.agentReady else { return }
            self.connectionLost(connection)
        }
        agent.hello(path: Bundle.main.bundleURL.path) { build in
            DispatchQueue.main.async {
                guard self.revision == nonce, self.link === connection else { return }
                guard build == endpoint.build else {
                    fallback()
                    return
                }
                // Only release a local key in advance if the agent needs that exact key.
                let localSpec = self.local.current
                let transferred = localSpec != nil && localSpec == HotKeySpec.parse(shortcut)
                if transferred { self.local.unregister() }
                agent.register(shortcut: shortcut) { success in
                    DispatchQueue.main.async {
                        guard self.revision == nonce, self.link === connection else { return }
                        // Both acceptance and rejection complete this attempt.
                        // A late timeout must never turn a conflict into a retry loop.
                        self.revision &+= 1
                        guard self.enabled else { self.install(shortcut); return }
                        if success {
                            self.local.unregister()
                        } else if transferred, let localSpec {
                            self.local.register(spec: localSpec)
                        }
                        self.reconnect = ShortcutReconnect()
                        self.agentReady = success
                        if success { agent.ready() }
                        self.registrationResult(shortcut, success: success)
                        if !success, let previous = self.installed, previous != shortcut,
                           self.requested == previous, !self.retiring {
                            self.install(previous)
                        }
                    }
                }
            }
        }
    }
}
