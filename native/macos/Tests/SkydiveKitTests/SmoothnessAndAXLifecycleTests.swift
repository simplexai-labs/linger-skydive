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
                store.lock.withLock {
                    if let val = store.values[pid]?[attr] {
                        return .value(val)
                    }
                    return .unset
                }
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

        // Transient IPC timeout / error must NEVER claim ownership or disable VoiceOver's flag on restore.
        let transientLifecycle = AXAttributeLifecycle(
            readBool: { _, _, _ in .transientError },
            writeBool: { pid, _, attr, value in
                store.lock.withLock { store.writes.append((pid, attr, value)) }
                return .success
            }
        )
        let writesBeforeTransient = store.lock.withLock { store.writes.count }
        let app404 = AXUIElementCreateApplication(404)
        transientLifecycle.activateIfNeeded(pid: 404, appElement: app404)
        XCTAssertNil(
            transientLifecycle.trackedPIDsForTesting()[404],
            "Transient IPC error must not permanently cache empty set for pid"
        )
        transientLifecycle.restoreAll(exceptPID: nil)
        XCTAssertEqual(
            store.lock.withLock { store.writes.count },
            writesBeforeTransient,
            "Transient AX read failure must neither write nor restore attributes"
        )

        // Unsupported native AppKit attributes cache `[]` after one probe with zero repeat IPCs.
        let readCalls = OSAllocatedUnfairLock(initialState: 0)
        let unsupportedLifecycle = AXAttributeLifecycle(
            readBool: { _, _, _ in
                readCalls.withLock { $0 += 1 }
                return .unsupported
            },
            writeBool: { _, _, _, _ in .attributeUnsupported }
        )
        let app505 = AXUIElementCreateApplication(505)
        unsupportedLifecycle.activateIfNeeded(pid: 505, appElement: app505)
        let readsAfterFirst = readCalls.withLock { $0 }
        XCTAssertEqual(unsupportedLifecycle.trackedPIDsForTesting()[505], [])
        unsupportedLifecycle.activateIfNeeded(pid: 505, appElement: app505)
        XCTAssertEqual(readCalls.withLock { $0 }, readsAfterFirst, "Unsupported app must not be re-probed on subsequent scans")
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

    func testStalePreemptedAXWorkItemNeverClearsReplacementForceSequence() {
        let sockPath = "/tmp/skydive-stale-ax-\(UUID().uuidString.prefix(8)).sock"
        let coordinator = SkydiveCoordinator(
            socketPath: sockPath,
            authToken: String(repeating: "f", count: 64),
            shouldExitOnStop: false,
            allowDemoCapture: false
        )
        coordinator.setSessionAndMicActiveForTesting(
            sessionId: "stale-ax-session",
            visible: true,
            streaming: true,
            micState: .listening
        )
        let afterStale = coordinator.simulateStaleAXScanInvocationForTesting(forceFrameSeq: 77)
        XCTAssertTrue(afterStale.scheduled, "Stale preempted work item must not clear axScanScheduled of replacement item")
        XCTAssertEqual(afterStale.forceSeq, 77, "Stale preempted work item must not clear axForceSequence of replacement item")
    }

    func testFinishPointerReturnAbortsWhenTakeoverOrTurnEndRacesOutsideLock() {
        let tap = UserInputTap(secureInputChecker: { false })
        let seeded = CGPoint(x: 10, y: 20)
        let origin = CGPoint(x: 40, y: 50)
        let delivered = CGPoint(x: 300, y: 200)
        tap.setMode(.drive)
        tap.setDrivingTurn(true, initialCursor: seeded)

        // 1. User moves pointer between initial take and pre-warp re-read -> warp never runs.
        let rev0 = tap.beginReturnPositionForTesting(origin: origin, delivered: delivered)
        var readCount = 0
        var warpCalled = false
        let finishedAfterCursorMove = tap.performPointerReturn(
            expected: rev0,
            readCursor: {
                readCount += 1
                return readCount == 1 ? delivered : CGPoint(x: delivered.x + 25, y: delivered.y)
            },
            displayActive: { _ in true },
            warp: { _ in
                warpCalled = true
                return true
            }
        )
        XCTAssertFalse(finishedAfterCursorMove)
        XCTAssertFalse(warpCalled, "Live cursor movement before warp must abort before CGWarpMouseCursorPosition")
        XCTAssertEqual(tap.lastSyntheticCursorForTesting(), seeded)

        // 2. User takeover cancels returnPosition while warp is in progress outside lock.
        let rev1 = tap.beginReturnPositionForTesting(origin: origin, delivered: delivered)
        let finishedAfterCancel = tap.performPointerReturn(
            expected: rev1,
            readCursor: { delivered },
            displayActive: { _ in true },
            warp: { _ in
                tap.cancelPointerReturn()
                return true
            }
        )
        XCTAssertFalse(finishedAfterCancel, "Concurrent cancelPointerReturn must prevent clobbering lastSyntheticCursor/returnPosition")
        XCTAssertEqual(tap.lastSyntheticCursorForTesting(), seeded)

        // 3. Turn ends before post-warp state update -> lastSyntheticCursor stays nil.
        let rev2 = tap.beginReturnPositionForTesting(origin: origin, delivered: delivered)
        let finishedAfterTurnEnd = tap.performPointerReturn(
            expected: rev2,
            readCursor: { delivered },
            displayActive: { _ in true },
            warp: { _ in
                tap.setDrivingTurn(false)
                return true
            }
        )
        XCTAssertFalse(finishedAfterTurnEnd, "Concurrent setDrivingTurn(false) must prevent clobbering post-turn state")
        XCTAssertNil(tap.lastSyntheticCursorForTesting())
    }

    func testStopOnMainThreadDoesNotDeadlockWithAXQueueMainSync() {
        XCTAssertTrue(Thread.isMainThread)
        let sockPath = "/tmp/skydive-stop-deadlock-\(UUID().uuidString.prefix(8)).sock"
        let coordinator = SkydiveCoordinator(
            socketPath: sockPath,
            authToken: String(repeating: "h", count: 64),
            shouldExitOnStop: false,
            allowDemoCapture: false
        )
        let axQueueRunning = DispatchSemaphore(value: 0)
        let mainHopDone = expectation(description: "in-flight axQueue main.sync completes cleanly after stop()")

        // Simulate an active AX scan blocked in resolveTargetApplication -> DispatchQueue.main.sync.
        coordinator.enqueueAXQueueBlockForTesting {
            axQueueRunning.signal()
            DispatchQueue.main.sync {
                mainHopDone.fulfill()
            }
        }
        XCTAssertEqual(axQueueRunning.wait(timeout: .now() + 2.0), .success)

        // Calling stop() on Main while axQueue is waiting on DispatchQueue.main.sync must NOT deadlock.
        coordinator.stop(reason: "shutdown")
        wait(for: [mainHopDone], timeout: 2.0)
    }

    func testPreHIDThinkingAndNonHIDLabelsDoNotArmDrivingTurnAndTakeoverNeverSelfRearms() {
        let sockPath = "/tmp/skydive-pre-hid-takeover-\(UUID().uuidString.prefix(8)).sock"
        let coordinator = SkydiveCoordinator(
            socketPath: sockPath,
            authToken: String(repeating: "t", count: 64),
            shouldExitOnStop: false,
            allowDemoCapture: false
        )
        coordinator.handleEnvelopeForTesting(
            WireEnvelope(
                type: "session.created",
                id: "sess-whi-2025",
                seq: 1,
                ts: 10,
                data: [
                    "session_id": .string("s-whi-2025"),
                    "mode": .string("drive"),
                    "visible": .bool(true),
                    "quiet_periods": .object([
                        "pointer_ms": .int(0),
                        "keyboard_ms": .int(0),
                        "click_ms": .int(0),
                    ]),
                ]
            )
        )

        // 1. Pre-HID `.thinking` (waiting for model TTFT / Q&A) and non-HID `.working` (`open_app`)
        //    must NOT arm `isDrivingTurn` so mouse nudges or key releases never silently kill the turn.
        coordinator.handleEnvelopeForTesting(
            WireEnvelope(
                type: "computer.label.updated",
                id: "lbl-think-1",
                seq: 2,
                ts: 20,
                data: ["state": .string("thinking"), "label": .string("Thinking...")]
            )
        )
        XCTAssertFalse(coordinator.isDrivingTurnForTesting(), "Pre-HID .thinking must not arm isDrivingTurn")

        coordinator.handleEnvelopeForTesting(
            WireEnvelope(
                type: "computer.label.updated",
                id: "lbl-open-app",
                seq: 3,
                ts: 30,
                data: ["state": .string("working"), "label": .string("Opening Google Chrome...")]
            )
        )
        XCTAssertFalse(coordinator.isDrivingTurnForTesting(), "Non-HID working label (open_app) must not arm isDrivingTurn")

        // 2. Once physical HID actuation begins in this turn, isDrivingTurn arms and persists
        //    across subsequent `.thinking` / `.working` steps of the same turn.
        coordinator.markPhysicalHIDStartedForActiveTurn()
        XCTAssertTrue(coordinator.isDrivingTurnForTesting(), "Physical HID command must arm isDrivingTurn")

        coordinator.handleEnvelopeForTesting(
            WireEnvelope(
                type: "computer.label.updated",
                id: "lbl-think-step2",
                seq: 4,
                ts: 40,
                data: ["state": .string("thinking"), "label": .string("Thinking...")]
            )
        )
        XCTAssertTrue(coordinator.isDrivingTurnForTesting(), "Subsequent step of an active HID turn must keep isDrivingTurn armed")

        // 3. User takeover immediately disarms isDrivingTurn and requestResumeFrame must NOT
        //    synchronously self-re-arm it even when pointerQuietPeriodMs == 0.
        coordinator.triggerUserTakeoverForTesting(scope: .pointer)
        XCTAssertFalse(coordinator.isDrivingTurnForTesting(), "user_takeover must immediately disarm isDrivingTurn without synchronous re-arm")
        Thread.sleep(forTimeInterval: 0.05)
        XCTAssertFalse(coordinator.isDrivingTurnForTesting(), "requestResumeFrame must not self-re-arm isDrivingTurn after takeover")

        // 4. Terminal `.done` clears turnHasPhysicalHID so the next turn starts pre-HID again.
        coordinator.markPhysicalHIDStartedForActiveTurn()
        XCTAssertTrue(coordinator.isDrivingTurnForTesting())
        coordinator.handleEnvelopeForTesting(
            WireEnvelope(
                type: "computer.label.updated",
                id: "lbl-done",
                seq: 5,
                ts: 50,
                data: ["state": .string("done"), "label": .string("Done")]
            )
        )
        XCTAssertFalse(coordinator.isDrivingTurnForTesting())
        coordinator.handleEnvelopeForTesting(
            WireEnvelope(
                type: "computer.label.updated",
                id: "lbl-next-turn",
                seq: 6,
                ts: 60,
                data: ["state": .string("thinking"), "label": .string("Thinking...")]
            )
        )
        XCTAssertFalse(coordinator.isDrivingTurnForTesting(), "New turn after terminal state must start with isDrivingTurn=false")

        // 5. P1-1 race guard: a stale cancellation generation (takeover raced ahead of pre-dispatch AX)
        //    or post-terminal command must NEVER re-arm isDrivingTurn or leak turnHasPhysicalHID.
        let staleGen = coordinator.currentCancelGenerationForTesting()
        coordinator.triggerUserTakeoverForTesting(scope: .pointer)
        XCTAssertFalse(
            coordinator.markPhysicalHIDStartedForActiveTurn(expectedGeneration: staleGen),
            "Cancelled enqueueGen must never re-arm turnHasPhysicalHID/isDrivingTurn"
        )
        XCTAssertFalse(coordinator.turnHasPhysicalHIDForTesting())
        XCTAssertFalse(coordinator.isDrivingTurnForTesting())

        coordinator.handleEnvelopeForTesting(
            WireEnvelope(
                type: "computer.label.updated",
                id: "lbl-done-race",
                seq: 7,
                ts: 70,
                data: ["state": .string("done"), "label": .string("Done")]
            )
        )
        let postDoneGen = coordinator.currentCancelGenerationForTesting()
        XCTAssertFalse(
            coordinator.markPhysicalHIDStartedForActiveTurn(expectedGeneration: postDoneGen),
            "Command completing after terminal state must never persist turnHasPhysicalHID into next turn"
        )
        XCTAssertFalse(coordinator.turnHasPhysicalHIDForTesting())
        XCTAssertFalse(coordinator.isDrivingTurnForTesting())
    }

    func testExternalMutatingInputDuringPreHIDThinkingSupersedesStaleFrameWhileMouseMoveAndKeyUpDoNot() throws {
        let tap = UserInputTap(secureInputChecker: { false })
        tap.setMode(.drive)
        tap.setDrivingTurn(false)
        let insideComposer = OSAllocatedUnfairLock(initialState: false)
        tap.isPointInsideComposer = { _ in insideComposer.withLock { $0 } }

        let fence = DisplayFrameFence()
        let policy = PrivacyPolicy()
        let executor = CommandExecutor(
            privacyPolicy: policy,
            frameFence: fence,
            axBuilder: AXSnapshotBuilder(privacyPolicy: policy),
            modifierTracker: ModifierTracker(),
            inputTap: tap,
            frontmostBundleIDProvider: { "com.google.Chrome" },
            secureInputChecker: { false }
        )
        let src = CGEventSource(stateID: .privateState)

        // 1. Mouse move, keyUp, flagsChanged, and clicks inside the Skydive composer must NOT mark external mutating input.
        let moveEvt = try XCTUnwrap(CGEvent(mouseEventSource: src, mouseType: .mouseMoved, mouseCursorPosition: CGPoint(x: 100, y: 100), mouseButton: .left))
        _ = tap.handlePhysicalInput(type: .mouseMoved, event: moveEvt, activeTap: false)
        let keyUpEvt = try XCTUnwrap(CGEvent(keyboardEventSource: src, virtualKey: 36, keyDown: false))
        _ = tap.handlePhysicalInput(type: .keyUp, event: keyUpEvt, activeTap: false)
        insideComposer.withLock { $0 = true }
        let composerClick = try XCTUnwrap(CGEvent(mouseEventSource: src, mouseType: .leftMouseDown, mouseCursorPosition: CGPoint(x: 120, y: 120), mouseButton: .left))
        _ = tap.handlePhysicalInput(type: .leftMouseDown, event: composerClick, activeTap: false)
        XCTAssertEqual(tap.lastExternalMutatingInputMonotonicMs, 0)
        XCTAssertFalse(executor.hasExternalMutatingInputAfter(captureMonotonicMs: 1_000))

        // 2. External click outside composer advances lastExternalMutatingInputMonotonicMs and rejects stale `type`
        //    with `user_input_superseded_frame` so TS replans instead of blindly typing into the wrong control.
        insideComposer.withLock { $0 = false }
        let extClick = try XCTUnwrap(CGEvent(mouseEventSource: src, mouseType: .leftMouseDown, mouseCursorPosition: CGPoint(x: 320, y: 240), mouseButton: .left))
        _ = tap.handlePhysicalInput(type: .leftMouseDown, event: extClick, activeTap: false)
        let externalTs = tap.lastExternalMutatingInputMonotonicMs
        XCTAssertGreaterThan(externalTs, 0)
        XCTAssertTrue(executor.hasExternalMutatingInputAfter(captureMonotonicMs: externalTs - 500))
        XCTAssertFalse(executor.hasExternalMutatingInputAfter(captureMonotonicMs: externalTs + 10))

        let staleTypePayload = ComputerCommandsPayload(
            cmdId: "cmd-stale-type",
            mode: .drive,
            frameSeq: 10,
            frameGen: fence.currentSnapshot().frameGen,
            cmds: [ComputerCommand(line: "type \"hello\"", verb: "type", args: [.string("hello")])],
            inputCaptureMonotonicMs: externalTs - 500
        )
        let outcome = executor.execute(payload: staleTypePayload, turnGeneration: executor.currentCancellationGeneration())
        XCTAssertFalse(outcome.ok)
        XCTAssertEqual(outcome.error, "user_input_superseded_frame")
        XCTAssertEqual(outcome.code, .staleContext)
        XCTAssertEqual(outcome.status, .skipped)
    }
}
