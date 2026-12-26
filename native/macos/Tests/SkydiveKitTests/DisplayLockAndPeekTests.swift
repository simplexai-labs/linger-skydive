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
}
