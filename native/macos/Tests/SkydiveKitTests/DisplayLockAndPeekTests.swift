import CoreGraphics
import XCTest
@testable import SkydiveKit

@available(macOS 14.0, *)
final class DisplayLockAndPeekTests: XCTestCase {
    override func tearDown() {
        TileBudgetScaler.resetCruiseCap()
        super.tearDown()
    }

    func testTileBudgetCruiseCapRaisedTo1024AndConfigurableWithin1024To1280() {
        TileBudgetScaler.resetCruiseCap()
        XCTAssertEqual(TileBudgetScaler.cruiseCap, 1_024)

        // Configurable within 1024...1280 and clamped outside that range.
        XCTAssertEqual(TileBudgetScaler.setCruiseCap(1_280), 1_280)
        XCTAssertEqual(TileBudgetScaler.cruiseCap, 1_280)
        XCTAssertEqual(TileBudgetScaler.setCruiseCap(2_000), 1_280)
        XCTAssertEqual(TileBudgetScaler.setCruiseCap(512), 1_024)
        XCTAssertEqual(TileBudgetScaler.cruiseCap, 1_024)

        // 4K 3840x2160 stays within cruiseCap and preserves 16:9 aspect.
        let std4K = TileBudgetScaler.captureSize(source: CGSize(width: 3840, height: 2160), tier: .standard)
        XCTAssertLessThanOrEqual(TileBudgetScaler.tileCount(width: Int(std4K.width), height: Int(std4K.height)), 1_024)
        XCTAssertEqual(std4K.width / std4K.height, 16.0 / 9.0, accuracy: 0.015)

        // 1080p source fits <= 1024 tiles without extra downscale degradation (< 1024 cap).
        let std1080 = TileBudgetScaler.captureSize(source: CGSize(width: 1920, height: 1080), tier: .standard)
        XCTAssertGreaterThanOrEqual(std1080.width, 1152)
        XCTAssertLessThanOrEqual(TileBudgetScaler.tileCount(width: Int(std1080.width), height: Int(std1080.height)), 1_024)

        // 1280x720 (920 tiles <= 1024) passes through 1:1 with zero downscaling.
        let std720 = TileBudgetScaler.captureSize(source: CGSize(width: 1280, height: 720), tier: .standard)
        XCTAssertEqual(std720, CGSize(width: 1280, height: 720))
    }

    func testDisplayLockSuppressesCursorTriggeredMonitorSwitchAndPreservesExplicitPeek() {
        // Unlocked: cursor moving from display 2 to display 1 triggers follow.
        XCTAssertTrue(ScreenCaptureManager.shouldFollowCursorDisplay(
            previousCursorDisplayID: 2,
            currentCursorDisplayID: 1,
            activeDisplayID: 2,
            movedOnly: true,
            displayLocked: false
        ))

        // Locked: cursor brushing display 1 is strictly suppressed.
        XCTAssertFalse(ScreenCaptureManager.shouldFollowCursorDisplay(
            previousCursorDisplayID: 2,
            currentCursorDisplayID: 1,
            activeDisplayID: 2,
            movedOnly: true,
            displayLocked: true
        ))

        let mgr = ScreenCaptureManager(privacyPolicy: PrivacyPolicy(), frameFence: DisplayFrameFence())
        mgr.configureForPeekCoalescingTesting(
            isRunning: true,
            mode: .drive,
            activeDisplayID: 1,
            knownDisplayIDs: [1, 2],
            isSwitching: true,
            frameGen: 1
        )
        XCTAssertFalse(mgr.isDisplayLocked)
        XCTAssertNil(mgr.currentLockedDisplayID)

        mgr.setDisplayLock(locked: true, displayID: 1)
        XCTAssertTrue(mgr.isDisplayLocked)
        XCTAssertEqual(mgr.currentLockedDisplayID, 1)

        // Explicit switch_display (`peek`) updates the locked display to 2.
        XCTAssertTrue(mgr.peek(displayID: 2, generation: 1, requestID: "explicit-switch-2", allowSingleDisplay: true))
        XCTAssertTrue(mgr.isDisplayLocked)
        XCTAssertEqual(mgr.currentLockedDisplayID, 2)

        // Unlocking clears lock state cleanly.
        mgr.setDisplayLock(locked: false)
        XCTAssertFalse(mgr.isDisplayLocked)
        XCTAssertNil(mgr.currentLockedDisplayID)
    }

    func testReadFrontmostAndCursorNeverDeadlocksWhenMainThreadIsBlocked() {
        let mgr = ScreenCaptureManager(privacyPolicy: PrivacyPolicy(), frameFence: DisplayFrameFence())
        mgr.seedCachedFrontmostAppForTesting(
            bundleID: "com.apple.Safari",
            appName: "Safari",
            pid: 4242
        )

        // XCTest runs this test method on the main thread, so waiting on `bgDone` synchronously
        // blocks `DispatchQueue.main` (simulating AppKit menu tracking). Reading from a background
        // queue must still return immediately from the cache without deadlocking on `main.sync`.
        XCTAssertTrue(Thread.isMainThread)
        let bgDone = DispatchSemaphore(value: 0)
        let queue = DispatchQueue(label: "test.captureQueue.nonblocking")
        var observedBundle: String?
        var observedName: String?
        var observedPID: pid_t?
        queue.async {
            let info = mgr.readFrontmostAndCursorForTesting()
            observedBundle = info.bundleID
            observedName = info.appName
            observedPID = info.pid
            bgDone.signal()
        }

        let waitRes = bgDone.wait(timeout: .now() + 0.5)
        XCTAssertEqual(waitRes, .success, "readFrontmostAndCursor must not block on DispatchQueue.main.sync")
        XCTAssertEqual(observedBundle, "com.apple.Safari")
        XCTAssertEqual(observedName, "Safari")
        XCTAssertEqual(observedPID, 4242)
    }

    func testSecondaryStaticPeekDoesNotTearDownPrimaryStreamStateWhenStoppedOrDenied() {
        let mgr = ScreenCaptureManager(privacyPolicy: PrivacyPolicy(), frameFence: DisplayFrameFence())
        mgr.configureForPeekCoalescingTesting(
            isRunning: true,
            mode: .drive,
            activeDisplayID: 1,
            knownDisplayIDs: [1, 2],
            isSwitching: false,
            frameGen: 3
        )
        mgr.setDisplayLock(locked: true, displayID: 1)

        // Invoking secondary static peek must preserve locked display 1 & frameGen 3 without tearing down state.
        let exp = expectation(description: "static peek non-destructive")
        mgr.peekSecondaryDisplayStatic(displayID: 2, requestId: "peek-static-1", tier: .standard) { _, _, _ in }
        DispatchQueue.global().asyncAfter(deadline: .now() + 0.05) {
            exp.fulfill()
        }
        wait(for: [exp], timeout: 1.0)
        XCTAssertEqual(mgr.currentLockedDisplayID, 1)
        XCTAssertEqual(mgr.currentPeekStateForTesting().frameGen, 3)
        mgr.stop()
        XCTAssertFalse(mgr.isDisplayLocked)
        XCTAssertNil(mgr.currentLockedDisplayID)
    }

    func testWireProtocolCodableRoundTripForLeaseLockAndStaticPeek() throws {
        let leaseJSON = """
        {
          "session_id": "sess-1",
          "owner": "skydive",
          "lease_id": "lease-abc",
          "epoch": 7,
          "expires_at_ms": 9999999999000,
          "lock_display": true,
          "locked_display_id": 2
        }
        """
        let decodedLease = try JSONDecoder().decode(ActuatorLeaseSnapshot.self, from: Data(leaseJSON.utf8))
        XCTAssertEqual(decodedLease.lockDisplay, true)
        XCTAssertEqual(decodedLease.lockedDisplayId, 2)
        let reencodedLease = try JSONDecoder().decode(
            ActuatorLeaseSnapshot.self,
            from: try JSONEncoder().encode(decodedLease)
        )
        XCTAssertEqual(reencodedLease, decodedLease)

        let inspectJSON = """
        {
          "request_id": "peek-static-42",
          "tier": "standard",
          "peek_display_id": 2,
          "peek_static": true,
          "source_frame_gen": 4
        }
        """
        let decodedInspect = try JSONDecoder().decode(
            ComputerInspectRequestPayload.self,
            from: Data(inspectJSON.utf8)
        )
        XCTAssertEqual(decodedInspect.peekDisplayID, 2)
        XCTAssertEqual(decodedInspect.peekStatic, true)
        XCTAssertEqual(decodedInspect.sourceFrameGen, 4)
        let reencodedInspect = try JSONDecoder().decode(
            ComputerInspectRequestPayload.self,
            from: try JSONEncoder().encode(decodedInspect)
        )
        XCTAssertEqual(reencodedInspect, decodedInspect)
    }

    func testCoordinatorHandleSessionLeaseSyncsAndReleasesDisplayLock() {
        let coordinator = SkydiveCoordinator(
            socketPath: "/tmp/offline-lease-lock-\(UUID().uuidString.prefix(8))",
            authToken: "fixture",
            shouldExitOnStop: false
        )
        let caps: JSONValue = .array([.string("lease.actuator_epoch")])
        coordinator.handleEnvelopeForTesting(.init(
            type: "session.created",
            id: "created",
            seq: 1,
            ts: 0,
            data: [
                "session_id": .string("sess-lock"),
                "capabilities": caps,
                "negotiated_capabilities": caps,
                "mode": .string("drive"),
                "visible": .bool(false),
                "exclusion_epoch": .int(0),
            ]
        ))

        let futureExpiry = Date().timeIntervalSince1970 * 1_000 + 30_000
        // 1. Grant skydive lease with lock_display: true, locked_display_id: 2 -> locks display 2.
        coordinator.handleEnvelopeForTesting(.init(
            type: "session.lease",
            id: "lease-1",
            seq: 2,
            ts: 0,
            data: [
                "session_id": .string("sess-lock"),
                "owner": .string("skydive"),
                "lease_id": .string("l1"),
                "epoch": .int(1),
                "expires_at_ms": .double(futureExpiry),
                "lock_display": .bool(true),
                "locked_display_id": .int(2),
            ]
        ))
        XCTAssertEqual(coordinator.isDisplayLockedForTesting().locked, true)
        XCTAssertEqual(coordinator.isDisplayLockedForTesting().displayID, 2)

        // 2. Grant skydive lease with lock_display: false -> unlocks display cleanly.
        coordinator.handleEnvelopeForTesting(.init(
            type: "session.lease",
            id: "lease-2",
            seq: 3,
            ts: 0,
            data: [
                "session_id": .string("sess-lock"),
                "owner": .string("skydive"),
                "lease_id": .string("l2"),
                "epoch": .int(2),
                "expires_at_ms": .double(futureExpiry),
                "lock_display": .bool(false),
            ]
        ))
        XCTAssertEqual(coordinator.isDisplayLockedForTesting().locked, false)
        XCTAssertNil(coordinator.isDisplayLockedForTesting().displayID)

        // 3. Re-lock at epoch 3, then preempt to computer-daemon at epoch 4 -> releases display lock.
        coordinator.handleEnvelopeForTesting(.init(
            type: "session.lease",
            id: "lease-3",
            seq: 4,
            ts: 0,
            data: [
                "session_id": .string("sess-lock"),
                "owner": .string("skydive"),
                "lease_id": .string("l3"),
                "epoch": .int(3),
                "expires_at_ms": .double(futureExpiry),
                "lock_display": .bool(true),
                "locked_display_id": .int(1),
            ]
        ))
        XCTAssertEqual(coordinator.isDisplayLockedForTesting().locked, true)
        XCTAssertEqual(coordinator.isDisplayLockedForTesting().displayID, 1)

        coordinator.handleEnvelopeForTesting(.init(
            type: "session.lease",
            id: "lease-4",
            seq: 5,
            ts: 0,
            data: [
                "session_id": .string("sess-lock"),
                "owner": .string("computer-daemon"),
                "lease_id": .string("l4"),
                "epoch": .int(4),
                "expires_at_ms": .double(futureExpiry),
            ]
        ))
        XCTAssertEqual(coordinator.isDisplayLockedForTesting().locked, false)
        XCTAssertNil(coordinator.isDisplayLockedForTesting().displayID)
        coordinator.stop(reason: "shutdown")
    }

    func testCoordinatorHandleInspectRequestRoutesPeekStaticWithoutTearingDownPrimary() {
        let coordinator = SkydiveCoordinator(
            socketPath: "/tmp/offline-static-peek-\(UUID().uuidString.prefix(8))",
            authToken: "fixture",
            shouldExitOnStop: false
        )
        let fakeJpeg = Data([0xFF, 0xD8, 0xFF, 0xE0, 0x00, 0x10, 0xFF, 0xD9])
        coordinator.configureCaptureForStaticPeekTesting(
            activeDisplayID: 1,
            knownDisplayIDs: [1, 2],
            frameGen: 3,
            mockStaticPeek: { displayID, _, _ in
                XCTAssertEqual(displayID, 2)
                return (fakeJpeg, 1920, 1080, CGRect(x: 1440, y: 0, width: 1920, height: 1080), 1.0)
            }
        )

        let emittedExp = expectation(description: "secondary static peek emitted via onSecondaryPeekFrameReady")
        let capturedMetaLock = NSLock()
        var capturedMeta: [String: JSONValue]?
        var capturedJpeg: Data?
        coordinator.onSecondaryPeekEmittedForTesting = { meta, _, jpeg in
            capturedMetaLock.lock()
            capturedMeta = meta
            capturedJpeg = jpeg
            capturedMetaLock.unlock()
            emittedExp.fulfill()
        }

        coordinator.handleEnvelopeForTesting(.init(
            type: "computer.inspect.request",
            id: "insp-static-1",
            seq: 2,
            ts: 10,
            data: [
                "request_id": .string("peek-static-req"),
                "tier": .string("standard"),
                "peek_display_id": .int(2),
                "peek_static": .bool(true),
                "source_frame_gen": .int(3),
            ]
        ))

        wait(for: [emittedExp], timeout: 2.0)
        capturedMetaLock.lock()
        let meta = capturedMeta
        let jpeg = capturedJpeg
        capturedMetaLock.unlock()

        XCTAssertEqual(jpeg, fakeJpeg)
        XCTAssertEqual(meta?["peek_static"], .bool(true))
        XCTAssertEqual(meta?["display_id"], .int(2))
        XCTAssertEqual(meta?["primary_display_id"], .int(1))
        XCTAssertEqual(meta?["request_id"], .string("peek-static-req"))
        XCTAssertEqual(meta?["frame_gen"], .int(3))

        // Primary display lock, frameGen, and stream switch state must remain untouched.
        XCTAssertEqual(coordinator.isDisplayLockedForTesting().locked, true)
        XCTAssertEqual(coordinator.isDisplayLockedForTesting().displayID, 1)
        let peekState = coordinator.currentCapturePeekStateForTesting()
        XCTAssertNil(peekState.pendingPeek)
        XCTAssertFalse(peekState.pendingStreamSwitch)
        XCTAssertEqual(peekState.frameGen, 3)

        coordinator.stop(reason: "shutdown")
    }
}
