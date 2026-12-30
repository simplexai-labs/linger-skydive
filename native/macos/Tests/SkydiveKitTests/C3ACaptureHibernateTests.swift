import Foundation
import os
import XCTest
@testable import SkydiveKit

@available(macOS 14.0, *)
final class C3ACaptureHibernateTests: XCTestCase {
    func testDisabledLauncherDoesNotReopenOnHotkeyOrVisibilityAndHidesAnExistingComposer() {
        let coordinator = SkydiveCoordinator(socketPath: "/tmp/skydive-unused.sock", authToken: "fixture",
                                             shouldExitOnStop: false, allowDemoCapture: false)
        defer { coordinator.stop() }
        func send(_ type: String, _ data: [String: JSONValue]) {
            coordinator.handleEnvelopeForTesting(.init(type: type, id: "fixture", seq: 1, ts: 1, data: data))
        }
        send("session.created", ["session_id": .string("fixture"), "mode": .string("dry-run"),
            "enabled": .bool(false), "visible": .bool(true), "launcher_shortcut": .string("none"),
            "capabilities": .array([.string("lease.actuator_epoch")])])
        XCTAssertFalse(coordinator.isOverlayVisibleForTesting())
        send("ui.visibility", ["visible": .bool(false)])
        coordinator.toggleLauncherVisibility()
        XCTAssertFalse(coordinator.isOverlayVisibleForTesting())
        send("ui.visibility", ["visible": .bool(true), "open_composer": .bool(true)])
        XCTAssertFalse(coordinator.isOverlayVisibleForTesting())
        XCTAssertTrue(coordinator.isCaptureHibernatedForTesting())
        send("capture.power", ["enabled": .bool(true), "state": .string("active")])
        send("ui.visibility", ["visible": .bool(true)])
        XCTAssertTrue(coordinator.isOverlayVisibleForTesting())
        send("capture.power", ["enabled": .bool(false), "state": .string("hibernate")])
        XCTAssertFalse(coordinator.isOverlayVisibleForTesting())
        XCTAssertTrue(coordinator.isCaptureHibernatedForTesting())
    }

    func testLateWakeCannotCancelADisableDrainInsideTheCaptureManager() {
        let manager = ScreenCaptureManager(privacyPolicy: PrivacyPolicy(), frameFence: DisplayFrameFence())
        manager.setSimulatedStreamActiveForTesting(true)
        let release = manager.simulateInFlightCaptureForTesting()
        manager.setHostEnabled(false)
        let completed = OSAllocatedUnfairLock<Bool?>(initialState: nil)
        manager.drainAndHibernate { stopped, _, _ in completed.withLock { $0 = stopped } }
        // The caller observed enabled before disable and resumes at the manager lock.
        manager.cancelPendingHibernateDrain()
        XCTAssertNil(completed.withLock { $0 })
        XCTAssertFalse(manager.wakeFromHibernate(startStream: false).woke)
        release()
        XCTAssertEqual(completed.withLock { $0 }, true)
        XCTAssertTrue(manager.isHibernated)
        XCTAssertFalse(manager.isStreamActive)
    }

    func testScreenCaptureManagerDrainsInFlightCapturesPreservesBackgroundTargetAndAbortsOnMidDrainWake() {
        let privacy = PrivacyPolicy()
        let fence = DisplayFrameFence()
        let manager = ScreenCaptureManager(privacyPolicy: privacy, frameFence: fence)

        XCTAssertTrue(SkydiveProtocolConstants.companionCapabilities.contains("capture.idle_hibernate"))
        XCTAssertTrue(SkydiveProtocolConstants.companionCapabilities.contains("capture.idle_visible_v1"))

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

        // With `allowWhenVisible: true` (idle_visible), a visible capsule with no active turn and mic off
        // MUST hibernate cleanly, while an active turn or streaming mic refuses immediately (WHI-2014).
        coordinator.setSessionAndMicActiveForTesting(
            sessionId: "visible-idle-session",
            visible: true,
            streaming: false,
            micState: .off
        )
        let visibleIdleAllowed = expectation(description: "visible idle capsule hibernates when allowWhenVisible=true")
        let visibleIdleOk = OSAllocatedUnfairLock(initialState: false)
        coordinator.requestIdleCaptureHibernate(
            reason: "idle_visible",
            drainTimeoutMs: 500.0,
            requestId: "hib-visible-1",
            allowWhenVisible: true
        ) { ok in
            visibleIdleOk.withLock { $0 = ok }
            visibleIdleAllowed.fulfill()
        }
        wait(for: [visibleIdleAllowed], timeout: 1.0)
        XCTAssertTrue(visibleIdleOk.withLock { $0 })
        XCTAssertTrue(coordinator.isCaptureHibernatedForTesting())

        // Wake via capture.power(active), start mic, and verify visible hibernate refuses while mic is active.
        coordinator.handleEnvelopeForTesting(
            WireEnvelope(
                type: "capture.power",
                id: "wake-1",
                seq: 2,
                ts: 2_000,
                data: ["state": .string("active"), "reason": .string("mic_listening")]
            )
        )
        XCTAssertFalse(coordinator.isCaptureHibernatedForTesting())
        coordinator.setSessionAndMicActiveForTesting(
            sessionId: "visible-idle-session",
            visible: true,
            streaming: true,
            micState: .listening
        )
        let micRefused = expectation(description: "visible hibernate refused while mic is streaming")
        let micRefusedBox = OSAllocatedUnfairLock(initialState: true)
        coordinator.requestIdleCaptureHibernate(
            reason: "idle_visible",
            drainTimeoutMs: 300.0,
            requestId: "hib-visible-mic",
            allowWhenVisible: true
        ) { ok in
            micRefusedBox.withLock { $0 = ok }
            micRefused.fulfill()
        }
        wait(for: [micRefused], timeout: 1.0)
        XCTAssertFalse(micRefusedBox.withLock { $0 })
        XCTAssertFalse(coordinator.isCaptureHibernatedForTesting())

        // Overlapping hibernate drains (idle_visible -> capsule hidden) must NOT wake the hidden capsule.
        coordinator.setSessionAndMicActiveForTesting(
            sessionId: "visible-idle-session",
            visible: true,
            streaming: false,
            micState: .off
        )
        let releaseOverlap = coordinator.simulateInFlightCaptureForTesting()
        let firstDone = expectation(description: "superseded idle_visible drain yields cleanly")
        let secondDone = expectation(description: "subsequent hidden drain completes hibernated")
        let firstOk = OSAllocatedUnfairLock(initialState: true)
        let secondOk = OSAllocatedUnfairLock(initialState: false)
        coordinator.requestIdleCaptureHibernate(
            reason: "idle_visible",
            drainTimeoutMs: 1_000.0,
            requestId: "hib-overlap-1",
            allowWhenVisible: true
        ) { ok in
            firstOk.withLock { $0 = ok }
            firstDone.fulfill()
        }
        // User hides capsule while first drain is still waiting on in-flight capture.
        coordinator.handleEnvelopeForTesting(
            WireEnvelope(
                type: "ui.visibility",
                id: "vis-hide-overlap",
                seq: 3,
                ts: 3_000,
                data: ["visible": .bool(false), "open_composer": .bool(false)]
            )
        )
        coordinator.requestIdleCaptureHibernate(
            reason: "companion_capsule_hidden",
            drainTimeoutMs: 1_000.0,
            requestId: "hib-overlap-2",
            allowWhenVisible: false
        ) { ok in
            secondOk.withLock { $0 = ok }
            secondDone.fulfill()
        }
        releaseOverlap()
        wait(for: [firstDone, secondDone], timeout: 1.5)
        XCTAssertFalse(firstOk.withLock { $0 })
        XCTAssertTrue(secondOk.withLock { $0 })
        XCTAssertTrue(coordinator.isCaptureHibernatedForTesting(), "Superseded drain must never wake the hidden capsule")
    }

    func testIdleCoordinatorSkipsAXObservationAndPermissionsRefreshDoesNotWakeHibernatedCapture() {
        let sockPath = "/tmp/skydive-idle-ax-\(UUID().uuidString.prefix(8)).sock"
        let coordinator = SkydiveCoordinator(
            socketPath: sockPath,
            authToken: String(repeating: "c", count: 64),
            shouldExitOnStop: false,
            allowDemoCapture: false
        )

        // Hidden + idle session must NOT observe or queue AX scans (WHI-2006).
        coordinator.setSessionAndMicActiveForTesting(
            sessionId: "idle-ax-session",
            visible: false,
            streaming: false,
            micState: .off
        )
        XCTAssertFalse(coordinator.shouldObserveAXForTesting())
        XCTAssertFalse(
            coordinator.enqueueAXObservationForTesting(
                frameSeq: 1,
                pid: 4242,
                bundleID: "com.google.Chrome"
            )
        )

        // Becoming visible while idle (no active turn, mic off) must NOT enable AX observation (WHI-2014).
        coordinator.handleEnvelopeForTesting(
            WireEnvelope(
                type: "ui.visibility",
                id: "vis-show",
                seq: 1,
                ts: 1_000,
                data: ["visible": .bool(true), "open_composer": .bool(false)]
            )
        )
        XCTAssertFalse(coordinator.shouldObserveAXForTesting())
        XCTAssertFalse(
            coordinator.enqueueAXObservationForTesting(
                frameSeq: 2,
                pid: 4242,
                bundleID: "com.google.Chrome"
            )
        )

        // Starting mic while visible immediately enables AX observation.
        coordinator.setSessionAndMicActiveForTesting(
            sessionId: "idle-ax-session",
            visible: true,
            streaming: true,
            micState: .listening
        )
        XCTAssertTrue(coordinator.shouldObserveAXForTesting())
        XCTAssertTrue(
            coordinator.enqueueAXObservationForTesting(
                frameSeq: 2,
                pid: 4242,
                bundleID: "com.google.Chrome"
            )
        )

        // Hiding capsule while idle immediately disables AX observation and detaches observer.
        coordinator.handleEnvelopeForTesting(
            WireEnvelope(
                type: "ui.visibility",
                id: "vis-hide",
                seq: 2,
                ts: 2_000,
                data: ["visible": .bool(false), "open_composer": .bool(false)]
            )
        )
        XCTAssertFalse(coordinator.shouldObserveAXForTesting())
        XCTAssertFalse(
            coordinator.enqueueAXObservationForTesting(
                frameSeq: 3,
                pid: 4242,
                bundleID: "com.google.Chrome"
            )
        )

        // An active turn (thinking/working) allows AX even while capsule is hidden, then stops on done/idle.
        coordinator.handleEnvelopeForTesting(
            WireEnvelope(
                type: "overlay.status",
                id: "st-thinking",
                seq: 3,
                ts: 3_000,
                data: ["state": .string("thinking"), "label": .string("Thinking")]
            )
        )
        XCTAssertTrue(coordinator.shouldObserveAXForTesting())
        coordinator.handleEnvelopeForTesting(
            WireEnvelope(
                type: "overlay.status",
                id: "st-idle",
                seq: 4,
                ts: 4_000,
                data: ["state": .string("idle"), "label": .string("Idle")]
            )
        )
        XCTAssertFalse(coordinator.shouldObserveAXForTesting())

        // Hibernate capture, then simulate permissions.get and app-switch permissions refresh:
        // neither may wake a hibernated ScreenCaptureManager.
        let hibExp = expectation(description: "coordinator hibernates while hidden")
        let hibOk = OSAllocatedUnfairLock(initialState: false)
        coordinator.requestIdleCaptureHibernate(reason: "idle_boot", drainTimeoutMs: 500.0) { ok in
            hibOk.withLock { $0 = ok }
            hibExp.fulfill()
        }
        wait(for: [hibExp], timeout: 1.0)
        XCTAssertTrue(hibOk.withLock { $0 })
        XCTAssertTrue(coordinator.isCaptureHibernatedForTesting())

        coordinator.handleEnvelopeForTesting(
            WireEnvelope(
                type: "permissions.get",
                id: "perm-1",
                seq: 5,
                ts: 5_000,
                data: [:]
            )
        )
        coordinator.pushPermissionsIfChangedForTesting()
        XCTAssertTrue(coordinator.isCaptureHibernatedForTesting())
        XCTAssertFalse(coordinator.shouldObserveAXForTesting())
    }

    func testCachedScreenCaptureAccessAvoidsPerFramePreflightAndRespectsTTLAndForceRefresh() {
        let probeCalls = OSAllocatedUnfairLock(initialState: 0)
        let probeValue = OSAllocatedUnfairLock(initialState: true)
        PermissionsManager.setScreenCaptureAccessProbeForTesting {
            probeCalls.withLock { $0 += 1 }
            return probeValue.withLock { $0 }
        }
        defer {
            PermissionsManager.setScreenCaptureAccessProbeForTesting(nil)
        }

        // First call populates cache; subsequent per-frame calls within TTL hit cache without calling TCC probe.
        XCTAssertTrue(PermissionsManager.cachedScreenCaptureAccess(maxAgeMs: 5_000, forceRefresh: false, nowMs: 1_000))
        XCTAssertTrue(PermissionsManager.cachedScreenCaptureAccess(maxAgeMs: 5_000, forceRefresh: false, nowMs: 2_500))
        XCTAssertTrue(PermissionsManager.cachedScreenCaptureAccess(maxAgeMs: 5_000, forceRefresh: false, nowMs: 5_999))
        XCTAssertEqual(probeCalls.withLock { $0 }, 1)

        // Revocation is observed immediately on forceRefresh or once TTL expires.
        probeValue.withLock { $0 = false }
        XCTAssertTrue(PermissionsManager.cachedScreenCaptureAccess(maxAgeMs: 5_000, forceRefresh: false, nowMs: 5_999))
        XCTAssertEqual(probeCalls.withLock { $0 }, 1)

        XCTAssertFalse(PermissionsManager.cachedScreenCaptureAccess(maxAgeMs: 5_000, forceRefresh: false, nowMs: 6_001))
        XCTAssertEqual(probeCalls.withLock { $0 }, 2)

        probeValue.withLock { $0 = true }
        XCTAssertTrue(PermissionsManager.cachedScreenCaptureAccess(maxAgeMs: 5_000, forceRefresh: true, nowMs: 6_050))
        XCTAssertEqual(probeCalls.withLock { $0 }, 3)
    }

    func testWakeCaptureCancelsPendingHibernateDrainOnActiveStream() {
        let sockPath = "/tmp/skydive-live-wake-drain-\(UUID().uuidString.prefix(8)).sock"
        let coordinator = SkydiveCoordinator(
            socketPath: sockPath,
            authToken: String(repeating: "w", count: 64),
            shouldExitOnStop: false,
            allowDemoCapture: false
        )
        coordinator.setSessionAndMicActiveForTesting(
            sessionId: "live-wake-session",
            visible: true,
            streaming: false,
            micState: .off
        )
        coordinator.setSimulatedStreamActiveForTesting(true)
        let releaseCapture = coordinator.simulateInFlightCaptureForTesting()

        let hibExp = expectation(description: "visible-idle drain aborts when wakeCaptureIfNeeded cancels active stream drain")
        let hibOk = OSAllocatedUnfairLock(initialState: true)
        coordinator.requestIdleCaptureHibernate(
            reason: "idle_visible",
            drainTimeoutMs: 1_000.0,
            requestId: "hib-live-wake-1",
            allowWhenVisible: true
        ) { ok in
            hibOk.withLock { $0 = ok }
            hibExp.fulfill()
        }

        // Wait briefly so drainAndHibernate is waiting on the in-flight capture while isStreamActive == true.
        Thread.sleep(forTimeInterval: 0.03)
        // Host requests active capture (e.g. voice_speech_onset / inspect_request) while still visible+idle
        // (shouldObserveAXLocked() remains false, pendingCommands == 0).
        coordinator.handleEnvelopeForTesting(
            WireEnvelope(
                type: "capture.power",
                id: "wake-mid-drain",
                seq: 90,
                ts: 90_000,
                data: [
                    "state": .string("active"),
                    "reason": .string("voice_speech_onset"),
                ]
            )
        )
        releaseCapture()

        wait(for: [hibExp], timeout: 1.5)
        XCTAssertFalse(hibOk.withLock { $0 }, "Mid-drain wake must abort hibernation")
        XCTAssertFalse(
            coordinator.isCaptureHibernatedForTesting(),
            "Active SCStream must never be silently hibernated after wakeCaptureIfNeeded cancels a pending drain"
        )
    }
}
