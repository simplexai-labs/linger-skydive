import ApplicationServices
import XCTest
@testable import SkydiveKit

final class PlannerPauseTests: XCTestCase {
    typealias Snapshot = CapsuleStateTransitionDebouncer.Snapshot

    func testStrictTurnCancelReportsLateHoldAndReleaseFailureBeforeIdle() {
        var allowed = false
        var releases = 0
        let tracker = ModifierTracker(releasePermission: { allowed }) { event, pid in
            XCTAssertEqual(pid, 90001)
            XCTAssertEqual(event.type, .keyUp)
            releases += 1
        }
        tracker.markKeyDown("d", code: 2, targetPID: 90001)
        XCTAssertFalse(SkydiveCoordinator.releasePendingInputs(tracker, state: .working, strict: true))
        XCTAssertEqual(tracker.snapshotHeld(), ["key:d"])
        XCTAssertEqual(releases, 0)
        allowed = true
        XCTAssertTrue(SkydiveCoordinator.releasePendingInputs(tracker, state: .working, strict: true))
        XCTAssertEqual(releases, 1)
        XCTAssertTrue(tracker.snapshotHeld().isEmpty)
    }

    func testTerminalPauseEndsDriveAndRestoresSubmissionWhileKeepingInputMethodProtection() {
        for reason in ["stagnant_ui_loop", "action_mode_required"] {
            let status = Snapshot(state: .paused, label: "Take over or try another action.", detail: reason)
            XCTAssertEqual(status.state, .paused)
            XCTAssertEqual(status.taskState, .idle)
            XCTAssertTrue(SkydiveCoordinator.isTerminalTurnState(status.taskState))
            XCTAssertFalse(OverlayWindowController.shouldShowStopButton(for: status.taskState))
            XCTAssertTrue(OverlayWindowController.shouldShowSendButton(
                composerOpen: true, text: "next", state: status.taskState))
            XCTAssertFalse(OverlayWindowController.shouldShowSendButton(
                composerOpen: true, text: "next", state: status.taskState, hasMarkedText: true))
            XCTAssertEqual(SkydiveCoordinator.presentationState(task: status.taskState, nativeListening: true), .listening)
        }
    }

    func testBothTerminalPauseReasonsReleaseLateHoldsOnlyForTheOriginalRecipient() {
        for reason in ["stagnant_ui_loop", "action_mode_required"] {
            var keys: [Int64] = []
            let tracker = ModifierTracker(releasePermission: { true }) { event, pid in
                XCTAssertEqual(pid, 90001)
                XCTAssertEqual(event.type, .keyUp)
                keys.append(event.getIntegerValueField(.keyboardEventKeycode))
            }
            tracker.markKeyDown("d", code: 2, targetPID: 90001)
            let pause = Snapshot(state: .paused, label: "Paused", detail: reason)
            SkydiveCoordinator.releasePendingInputs(tracker, state: .thinking)
            XCTAssertTrue(keys.isEmpty)
            SkydiveCoordinator.releasePendingInputs(tracker, state: pause.taskState)
            SkydiveCoordinator.releasePendingInputs(tracker, state: pause.taskState)
            XCTAssertTrue(tracker.snapshotHeld().isEmpty)
            XCTAssertEqual(keys, [2])
        }
    }

    func testPrivacySuppressesPauseTextAndDetailWithoutRevivingTheTurn() {
        let update = Snapshot(state: .paused, label: "Take over.", detail: "stagnant_ui_loop")
        let hidden = update.forDisplay(allowText: false)
        XCTAssertEqual(update.forDisplay(allowText: true), update)
        XCTAssertEqual(hidden, Snapshot(state: .idle, label: "Idle", detail: nil))
        XCTAssertNil(OverlayWindowController.externalReplyText(
            for: hidden.state, label: hidden.label, detail: hidden.detail))
    }

    func testOtherPausesAndMismatchedStateKeepTheirOriginalSemantics() {
        for reason in [nil, "privacy_paused", "user_takeover", "voice_paused", "stagnant_ui_loop_extra"] {
            let paused = Snapshot(state: .paused, label: "Paused", detail: reason)
            XCTAssertEqual(paused.taskState, .paused)
            XCTAssertFalse(SkydiveCoordinator.isTerminalTurnState(paused.taskState))
            XCTAssertFalse(OverlayWindowController.shouldShowSendButton(
                composerOpen: true, text: "draft", state: paused.taskState))
            XCTAssertEqual(SkydiveCoordinator.presentationState(task: paused.taskState, nativeListening: true), .paused)
        }
        for state: BuddyState in [.working, .thinking, .listening, .waiting] {
            XCTAssertEqual(Snapshot(state: state, label: "", detail: "stagnant_ui_loop").taskState, state)
        }
    }

    func testTerminalPauseShowsShortLocalizedInstructionsWithoutTechnicalCodes() {
        let label = "\u{753b}\u{9762}\u{6ca1}\u{6709}\u{8fdb}\u{5c55}\u{ff0c}\u{8bf7}\u{63a5}\u{7ba1}\u{3002}"
        for reason in ["stagnant_ui_loop", "action_mode_required"] {
            XCTAssertEqual(OverlayWindowController.externalReplyText(for: .paused, label: label, detail: reason), label)
        }
    }
}
