import AppKit
import ServiceManagement
import XCTest
@testable import SkydiveKit

final class ShortcutAgentTests: XCTestCase {
    /// Use a real, anonymous XPC channel without changing login items or
    /// opening System Settings. Keep the reply so the caller controls order.
    private final class Background: NSObject, NSXPCListenerDelegate, ShortcutBackground, ShortcutAgent {
        let listener = NSXPCListener.anonymous()
        var status: SMAppService.Status = .enabled
        var request: (String, @escaping (Bool) -> Void) -> Void = { _, reply in reply(true) }
        var onReady: () -> Void = {}
        var onRetire: (@escaping () -> Void) -> Void = { reply in reply() }
        var approvalOpened = false
        var refusesUnregister = false
        var unregisterCount = 0

        override init() {
            super.init()
            listener.delegate = self
            listener.resume()
        }

        func register() throws {
            status = .requiresApproval
            throw CocoaError(.executableNotLoadable)
        }
        func openApproval() { approvalOpened = true }
        func unregister() throws {
            unregisterCount += 1
            if refusesUnregister { throw CocoaError(.fileWriteNoPermission) }
            status = .notRegistered
        }

        func endpoint() -> (build: String, connect: () -> NSXPCConnection)? {
            ("test", { NSXPCConnection(listenerEndpoint: self.listener.endpoint) })
        }

        func listener(_ listener: NSXPCListener, shouldAcceptNewConnection connection: NSXPCConnection) -> Bool {
            connection.exportedInterface = NSXPCInterface(with: ShortcutAgent.self)
            connection.exportedObject = self
            connection.resume()
            return true
        }

        func hello(path: String, reply: @escaping (String?) -> Void) { reply("test") }
        func register(shortcut: String, reply: @escaping (Bool) -> Void) {
            DispatchQueue.main.async { self.request(shortcut, reply) }
        }
        func ready() { DispatchQueue.main.async { self.onReady() } }
        func retire(reply: @escaping () -> Void) { DispatchQueue.main.async { self.onRetire(reply) } }
    }

    @MainActor
    func testLatestRequestWinsWhenSecondRegistrationRepliesAfterThird() {
        let peer = Background()
        let link = ShortcutLink(local: HotKeyManager(), service: peer)
        defer { link.disconnect(); peer.listener.invalidate() }
        let a = "Command+Shift+Space", b = "Option+Space"
        let initial = expectation(description: "Initial A")
        let pending = expectation(description: "B arrived")
        let final = expectation(description: "Final A")
        var applied: [String] = []
        var requests: [String] = []
        var late: ((Bool) -> Void)?
        peer.request = { shortcut, reply in
            requests.append(shortcut)
            if shortcut == b { late = reply; pending.fulfill() }
            else { reply(true) }
        }
        link.changed = { shortcut, success in
            XCTAssertTrue(success)
            applied.append(shortcut)
            if applied.count == 1 { initial.fulfill() } else { final.fulfill() }
        }
        link.install(a)
        wait(for: [initial], timeout: 2)
        link.install(a)
        link.install(b)
        wait(for: [pending], timeout: 2)
        XCTAssertEqual(link.backgroundState, .mixed)
        link.install(a)
        wait(for: [final], timeout: 2)
        late?(true)
        let stale = expectation(description: "Ignore stale B")
        stale.isInverted = true
        link.changed = { _, _ in stale.fulfill() }
        wait(for: [stale], timeout: 0.12)
        XCTAssertEqual(link.activeSpec, HotKeySpec.launcher(a))
        XCTAssertEqual(link.backgroundState, .on)
        XCTAssertEqual(requests, [a, b, a])
        XCTAssertEqual(applied, [a, a])
    }

    @MainActor
    func testPendingApprovalHandsOffWithoutChangingShortcutAndCanRevoke() throws {
        guard ProcessInfo.processInfo.environment["SKYDIVE_TEST_HOT_KEYS"] == "1" else {
            throw XCTSkip("Requires an isolated macOS desktop")
        }
        let peer = Background(), local = HotKeyManager()
        peer.status = .notRegistered
        let link = ShortcutLink(local: local, service: peer)
        defer { link.disconnect(); local.unregister(); peer.listener.invalidate() }
        let key = "Control+Option+Shift+Command+F10"
        let spec = try XCTUnwrap(HotKeySpec.launcher(key))
        link.install(key)
        guard local.current == spec else { throw XCTSkip("Test combination unavailable") }
        let registered = expectation(description: "Deferred request")
        let active = expectation(description: "Ready after acknowledgement")
        var deferred: ((Bool) -> Void)?
        peer.request = { shortcut, reply in
            XCTAssertEqual(shortcut, key)
            deferred = reply
            registered.fulfill()
        }
        peer.onReady = { active.fulfill() }
        link.toggle()
        XCTAssertTrue(peer.approvalOpened)
        XCTAssertEqual(link.backgroundState, .mixed)
        XCTAssertEqual(local.current, spec)
        peer.status = .enabled
        wait(for: [registered], timeout: 3)
        XCTAssertEqual(link.backgroundState, .mixed)
        deferred?(true)
        wait(for: [active], timeout: 2)
        XCTAssertEqual(link.backgroundState, .on)
        XCTAssertNil(local.current)
        XCTAssertEqual(link.activeSpec, spec)
        peer.status = .requiresApproval
        link.refreshService()
        XCTAssertEqual(link.backgroundState, .mixed)
        XCTAssertEqual(local.current, spec)
        link.toggle()
        XCTAssertEqual(link.backgroundState, .off)
        // A lost local registration must be retried even for the same key.
        local.unregister()
        link.install(key)
        XCTAssertEqual(local.current, spec)
    }

    @MainActor
    func testRejectionDoesNotBecomeAConnectionTimeout() {
        let peer = Background()
        let link = ShortcutLink(local: HotKeyManager(), service: peer)
        defer { link.disconnect(); peer.listener.invalidate() }
        let rejected = expectation(description: "Registration denied")
        let retried = expectation(description: "No unsolicited retries")
        retried.isInverted = true
        var requests = 0
        peer.request = { _, reply in
            requests += 1
            if requests > 1 { retried.fulfill() }
            reply(false)
        }
        link.changed = { _, success in
            XCTAssertFalse(success)
            rejected.fulfill()
        }
        link.install("Control+Option+Shift+Command+F10")
        wait(for: [rejected], timeout: 2)
        wait(for: [retried], timeout: 3.25)
        XCTAssertNil(link.activeSpec)
        XCTAssertEqual(link.backgroundState, .mixed)
    }

    @MainActor
    func testSilentRetireEventuallyUnregistersAndAppliesNewestLocalKey() throws {
        guard ProcessInfo.processInfo.environment["SKYDIVE_TEST_HOT_KEYS"] == "1" else {
            throw XCTSkip("Requires an isolated macOS desktop")
        }
        let peer = Background(), local = HotKeyManager()
        let link = ShortcutLink(local: local, service: peer)
        defer { link.disconnect(); local.unregister(); peer.listener.invalidate() }
        let active = expectation(description: "Agent ready")
        let restored = expectation(description: "Local registration after timeout")
        let key = "Control+Option+Shift+Command+F11"
        var late: (() -> Void)?
        peer.onReady = { active.fulfill() }
        peer.onRetire = { late = $0 }
        link.install("Control+Option+Shift+Command+F10")
        wait(for: [active], timeout: 2)
        link.changed = { value, success in
            XCTAssertTrue(success)
            XCTAssertEqual(value, key)
            restored.fulfill()
        }
        link.toggle()
        link.install(key)
        wait(for: [restored], timeout: 3)
        XCTAssertEqual(peer.unregisterCount, 1)
        XCTAssertEqual(link.backgroundState, .off)
        XCTAssertEqual(local.current, HotKeySpec.launcher(key))
        late?()
    }

    @MainActor
    func testSameKeyBecomesLocalAfterTheHelperExitsAsynchronously() throws {
        guard ProcessInfo.processInfo.environment["SKYDIVE_TEST_HOT_KEYS"] == "1" else {
            throw XCTSkip("Requires an isolated macOS desktop")
        }
        let peer = Background(), local = HotKeyManager()
        let oldOwner = HotKeyManager(signature: 0x53414754)
        let link = ShortcutLink(local: local, service: peer)
        defer { link.disconnect(); local.unregister(); oldOwner.unregister(); peer.listener.invalidate() }
        let key = "Control+Option+Shift+Command+F10"
        let spec = try XCTUnwrap(HotKeySpec.launcher(key))
        guard oldOwner.register(spec: spec) else { throw XCTSkip("Test combination unavailable") }
        let active = expectation(description: "Helper has the shortcut")
        peer.onReady = { active.fulfill() }
        link.install(key)
        wait(for: [active], timeout: 2)
        let restored = expectation(description: "Local acquired same key")
        peer.onRetire = { reply in
            reply()
            DispatchQueue.main.asyncAfter(deadline: .now() + 0.1) { oldOwner.unregister() }
        }
        link.changed = { shortcut, success in
            XCTAssertEqual(shortcut, key)
            XCTAssertTrue(success)
            restored.fulfill()
        }
        link.toggle()
        wait(for: [restored], timeout: 2)
        XCTAssertEqual(local.current, spec)
        XCTAssertEqual(link.backgroundState, .off)
    }

    @MainActor
    func testFailedRetirementMustReacquireAndAStaleReplyCannotRetireANewConnection() {
        let peer = Background()
        let link = ShortcutLink(local: HotKeyManager(), service: peer)
        defer { link.disconnect(); peer.listener.invalidate() }
        let key = "Command+Shift+Space"
        let initial = expectation(description: "Ready")
        peer.onReady = { initial.fulfill() }
        link.install(key)
        wait(for: [initial], timeout: 2)
        let failed = expectation(description: "System refused removal")
        let reacquired = expectation(description: "New acknowledgement")
        peer.refusesUnregister = true
        link.status = { _ in
            XCTAssertEqual(link.backgroundState, .mixed)
            XCTAssertNil(link.activeSpec)
            failed.fulfill()
        }
        peer.onReady = { reacquired.fulfill() }
        link.toggle()
        wait(for: [failed, reacquired], timeout: 2, enforceOrder: true)
        XCTAssertEqual(link.backgroundState, .on)
        let pending = expectation(description: "Delayed release")
        var late: (() -> Void)?
        peer.onRetire = { reply in late = reply; pending.fulfill() }
        link.toggle()
        wait(for: [pending], timeout: 2)
        peer.refusesUnregister = false
        link.disconnect()
        XCTAssertEqual(peer.status, .notRegistered)
        XCTAssertEqual(peer.unregisterCount, 2)
        peer.status = .enabled
        let ready = expectation(description: "New connection")
        peer.onReady = { ready.fulfill() }
        link.install(key)
        wait(for: [ready], timeout: 2)
        late?()
        let unexpected = expectation(description: "No stale removal")
        unexpected.isInverted = true
        link.status = { _ in unexpected.fulfill() }
        wait(for: [unexpected], timeout: 0.12)
        XCTAssertEqual(peer.unregisterCount, 2)
        XCTAssertEqual(link.backgroundState, .on)
        link.disconnect()
        XCTAssertEqual(peer.status, .enabled)
    }

    func testUntrustedPathsAndRegistrationsRejectedOverXPC() throws {
        let bundle = Bundle.main.bundleURL
        let agent = ShortcutService(companion: bundle, host: bundle)
        let listener = NSXPCListener.anonymous()
        listener.delegate = agent
        listener.resume()
        defer { listener.invalidate() }
        let conn = NSXPCConnection(listenerEndpoint: listener.endpoint)
        conn.remoteObjectInterface = NSXPCInterface(with: ShortcutAgent.self)
        conn.resume()
        defer { conn.invalidate() }
        let remote = try XCTUnwrap(conn.remoteObjectProxyWithErrorHandler { XCTFail($0.localizedDescription) } as? ShortcutAgent)
        let done = expectation(description: "complete")
        remote.hello(path: "/wrong.app") { build in
            XCTAssertNil(build)
            remote.register(shortcut: "Option+Space") { success in
                XCTAssertFalse(success)
                remote.hello(path: bundle.path) { build in
                    XCTAssertNotNil(build)
                    remote.register(shortcut: "Space") { success in
                        XCTAssertFalse(success)
                        done.fulfill()
                    }
                }
            }
        }
        wait(for: [done], timeout: 3)
        withExtendedLifetime(agent) {}
    }

    func testStandaloneHasNoBackgroundHost() {
        XCTAssertNil(ShortcutIdentity.host(of: URL(fileURLWithPath: "/Applications/LingerSkydiveOverlay.app")))
    }
}
