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

    func testDriveActuatorLeaseRejectsForeignOwnerAndStaleEpochsWhilePermittingReleaseAllCleanup() {
        let clickCmd = [ComputerCommand(line: "click 100 100 left", verb: "click", args: [.string("left")])]
        let releaseAllCmd = [ComputerCommand(line: "release all", verb: "release", args: [.string("all")])]

        // Epoch 2 acquired by Skydive -> allowed
        let ok2 = SkydiveCoordinator.evaluateDriveActuatorLease(
            mode: .drive,
            cmds: clickCmd,
            commandLeaseEpoch: 2,
            latestLeaseOwner: nil,
            latestLeaseEpoch: 0
        )
        XCTAssertTrue(ok2.allowed)
        XCTAssertEqual(ok2.updatedEpoch, 2)
        XCTAssertEqual(ok2.updatedOwner, "skydive")

        // Stale epoch 1 arriving after epoch 2 -> rejected with stale_lease_epoch
        let stale1 = SkydiveCoordinator.evaluateDriveActuatorLease(
            mode: .drive,
            cmds: clickCmd,
            commandLeaseEpoch: 1,
            latestLeaseOwner: "skydive",
            latestLeaseEpoch: 2
        )
        XCTAssertFalse(stale1.allowed)
        XCTAssertEqual(stale1.code, .staleLeaseEpoch)
        XCTAssertEqual(stale1.nackReason, "stale_lease_epoch")

        // Foreign owner ("computer-daemon", epoch 3) preempted lease -> rejected with lease_preempted
        let preempted = SkydiveCoordinator.evaluateDriveActuatorLease(
            mode: .drive,
            cmds: clickCmd,
            commandLeaseEpoch: 2,
            latestLeaseOwner: "computer-daemon",
            latestLeaseEpoch: 3
        )
        XCTAssertFalse(preempted.allowed)
        XCTAssertEqual(preempted.code, .leasePreempted)
        XCTAssertEqual(preempted.nackReason, "lease_preempted")

        // Cleanup `release all` is ALWAYS allowed even while preempted by computer-daemon!
        let cleanup = SkydiveCoordinator.evaluateDriveActuatorLease(
            mode: .drive,
            cmds: releaseAllCmd,
            commandLeaseEpoch: 2,
            latestLeaseOwner: "computer-daemon",
            latestLeaseEpoch: 3
        )
        XCTAssertTrue(cleanup.allowed)

        // Newer Skydive epoch 4 supersedes older computer-daemon epoch 3
        let reacquired = SkydiveCoordinator.evaluateDriveActuatorLease(
            mode: .drive,
            cmds: clickCmd,
            commandLeaseEpoch: 4,
            latestLeaseOwner: "computer-daemon",
            latestLeaseEpoch: 3
        )
        XCTAssertTrue(reacquired.allowed)
        XCTAssertEqual(reacquired.updatedEpoch, 4)
        XCTAssertEqual(reacquired.updatedOwner, "skydive")

        // Un-epoched delayed command arriving after epoch tracking started (>0) must be rejected
        let missingEpochAfterLease = SkydiveCoordinator.evaluateDriveActuatorLease(
            mode: .drive,
            cmds: clickCmd,
            commandLeaseEpoch: nil,
            latestLeaseOwner: "skydive",
            latestLeaseEpoch: 4
        )
        XCTAssertFalse(missingEpochAfterLease.allowed)
        XCTAssertEqual(missingEpochAfterLease.code, .staleLeaseEpoch)
    }

    func testSessionStartPreservesGlobalActuatorLeaseOwnerAndEpoch() {
        let coord = SkydiveCoordinator(
            socketPath: "/tmp/skydive-c1a-lease-preserve-\(UUID().uuidString.prefix(8)).sock",
            authToken: "tok-c1a",
            appVersion: "0.1.0",
            shouldExitOnStop: false
        )
        coord.handleEnvelopeForTesting(WireEnvelope(
            type: "session.lease",
            id: "lease-1",
            seq: 1,
            ts: 100.0,
            data: [
                "owner": .string("computer-daemon"),
                "lease_id": .string("lease-cua-3"),
                "epoch": .int(3),
                "expires_at_ms": .double(999_999_999),
            ]
        ))
        XCTAssertEqual(coord.currentActuatorLeaseStateForTesting().owner, "computer-daemon")
        XCTAssertEqual(coord.currentActuatorLeaseStateForTesting().epoch, 3)

        // Starting/reconfiguring a session MUST NOT wipe global actuator lease ownership or epoch!
        coord.handleEnvelopeForTesting(WireEnvelope(
            type: "session.start",
            id: "sess-1",
            seq: 2,
            ts: 101.0,
            data: [
                "session_id": .string("s-new"),
                "mode": .string("dry-run"),
                "capture_enabled": .bool(false),
                "visible": .bool(false),
            ]
        ))
        let stateAfterSessionStart = coord.currentActuatorLeaseStateForTesting()
        XCTAssertEqual(stateAfterSessionStart.owner, "computer-daemon")
        XCTAssertEqual(stateAfterSessionStart.epoch, 3)
    }
}
