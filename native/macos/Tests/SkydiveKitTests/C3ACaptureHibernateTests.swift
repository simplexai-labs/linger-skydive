import Foundation
import os
import XCTest
@testable import SkydiveKit

@available(macOS 14.0, *)
final class C3ACaptureHibernateTests: XCTestCase {
    func testScreenCaptureManagerDrainsInFlightCapturesPreservesBackgroundTargetAndAbortsOnMidDrainWake() {
        let privacy = PrivacyPolicy()
        let fence = DisplayFrameFence()
        let manager = ScreenCaptureManager(privacyPolicy: privacy, frameFence: fence)

        XCTAssertTrue(SkydiveProtocolConstants.companionCapabilities.contains("capture.idle_hibernate"))

        manager.setFrameRate(12)
        manager.setShowsCursor(false)
        manager.setCaptureTarget(mode: .background, bundleID: "com.apple.TextEdit", pid: 4242)

        let before = manager.currentSettingsForTesting()
        XCTAssertEqual(before.fps, 12)
        XCTAssertFalse(before.cursor)
        XCTAssertEqual(before.bundleID, "com.apple.TextEdit")

        // 1. Hold two simulated in-flight ROI/still captures open and request drainAndHibernate
        let releaseFirst = manager.simulateInFlightCaptureForTesting()
        let releaseSecond = manager.simulateInFlightCaptureForTesting()
        XCTAssertEqual(manager.inFlightCapturesCount, 2)

        let hibDone = expectation(description: "drainAndHibernate waits for both in-flight captures")
        let resultBox = OSAllocatedUnfairLock<(Bool, UInt64, Int)?>(initialState: nil)

        manager.drainAndHibernate(timeoutMs: 1_500.0) { hibernated, gen, drained in
            resultBox.withLock { $0 = (hibernated, gen, drained) }
            hibDone.fulfill()
        }

        // Release first capture; second is still in-flight -> must NOT have hibernated yet!
        releaseFirst()
        Thread.sleep(forTimeInterval: 0.030)
        XCTAssertFalse(manager.isHibernated)
        XCTAssertEqual(manager.inFlightCapturesCount, 1)
        XCTAssertNil(resultBox.withLock { $0 })

        // Release second capture -> immediately enters hibernated state!
        releaseSecond()
        wait(for: [hibDone], timeout: 1.0)

        XCTAssertTrue(manager.isHibernated)
        XCTAssertEqual(manager.inFlightCapturesCount, 0)
        let snap = resultBox.withLock { $0 }
        XCTAssertEqual(snap?.0, true)
        XCTAssertEqual(snap?.2, 2)

        // Background target & FPS settings MUST survive hibernate (unlike full stop())!
        let preserved = manager.currentSettingsForTesting()
        XCTAssertEqual(preserved.fps, 12)
        XCTAssertFalse(preserved.cursor)
        XCTAssertEqual(preserved.bundleID, "com.apple.TextEdit")

        // 2. Wake from hibernate without starting live SCStream in headless XCTest
        let wakeRes = manager.wakeFromHibernate(startStream: false)
        XCTAssertTrue(wakeRes.woke)
        XCTAssertFalse(manager.isHibernated)

        // 3. Mid-drain wake race: wakeFromHibernate() bumps powerGeneration and aborts in-flight hibernate!
        let releaseMid = manager.simulateInFlightCaptureForTesting()
        let midDone = expectation(description: "mid-drain wake aborts hibernation")
        let midBox = OSAllocatedUnfairLock(initialState: true)
        manager.drainAndHibernate(timeoutMs: 1_000.0) { hibernated, _, _ in
            midBox.withLock { $0 = hibernated }
            midDone.fulfill()
        }
        _ = manager.wakeFromHibernate(startStream: false)
        wait(for: [midDone], timeout: 1.0)
        XCTAssertFalse(midBox.withLock { $0 })
        XCTAssertFalse(manager.isHibernated)
        releaseMid()
        XCTAssertEqual(manager.inFlightCapturesCount, 0)

        // 4. `stopCapture()` failure must NOT falsely report hibernated [Round-2 P1-7]
        struct SimulatedStopError: LocalizedError {
            var errorDescription: String? { "simulated_scstream_stop_failure" }
        }
        manager.simulatedStreamStopHookForTesting = {
            throw SimulatedStopError()
        }
        let failStopExp = expectation(description: "stopCapture failure reports hibernated=false")
        let failStopBox = OSAllocatedUnfairLock(initialState: true)
        manager.drainAndHibernate(timeoutMs: 500.0) { hibernated, _, _ in
            failStopBox.withLock { $0 = hibernated }
            failStopExp.fulfill()
        }
        wait(for: [failStopExp], timeout: 1.0)
        XCTAssertFalse(failStopBox.withLock { $0 })
        XCTAssertFalse(manager.isHibernated)
        manager.simulatedStreamStopHookForTesting = nil

        // 5. `publishROIUnderGenerationFence` rejects stale pre-hibernate generation atomically [Round-2 P1-6]
        let activeGen = manager.wakeFromHibernate(startStream: false).generation
        let stalePublished = manager.publishROIUnderGenerationFence(capturedGeneration: activeGen) {
            true
        }
        XCTAssertFalse(stalePublished)
    }

    func testCoordinatorHandlesCapturePowerEnvelopeAndRefusesHibernateWhileVisible() {
        let sockPath = "/tmp/skydive-c3a-\(UUID().uuidString.prefix(8)).sock"
        let coordinator = SkydiveCoordinator(
            socketPath: sockPath,
            authToken: String(repeating: "b", count: 64),
            shouldExitOnStop: false,
            allowDemoCapture: false
        )

        let releaseInFlight = coordinator.simulateInFlightCaptureForTesting()
        let drainedExp = expectation(description: "coordinator drains in-flight ROI before hibernating")
        let didHibBox = OSAllocatedUnfairLock(initialState: false)
        coordinator.requestIdleCaptureHibernate(
            reason: "test_hidden",
            drainTimeoutMs: 1_200.0,
            requestId: "hib-swift-req-1"
        ) { ok in
            didHibBox.withLock { $0 = ok }
            drainedExp.fulfill()
        }
        Thread.sleep(forTimeInterval: 0.025)
        XCTAssertFalse(coordinator.isCaptureHibernatedForTesting())
        releaseInFlight()
        wait(for: [drainedExp], timeout: 1.0)
        XCTAssertTrue(didHibBox.withLock { $0 })
        XCTAssertTrue(coordinator.isCaptureHibernatedForTesting())

        coordinator.handleEnvelopeForTesting(
            WireEnvelope(
                type: "ui.visibility",
                id: "vis-1",
                seq: 1,
                ts: 1_000,
                data: ["visible": .bool(true), "open_composer": .bool(false)]
            )
        )
        XCTAssertFalse(coordinator.isCaptureHibernatedForTesting())

        let visibleRefused = expectation(description: "visible capsule refuses idle hibernate")
        let visibleHibBox = OSAllocatedUnfairLock(initialState: true)
        coordinator.requestIdleCaptureHibernate(reason: "while_visible", drainTimeoutMs: 200.0) { ok in
            visibleHibBox.withLock { $0 = ok }
            visibleRefused.fulfill()
        }
        wait(for: [visibleRefused], timeout: 1.0)
        XCTAssertFalse(visibleHibBox.withLock { $0 })
        XCTAssertFalse(coordinator.isCaptureHibernatedForTesting())
    }
}
