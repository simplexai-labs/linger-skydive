import ApplicationServices
import CoreGraphics
import Foundation
import os
import XCTest
@testable import SkydiveKit

@available(macOS 14.0, *)
final class SmoothnessAndAXLifecycleTests: XCTestCase {
    func testAXAttributeLifecycleRestoresOnlySelfFlippedAttributesAndPreservesVoiceOver() {
        final class FakeAXStore: @unchecked Sendable {
            let lock = NSLock()
            var values: [pid_t: [String: Bool]] = [:]
            var writes: [(pid_t, String, Bool)] = []
            var returnNotImplementedForEnhancedUI = false
        }
        let store = FakeAXStore()
        // PID 101: Electron/Chrome app with neither flag set initially.
        store.values[101] = ["AXManualAccessibility": false, "AXEnhancedUserInterface": false]
        // PID 202: App where external VoiceOver already set AXEnhancedUserInterface = true.
        store.values[202] = ["AXManualAccessibility": false, "AXEnhancedUserInterface": true]
        // PID 303: Native AppKit app where setting unsupported attributes returns .attributeUnsupported.
        store.returnNotImplementedForEnhancedUI = true

        let lifecycle = AXAttributeLifecycle(
            readBool: { pid, _, attr in
                store.lock.withLock { store.values[pid]?[attr] ?? false }
            },
            writeBool: { pid, _, attr, value in
                store.lock.withLock {
                    store.writes.append((pid, attr, value))
                    if pid == 303 {
                        return .attributeUnsupported
                    }
                    store.values[pid, default: [:]][attr] = value
                    if attr == "AXEnhancedUserInterface" && store.returnNotImplementedForEnhancedUI {
                        return .notImplemented
                    }
                    return .success
                }
            }
        )

        let app101 = AXUIElementCreateApplication(101)
        lifecycle.activateIfNeeded(pid: 101, appElement: app101)
        // Second call on the same PID must be a zero-IPC no-op.
        let writesAfterFirst = store.lock.withLock { store.writes.count }
        lifecycle.activateIfNeeded(pid: 101, appElement: app101)
        XCTAssertEqual(store.lock.withLock { store.writes.count }, writesAfterFirst)
        XCTAssertEqual(store.lock.withLock { store.values[101]?["AXManualAccessibility"] }, true)
        XCTAssertEqual(store.lock.withLock { store.values[101]?["AXEnhancedUserInterface"] }, true)

        // Switching to PID 202 restores PID 101 back to false, activates only AXManualAccessibility on 202.
        lifecycle.restoreAll(exceptPID: 202)
        XCTAssertEqual(store.lock.withLock { store.values[101]?["AXManualAccessibility"] }, false)
        XCTAssertEqual(store.lock.withLock { store.values[101]?["AXEnhancedUserInterface"] }, false)

        let app202 = AXUIElementCreateApplication(202)
        lifecycle.activateIfNeeded(pid: 202, appElement: app202)
        XCTAssertEqual(store.lock.withLock { store.values[202]?["AXManualAccessibility"] }, true)
        XCTAssertEqual(store.lock.withLock { store.values[202]?["AXEnhancedUserInterface"] }, true)

        // Native AppKit PID 303 returns .attributeUnsupported -> tracked empty, no restore writes emitted.
        let app303 = AXUIElementCreateApplication(303)
        lifecycle.activateIfNeeded(pid: 303, appElement: app303)
        XCTAssertEqual(lifecycle.trackedPIDsForTesting()[303], [])

        // Full restore (task finished / idle) resets ONLY self-flipped attributes; VoiceOver's flag stays true!
        lifecycle.restoreAll(exceptPID: nil)
        XCTAssertEqual(store.lock.withLock { store.values[202]?["AXManualAccessibility"] }, false)
        XCTAssertEqual(
            store.lock.withLock { store.values[202]?["AXEnhancedUserInterface"] },
            true,
            "VoiceOver's pre-existing AXEnhancedUserInterface=true must never be disabled"
        )
        let restoreWritesFor303 = store.lock.withLock {
            store.writes.filter { $0.0 == 303 && $0.2 == false }
        }
        XCTAssertTrue(restoreWritesFor303.isEmpty, "Unsupported native AppKit app must not receive false restore writes")
    }

    func testTakeoverQuietWaitSuppressesAXInvalidationScanAndCooldownCoalescesTrailingEdge() {
        let sockPath = "/tmp/skydive-smooth-ax-\(UUID().uuidString.prefix(8)).sock"
        let coordinator = SkydiveCoordinator(
            socketPath: sockPath,
            authToken: String(repeating: "d", count: 64),
            shouldExitOnStop: false,
            allowDemoCapture: false
        )

        coordinator.setSessionAndMicActiveForTesting(
            sessionId: "ax-throttle-session",
            visible: true,
            streaming: false,
            micState: .off
        )
        // Enter active turn so AX observation is enabled.
        coordinator.handleEnvelopeForTesting(
            WireEnvelope(
                type: "overlay.status",
                id: "st-working",
                seq: 1,
                ts: 1_000,
                data: ["state": .string("working"), "label": .string("Working")]
            )
        )
        XCTAssertTrue(coordinator.shouldObserveAXForTesting())
        XCTAssertTrue(
            coordinator.enqueueAXObservationForTesting(
                frameSeq: 10,
                pid: 4242,
                bundleID: "com.electron.Lark"
            )
        )
        let nowMs = SkydiveProtocolConstants.monotonicNowMs()
        coordinator.setSupportsAXRevisionForTesting(true, lastScanMs: nowMs)

        // During physical user takeover quiet wait, non-forced invalidation must NOT schedule a scan.
        coordinator.recordPointerActivityForTesting(nowMs: nowMs, pointerQuietMs: 1_000)
        coordinator.triggerUserTakeoverForTesting(scope: .pointer)
        coordinator.triggerAXInvalidationForTesting(pid: 4242, kind: .focusChanged)
        let duringTakeover = coordinator.isAXScanScheduledForTesting()
        XCTAssertFalse(duringTakeover.scheduled, "AX invalidation must not start cross-process scan during takeover quiet wait")

        // After stopping and entering a fresh active turn with a recent scan, event invalidation
        // must coalesce with trailing-edge cooldown delay (> 0ms) instead of firing at 0ms.
        coordinator.handleEnvelopeForTesting(
            WireEnvelope(
                type: "overlay.status",
                id: "st-idle",
                seq: 2,
                ts: 2_000,
                data: ["state": .string("idle"), "label": .string("Idle")]
            )
        )
        coordinator.handleEnvelopeForTesting(
            WireEnvelope(
                type: "overlay.status",
                id: "st-working-2",
                seq: 3,
                ts: 3_000,
                data: ["state": .string("working"), "label": .string("Working")]
            )
        )
        XCTAssertTrue(
            coordinator.enqueueAXObservationForTesting(
                frameSeq: 11,
                pid: 4242,
                bundleID: "com.electron.Lark"
            )
        )
        coordinator.setSupportsAXRevisionForTesting(true, lastScanMs: SkydiveProtocolConstants.monotonicNowMs())
        coordinator.triggerAXInvalidationForTesting(pid: 4242, kind: .focusChanged)
        let duringCooldown = coordinator.isAXScanScheduledForTesting()
        XCTAssertTrue(duringCooldown.scheduled, "Trailing-edge scan must still be scheduled, never dropped")
        XCTAssertTrue(duringCooldown.delayed, "Recent AX scan must enforce cooldown delay before rescanning")
    }

    func testMouseMovedFastPathPreservesQuietTrackerDuringTakeoverAndSkipsIdleGuardianWork() throws {
        let tracker = ChannelQuietTracker(pointerMs: 120)
        let tap = UserInputTap(quietTracker: tracker, secureInputChecker: { false })
        tap.setMode(.drive)
        tap.setDrivingTurn(false) // Matches post-takeover state where `driving == false`

        let guardianCalls = OSAllocatedUnfairLock(initialState: 0)
        tap.onGuardianInput = { allow in
            guardianCalls.withLock { $0 += 1 }
            return allow
        }

        let source = CGEventSource(stateID: .privateState)
        let first = try XCTUnwrap(CGEvent(
            mouseEventSource: source,
            mouseType: .mouseMoved,
            mouseCursorPosition: CGPoint(x: 100, y: 100),
            mouseButton: .left
        ))
        let second = try XCTUnwrap(CGEvent(
            mouseEventSource: source,
            mouseType: .mouseMoved,
            mouseCursorPosition: CGPoint(x: 160, y: 100),
            mouseButton: .left
        ))

        XCTAssertNotNil(tap.handlePhysicalInput(type: .mouseMoved, event: first, activeTap: true))
        let resumeAfterFirst = tracker.resumeAfter
        XCTAssertTrue(resumeAfterFirst > 0, "First pointer move while !driving must still record quietTracker timestamp")

        Thread.sleep(forTimeInterval: 0.015)
        XCTAssertNotNil(tap.handlePhysicalInput(type: .mouseMoved, event: second, activeTap: true))
        XCTAssertGreaterThan(
            tracker.resumeAfter,
            resumeAfterFirst,
            "Subsequent pointer movement during takeover (!driving) must keep extending quietTracker deadline"
        )
        XCTAssertEqual(guardianCalls.withLock { $0 }, 2, "Mouse move still invokes guardian hook so active prompts can cancel safely")
    }

    func testTakeoverIsInQuietWaitCoversSpeechHoldAndPointerQuietWindow() {
        let tracker = ChannelQuietTracker(pointerMs: 100, keyboardMs: 100, clickMs: 100)
        let gate = Takeover()
        XCTAssertFalse(gate.isInQuietWait(tracker: tracker, now: 1_000))

        _ = gate.begin(at: 1_000)
        tracker.recordHumanEvent(channel: .pointer, nowMs: 1_010)
        XCTAssertTrue(gate.isInQuietWait(tracker: tracker, now: 1_050))
        XCTAssertFalse(gate.isInQuietWait(tracker: tracker, now: 1_120))

        gate.pauseForSpeech()
        XCTAssertTrue(gate.isInQuietWait(tracker: tracker, now: 1_500))
        _ = gate.resumeAfterSpeech(at: 1_500)
        XCTAssertFalse(gate.isInQuietWait(tracker: tracker, now: 1_500))
    }

    func testCoordinatorGuardianInputReturnsFalseImmediatelyWhenNoReviewOrConfirmPending() {
        let sockPath = "/tmp/skydive-guard-fast-\(UUID().uuidString.prefix(8)).sock"
        let coordinator = SkydiveCoordinator(
            socketPath: sockPath,
            authToken: String(repeating: "e", count: 64),
            shouldExitOnStop: false,
            allowDemoCapture: false
        )
        XCTAssertFalse(coordinator.invokeGuardianInputForTesting(hardwareTab: false))
        XCTAssertFalse(coordinator.invokeGuardianInputForTesting(hardwareTab: true))
    }
}
