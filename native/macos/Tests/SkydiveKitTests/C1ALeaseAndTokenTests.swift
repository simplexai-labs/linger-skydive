import CoreGraphics
import Darwin
import Foundation
import XCTest
@testable import SkydiveKit

@available(macOS 14.0, *)
final class C1ALeaseAndTokenTests: XCTestCase {
    func testControlTokenLoaderReadsOneShotPipeFDAndClosesItAndRejectsOversizeAndDirectoryFD() throws {
        var fds: [Int32] = [0, 0]
        XCTAssertEqual(Darwin.pipe(&fds), 0)
        let readFD = fds[0]
        let writeFD = fds[1]

        let expectedToken = "fd-secret-token-0123456789abcdef0123456789abcdef"
        expectedToken.withCString { cstr in
            _ = Darwin.write(writeFD, cstr, strlen(cstr))
        }
        _ = Darwin.close(writeFD)

        let loaded = try ControlTokenLoader.load(environment: [
            "SKYDIVE_CONTROL_TOKEN_FD": String(readFD),
        ])
        XCTAssertEqual(loaded, expectedToken)
        // Verify readFD was closed immediately after one-shot consumption [D1-05]
        XCTAssertEqual(Darwin.fcntl(readFD, F_GETFD), -1)
        XCTAssertEqual(errno, EBADF)

        // Oversized payload (> 4096 bytes) must fail closed with .tokenTooLarge
        var oversizeFDs: [Int32] = [0, 0]
        XCTAssertEqual(Darwin.pipe(&oversizeFDs), 0)
        let oversized = [UInt8](repeating: 0x61, count: ControlTokenLoader.maxTokenBytes + 128)
        oversized.withUnsafeBytes { ptr in
            _ = Darwin.write(oversizeFDs[1], ptr.baseAddress, ptr.count)
        }
        _ = Darwin.close(oversizeFDs[1])
        XCTAssertThrowsError(
            try ControlTokenLoader.load(environment: [
                "SKYDIVE_CONTROL_TOKEN_FD": String(oversizeFDs[0]),
            ])
        ) { err in
            guard case ControlTokenError.tokenTooLarge = err else {
                XCTFail("Expected tokenTooLarge, got \(err)")
                return
            }
        }
        XCTAssertEqual(Darwin.fcntl(oversizeFDs[0], F_GETFD), -1)

        // Directory FD must fail closed with .invalidTokenFD
        let dirFD = Darwin.open("/tmp", O_RDONLY)
        XCTAssertGreaterThanOrEqual(dirFD, 0)
        XCTAssertThrowsError(
            try ControlTokenLoader.load(environment: [
                "SKYDIVE_CONTROL_TOKEN_FD": String(dirFD),
            ])
        ) { err in
            XCTAssertEqual(err as? ControlTokenError, .invalidTokenFD(dirFD))
        }
        XCTAssertEqual(Darwin.fcntl(dirFD, F_GETFD), -1)
    }

    func testSelfExclusionHelperExcludesFloatingPIPWindowShareAndVoiceWindows() {
        // 1. LingerWindowShare.app (FloatingPIP WHI-1740) excluded by bundle ID
        XCTAssertTrue(
            SelfExclusionHelper.shouldExcludeWindow(
                windowID: 101,
                owningPID: 5001,
                owningBundleID: "com.heylinger.window-share",
                windowLayer: 0,
                hostParentPID: 4000,
                explicitWindowIDs: []
            )
        )

        // 2. Explicit VoiceWindow ID excluded even if layer == 0
        XCTAssertTrue(
            SelfExclusionHelper.shouldExcludeWindow(
                windowID: 777,
                owningPID: 4000,
                owningBundleID: "com.simplexai.linger.desktop.preview",
                windowLayer: 0,
                hostParentPID: 4000,
                explicitWindowIDs: [777, 888]
            )
        )

        // 3. Floating Electron panel (windowLayer > 0) owned by hostParentPID excluded automatically
        XCTAssertTrue(
            SelfExclusionHelper.shouldExcludeWindow(
                windowID: 778,
                owningPID: 4000,
                owningBundleID: "com.simplexai.linger.desktop.preview",
                windowLayer: 3,
                hostParentPID: 4000,
                explicitWindowIDs: []
            )
        )

        // 4. Normal main workspace window (windowLayer == 0) of host or third-party app NOT excluded unless explicit
        XCTAssertFalse(
            SelfExclusionHelper.shouldExcludeWindow(
                windowID: 779,
                owningPID: 4000,
                owningBundleID: "com.simplexai.linger.desktop.preview",
                windowLayer: 0,
                hostParentPID: 4000,
                explicitWindowIDs: [888]
            )
        )
        XCTAssertFalse(
            SelfExclusionHelper.shouldExcludeWindow(
                windowID: 780,
                owningPID: 6123,
                owningBundleID: "com.apple.Safari",
                windowLayer: 3,
                hostParentPID: 4000,
                explicitWindowIDs: []
            )
        )

        // 5. Display filter `exceptingWindows` MUST omit windows whose owning application
        // is already in `excludingApplications` (`excludedApplicationPIDs` / `excludedApplicationBundleIDs`),
        // otherwise Apple's SCContentFilter toggles `FloatingPIP` (`LingerWindowShare`) BACK into capture!
        XCTAssertFalse(
            SelfExclusionHelper.shouldExceptWindowInDisplayFilter(
                windowID: 101,
                owningPID: 5001,
                owningBundleID: "com.heylinger.window-share",
                windowLayer: 3,
                excludedApplicationPIDs: [5001],
                excludedApplicationBundleIDs: ["com.heylinger.window-share"],
                hostParentPID: 4000,
                explicitWindowIDs: [101, 777]
            )
        )
        // Meanwhile, Electron host's VoiceWindow (PID 4000, NOT in excludedApplicationPIDs) IS passed
        // in `exceptingWindows` so SCContentFilter excludes it while capturing normal desktop apps.
        XCTAssertTrue(
            SelfExclusionHelper.shouldExceptWindowInDisplayFilter(
                windowID: 777,
                owningPID: 4000,
                owningBundleID: "com.simplexai.linger.desktop.preview",
                windowLayer: 3,
                excludedApplicationPIDs: [5001],
                excludedApplicationBundleIDs: ["com.heylinger.window-share"],
                hostParentPID: 4000,
                explicitWindowIDs: [101, 777]
            )
        )
    }

    func testBackgroundExceptsOnlyTheIncludedProcessAndRejectsMalformedExclusionChanges() {
        for pid: pid_t? in [nil, 100, 200] {
            let omit = SelfExclusionHelper.shouldExceptWindowInDisplayFilter(
                windowID: 888, owningPID: pid, owningBundleID: "test.bundle", windowLayer: 0,
                excludedApplicationPIDs: [], includedApplicationPID: 100, explicitWindowIDs: [888])
            XCTAssertEqual(omit, pid == 100)
        }
        XCTAssertNil(SkydiveCoordinator.parseExcludedWindowIDs(nil))
        XCTAssertNil(SkydiveCoordinator.parseExcludedWindowIDs(.array([.int(888), .double(3.5)])))
        XCTAssertNil(SkydiveCoordinator.parseExcludedWindowIDs(.array([.int(0)])))
        XCTAssertEqual(SkydiveCoordinator.parseExcludedWindowIDs(.array([.int(888), .int(888)])), [888])
        XCTAssertEqual(SkydiveCoordinator.parseExcludedWindowIDs(.array([])), [])
    }

    func testCaptureExclusionsBindEpochToTheActualFilterAndRejectReplay() throws {
        let first = try XCTUnwrap(SkydiveCoordinator.parseExclusions(.array([.int(12)]), epoch: .int(0)))
        let second = CaptureWindowExclusions(ids: [12], epoch: 1)
        XCTAssertTrue(first.accepts(second, newSession: false))
        XCTAssertFalse(second.accepts(first, newSession: false))
        XCTAssertFalse(second.accepts(.init(ids: [], epoch: 1), newSession: false))
        XCTAssertFalse(second.accepts(.init(ids: [], epoch: nil), newSession: false))
        XCTAssertTrue(second.accepts(first, newSession: true))
        for invalid: JSONValue in [.string("0"), .int(-1), .double(0.5), .int(9_007_199_254_740_992)] {
            XCTAssertNil(SkydiveCoordinator.parseExclusions(.array([]), epoch: invalid))
        }
        var metadata: [String: JSONValue] = [:]
        first.stamp(&metadata)
        XCTAssertEqual(metadata["exclusion_epoch"], .int(0))
        let unchanged = metadata
        second.stamp(&metadata)
        XCTAssertEqual(metadata["exclusion_epoch"], .int(1))
        XCTAssertEqual(unchanged["exclusion_epoch"], .int(0))
        var legacy: [String: JSONValue] = [:]
        CaptureWindowExclusions(ids: [], epoch: nil).stamp(&legacy)
        XCTAssertNil(legacy["exclusion_epoch"])
    }

    func testWireLeaseRespectsNegotiatedCapabilitiesAndSessionRotation() {
        let coordinator = SkydiveCoordinator(socketPath: "/tmp/offline", authToken: "fixture", shouldExitOnStop: false)
        let caps: JSONValue = .array([.string("lease.actuator_epoch")])
        func create(_ id: String, negotiated: JSONValue) {
            coordinator.handleEnvelopeForTesting(.init(type: "session.created", id: "created", seq: 1, ts: 0, data: [
                "session_id": .string(id), "capabilities": caps, "negotiated_capabilities": negotiated,
                "mode": .string("dry-run"), "visible": .bool(false), "exclusion_epoch": .int(0)
            ]))
        }
        func lease(_ id: String) {
            coordinator.handleEnvelopeForTesting(.init(type: "session.lease", id: "lease", seq: 2, ts: 0, data: [
                "session_id": .string(id), "owner": .string("computer-daemon"), "lease_id": .string("l"),
                "epoch": .int(3), "expires_at_ms": .double(Date().timeIntervalSince1970 * 1_000 + 10_000)
            ]))
        }
        lease("s")
        XCTAssertNil(coordinator.currentActuatorLeaseStateForTesting().owner)
        create("s", negotiated: .array([]))
        lease("s")
        XCTAssertNil(coordinator.currentActuatorLeaseStateForTesting().owner)
        create("s", negotiated: caps)
        lease("s")
        XCTAssertEqual(coordinator.currentActuatorLeaseStateForTesting().owner, "computer-daemon")
        create("next", negotiated: caps)
        lease("s")
        XCTAssertNil(coordinator.currentActuatorLeaseStateForTesting().owner)
        lease("next")
        XCTAssertEqual(coordinator.currentActuatorLeaseStateForTesting().epoch, 3)
        coordinator.stop()
        XCTAssertNil(coordinator.currentActuatorLeaseStateForTesting().owner)
    }

    func testOnlyNegotiatedSameSessionSnapshotsCanAuthorizeInput() {
        var state = SessionActuatorLease()
        func grant(_ epoch: Int64, owner: String = "skydive", session: String = "s",
                   lease: String = "l", expiry: Double = 200) -> ActuatorLeaseSnapshot {
            .init(sessionId: session, owner: owner, leaseId: lease, epoch: epoch, expiresAtMs: expiry)
        }
        func input(_ epoch: Int64?, mode: SkydiveMode = .drive, verb: String = "click") -> ComputerCommandsPayload {
            .init(cmdId: "c", mode: mode, frameSeq: 3, frameGen: 1, leaseEpoch: epoch,
                  cmds: [.init(line: verb, verb: verb)])
        }
        let caps = [JSONValue.string("lease.actuator_epoch")]
        XCTAssertFalse(state.accept(grant(1), nowMs: 100))
        state.configure(sessionId: "s", capabilities: [])
        XCTAssertFalse(state.accept(grant(1), nowMs: 100))
        state.configure(sessionId: "s", capabilities: caps)
        XCTAssertEqual(state.failure(input(nil), nowMs: 100), .staleLeaseEpoch)
        XCTAssertEqual(state.failure(input(1), nowMs: 100), .staleLeaseEpoch)
        XCTAssertFalse(state.accept(grant(1, session: "other"), nowMs: 100))
        XCTAssertFalse(state.accept(grant(1, expiry: 100), nowMs: 100))
        XCTAssertFalse(state.accept(grant(1, expiry: .infinity), nowMs: 100))
        XCTAssertFalse(state.accept(grant(0), nowMs: 100))
        XCTAssertTrue(state.accept(grant(2), nowMs: 100))
        for mode in [SkydiveMode.drive, .background] {
            for verb in ["click", "hold", "press", "type", "open", "focus", "menu", "set_value", "release"] {
                XCTAssertNil(state.failure(input(2, mode: mode, verb: verb), nowMs: 100))
                for epoch: Int64? in [nil, 1, 3] {
                    XCTAssertEqual(state.failure(input(epoch, mode: mode, verb: verb), nowMs: 100), .staleLeaseEpoch)
                }
                XCTAssertEqual(state.failure(input(2, mode: mode, verb: verb), nowMs: 200), .staleLeaseEpoch)
            }
        }
        XCTAssertFalse(state.accept(grant(1), nowMs: 110))
        XCTAssertFalse(state.accept(grant(2, lease: "other", expiry: 220), nowMs: 110))
        XCTAssertFalse(state.accept(grant(2, owner: "computer-daemon", expiry: 220), nowMs: 110))
        XCTAssertTrue(state.accept(grant(2, expiry: 220), nowMs: 110))
        XCTAssertNil(state.failure(input(2), nowMs: 201))
        XCTAssertFalse(state.accept(grant(2, expiry: 250), nowMs: 220))
        XCTAssertTrue(state.accept(grant(3, owner: "computer-daemon", expiry: 280), nowMs: 220))
        XCTAssertEqual(state.failure(input(4), nowMs: 225), .leasePreempted)
        XCTAssertEqual(state.snapshot?.epoch, 3)
        XCTAssertTrue(state.accept(grant(4, expiry: 300), nowMs: 225))
        state.configure(sessionId: "s", capabilities: caps)
        XCTAssertNil(state.failure(input(4), nowMs: 225))
        state.configure(sessionId: "other", capabilities: caps)
        XCTAssertNil(state.snapshot)
        XCTAssertFalse(state.accept(grant(5, expiry: 310), nowMs: 230))
        XCTAssertTrue(state.accept(grant(1, session: "other", expiry: 330), nowMs: 230))
        state.configure(sessionId: nil, capabilities: nil)
        XCTAssertNil(state.snapshot)
    }

    func testLeasePreemptionAllowsOnlyStrictCleanupAndReadOnlyActions() {
        var state = SessionActuatorLease()
        state.configure(sessionId: "s", capabilities: [.string("lease.actuator_epoch")])
        let release = ComputerCommand(line: "release all", verb: "release", args: [.string("all")])
        for mode in [SkydiveMode.drive, .background] {
            func batch(_ cmds: [ComputerCommand], updates: [StreamingCommandUpdate]? = nil) -> ComputerCommandsPayload {
                .init(cmdId: "c", mode: mode, frameSeq: 1, frameGen: 1, cmds: cmds, streamUpdates: updates)
            }
            XCTAssertNil(state.failure(batch([release]), nowMs: 100))
            XCTAssertNil(state.failure(batch([.init(line: "inspect", verb: "inspect")]), nowMs: 100))
            XCTAssertEqual(state.failure(batch([release, release]), nowMs: 100), .staleLeaseEpoch)
            for op: StreamCommandOp in [.begin, .delta, .ready, .cancelled] {
                let update = StreamingCommandUpdate(op: op, commandId: "c", commandType: "type")
                XCTAssertEqual(state.failure(batch([release], updates: [update]), nowMs: 100), .staleLeaseEpoch)
            }
        }
    }

    func testExitRecoveryRequiresExclusiveDeviceAndQuietSamplesWithoutReleasingHumanInputs() throws {
        let path = try XCTUnwrap(realpath(FileManager.default.temporaryDirectory.path, nil))
        defer { free(path) }
        let root = URL(fileURLWithPath: String(cString: path)).appendingPathComponent(UUID().uuidString)
        try FileManager.default.createDirectory(at: root, withIntermediateDirectories: false)
        defer { try? FileManager.default.removeItem(at: root) }
        let probe = DesktopActuatorFileLock(cachesRoot: root)
        let other = DesktopActuatorFileLock(cachesRoot: root)
        let quiet = { DesktopActuatorFileLock.inputsAreUp(buttons: 0, flags: [], keyDown: { _ in false }) }
        XCTAssertTrue(other.acquire())
        XCTAssertFalse(probe.verifyIdle(allowed: { true }, quiet: quiet, pause: {}))
        other.release()
        XCTAssertFalse(probe.verifyIdle(allowed: { false }, quiet: quiet, pause: {}))
        XCTAssertFalse(DesktopActuatorFileLock.inputsAreUp(buttons: 1, flags: [], keyDown: { _ in false }))
        XCTAssertFalse(DesktopActuatorFileLock.inputsAreUp(buttons: 0, flags: [.maskShift], keyDown: { _ in false }))
        XCTAssertFalse(DesktopActuatorFileLock.inputsAreUp(buttons: 0, flags: [], keyDown: { $0 == 126 }))
        var allowed = true
        XCTAssertFalse(probe.verifyIdle(allowed: { allowed }, quiet: quiet, pause: { allowed = false }))
        var up = true
        XCTAssertFalse(probe.verifyIdle(allowed: { true }, quiet: { up }, pause: { up = false }))
        XCTAssertTrue(probe.verifyIdle(allowed: { true }, quiet: quiet, pause: { XCTAssertFalse(other.acquire()) }))
        func neutral(granted: Bool = true, buttons: UInt = 0,
                     modifier: CGEventSourceStateID? = nil, key: CGEventSourceStateID? = nil,
                     button: CGEventSourceStateID? = nil) -> Bool {
            probe.verifyNeutral(allowed: { granted }, buttons: { buttons },
                                flags: { $0 == modifier ? [.maskSecondaryFn] : [] },
                                keyDown: { $0 == key && $1 == 127 },
                                buttonDown: { $0 == button && $1 == .center })
        }
        XCTAssertFalse(neutral(granted: false))
        XCTAssertFalse(neutral(buttons: 1 << 5))
        for source in [CGEventSourceStateID.hidSystemState, .combinedSessionState] {
            XCTAssertFalse(neutral(modifier: source))
            XCTAssertFalse(neutral(key: source))
            XCTAssertFalse(neutral(button: source))
        }
        XCTAssertTrue(neutral())
        XCTAssertTrue(other.acquire())
        XCTAssertFalse(neutral())
        other.release()
    }

    func testHeldActuatorRejectsReplacedFileAndParentButAllowsCleanup() throws {
        let fs = FileManager.default
        let path = try XCTUnwrap(realpath(fs.temporaryDirectory.path, nil))
        defer { free(path) }
        for replaceParent in [false, true] {
            let root = URL(fileURLWithPath: String(cString: path)).appendingPathComponent(UUID().uuidString)
            try fs.createDirectory(at: root, withIntermediateDirectories: false)
            defer { try? fs.removeItem(at: root) }
            let parent = root.appendingPathComponent("com.simplexai.linger")
            let file = parent.appendingPathComponent("desktop-actuator.lock")
            let incumbent = DesktopActuatorFileLock(cachesRoot: root)
            let other = DesktopActuatorFileLock(cachesRoot: root)
            var delivered = 0
            let tracker = ModifierTracker(releasePermission: { true }) { _, _ in delivered += 1 }
            tracker.useActuator(incumbent)
            XCTAssertTrue(tracker.beginActuation())
            tracker.markKeyDown("a", code: 0)
            tracker.endActuation()
            try fs.moveItem(at: replaceParent ? parent : file, to: root.appendingPathComponent("retired"))
            XCTAssertTrue(other.acquire())
            XCTAssertFalse(tracker.beginActuation())
            XCTAssertEqual(tracker.releaseIfPermitted(at: .zero), ["key:a"])
            XCTAssertEqual(delivered, 1)
            XCTAssertFalse(tracker.beginActuation())
            other.release()
            XCTAssertTrue(tracker.beginActuation())
            tracker.endActuation()
        }
    }

    func testActuatorFlockSpansHeldKeyUntilRealCleanupAndRejectsUnsafePaths() throws {
        let fs = FileManager.default
        // Foundation prettifies /private/var as /var, a symlink on macOS.
        let path = try XCTUnwrap(realpath(fs.temporaryDirectory.path, nil))
        defer { free(path) }
        let root = URL(fileURLWithPath: String(cString: path)).appendingPathComponent(UUID().uuidString)
        try fs.createDirectory(at: root, withIntermediateDirectories: false)
        defer { try? fs.removeItem(at: root) }
        let dir = root.appendingPathComponent("com.simplexai.linger")
        let file = dir.appendingPathComponent("desktop-actuator.lock")
        let contender = DesktopActuatorFileLock(cachesRoot: root)
        var trusted = true
        var delivered = 0
        let tracker = ModifierTracker(releasePermission: { trusted }) { _, _ in delivered += 1 }
        tracker.useActuator(DesktopActuatorFileLock(cachesRoot: root))
        XCTAssertTrue(tracker.beginActuation(), "acquire errno \(errno)")
        XCTAssertFalse(contender.acquire())
        tracker.markKeyDown("w", code: 13)
        tracker.endActuation()
        XCTAssertFalse(contender.acquire())
        XCTAssertFalse(tracker.beginActuation(returningPointer: true))
        trusted = false
        XCTAssertTrue(tracker.releaseIfPermitted(at: .zero).isEmpty)
        XCTAssertFalse(contender.acquire())
        trusted = true
        XCTAssertEqual(tracker.releaseIfPermitted(at: .zero), ["key:w"])
        XCTAssertEqual(delivered, 1)
        XCTAssertTrue(contender.acquire())
        XCTAssertFalse(tracker.beginActuation())
        contender.release()
        XCTAssertTrue(tracker.beginActuation())
        tracker.markKeyDown("w", code: 13)
        _ = tracker.releaseIfPermitted(at: .zero)
        XCTAssertFalse(contender.acquire())
        tracker.endActuation()
        XCTAssertTrue(contender.acquire())
        contender.release()
        try fs.setAttributes([.posixPermissions: 0o644], ofItemAtPath: file.path)
        XCTAssertFalse(contender.acquire())
        try fs.setAttributes([.posixPermissions: 0o600], ofItemAtPath: file.path)
        let target = root.appendingPathComponent("other")
        try fs.linkItem(at: file, to: target)
        XCTAssertFalse(contender.acquire())
        try fs.removeItem(at: file)
        try fs.createSymbolicLink(at: file, withDestinationURL: target)
        XCTAssertFalse(contender.acquire())
        try fs.removeItem(at: file)
        try fs.setAttributes([.posixPermissions: 0o755], ofItemAtPath: dir.path)
        XCTAssertFalse(contender.acquire())
        try fs.removeItem(at: dir)
        try fs.createSymbolicLink(at: dir, withDestinationURL: root)
        XCTAssertFalse(contender.acquire())
    }
}
