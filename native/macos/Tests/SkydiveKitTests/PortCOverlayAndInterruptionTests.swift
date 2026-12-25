import AppKit
import XCTest
@testable import SkydiveKit

@available(macOS 14.0, *)
final class PortCOverlayAndInterruptionTests: XCTestCase {
    @MainActor
    private func maybeSaveSnapshot(_ controller: OverlayWindowController, name: String) throws {
        guard let dir = ProcessInfo.processInfo.environment["SKYDIVE_PORT_C_SCREENSHOT_DIR"],
              !dir.isEmpty else { return }
        let url = URL(fileURLWithPath: dir, isDirectory: true)
        try FileManager.default.createDirectory(at: url, withIntermediateDirectories: true)
        if let png = controller.captureHUDRegionSnapshotPNG() {
            try png.write(to: url.appendingPathComponent(name))
        }
    }

    @MainActor
    func testConsecutiveUserQuestionsNeverDuplicateIntoTopReplyBubbleAndSupportRollback() async throws {
        _ = NSApplication.shared
        let controller = OverlayWindowController(allowDemoCapture: true)
        controller.updateMode(.drive)
        controller.setVisibility(visible: true)
        defer { controller.setVisibility(visible: false) }
        try await Task.sleep(nanoseconds: 50_000_000)

        // Long (>26 chars) and multiline non-terminal captions during consecutive turns:
        let longWorkingCaption = "Opening System Settings > Privacy & Security"
        let multilineThinkingCaption = "Inspecting Calculator window\nChecking display value"

        XCTAssertNil(
            OverlayWindowController.externalReplyText(
                for: .thinking,
                label: multilineThinkingCaption,
                detail: nil
            )
        )
        XCTAssertNil(
            OverlayWindowController.externalReplyText(
                for: .working,
                label: longWorkingCaption,
                detail: nil
            )
        )
        XCTAssertNil(
            OverlayWindowController.externalReplyText(
                for: .waiting,
                label: "Waiting for fresh post-action screenshot frame",
                detail: nil
            )
        )

        // Question 1: active working state -> WorkingPill shows compact caption, ReplyBubble stays hidden!
        controller.beginFollowUp()
        controller.updateState(.working, label: longWorkingCaption, detail: nil)
        try await Task.sleep(nanoseconds: 340_000_000)
        XCTAssertFalse(controller.isReplyBubbleVisible)
        XCTAssertTrue(controller.isWorkingPillVisible)
        XCTAssertNotNil(controller.displayedWorkingPillCaption)
        try maybeSaveSnapshot(controller, name: "01-working-action.png")

        // Pure action finishes with generic "Done" -> ZERO ReplyBubble!
        controller.updateState(.done, label: "Done", detail: nil)
        try await Task.sleep(nanoseconds: 60_000_000)
        XCTAssertFalse(controller.isReplyBubbleVisible)

        // Question 2 (consecutive follow-up): thinking -> spoken/visible reply
        controller.beginFollowUp()
        controller.updateState(.thinking, label: multilineThinkingCaption, detail: nil)
        try await Task.sleep(nanoseconds: 170_000_000)
        XCTAssertFalse(controller.isReplyBubbleVisible)

        // Rollback verification (`suppressNonTerminalReplyBubble = false`): restores legacy >26-char promotion
        XCTAssertEqual(
            OverlayWindowController.externalReplyText(
                for: .working,
                label: longWorkingCaption,
                detail: nil,
                suppressNonTerminalReplyBubble: false
            ),
            longWorkingCaption
        )
    }

    @MainActor
    func testSpokenReply98x98RetainsReplyBubbleWhileSpeakingAndHidesAfterSpeechEnds() async throws {
        _ = NSApplication.shared
        let controller = OverlayWindowController(allowDemoCapture: true)
        controller.replyAutoHideOverrideSeconds = 0.35
        controller.updateMode(.drive)
        controller.setVisibility(visible: true)
        defer { controller.setVisibility(visible: false) }
        try await Task.sleep(nanoseconds: 40_000_000)

        // Start TTS speech ("98 × 98 = 9604" / "九千六百零四") BEFORE terminal auto-hide fires:
        controller.updateSpeakingState(true)
        controller.showReplyBubble("98 × 98 = 9604")
        controller.updateState(.done, label: "Done", detail: nil)
        for _ in 0..<25 where controller.displayedReplyBubbleText != "98 × 98 = 9604" {
            try await Task.sleep(nanoseconds: 25_000_000)
        }

        XCTAssertTrue(controller.isReplyBubbleVisible)
        XCTAssertEqual(controller.displayedReplyBubbleText, "98 × 98 = 9604")
        try maybeSaveSnapshot(controller, name: "04-spoken-reply-9604.png")

        // Wait an additional 420ms (> 350ms auto-hide timer!) while `isSpeaking == true`:
        // Reply bubble MUST NOT vanish while TTS is still speaking!
        try await Task.sleep(nanoseconds: 420_000_000)
        XCTAssertTrue(controller.isReplyBubbleVisible, "Reply bubble must remain visible throughout TTS playback")
        XCTAssertEqual(controller.displayedReplyBubbleText, "98 × 98 = 9604")

        // Auto-hide starts after the queued presentation and text reveal.
        // Wait for the observable transition without assuming a run-loop speed.
        func waitForDismissal() async throws {
            let deadline = ContinuousClock.now + .seconds(2)
            while controller.isReplyBubbleVisible && ContinuousClock.now < deadline {
                try await Task.sleep(for: .milliseconds(20))
            }
        }

        controller.updateSpeakingState(false)
        try await waitForDismissal()
        XCTAssertFalse(controller.isReplyBubbleVisible, "Reply bubble should auto-hide after TTS finishes")

        // Rollback verification (`deferReplyAutoHideWhileSpeaking = false`): auto-hides even if speaking
        controller.replyAutoHideOverrideSeconds = 0.09
        controller.deferReplyAutoHideWhileSpeaking = false
        controller.updateSpeakingState(true)
        controller.showReplyBubble("98 × 98 = 9604")
        controller.updateState(.done, label: "Done", detail: nil)
        // Both calls above enqueue main-queue work. Observe the presentation
        // before testing dismissal so a bubble that never appeared cannot pass.
        await withCheckedContinuation { (ready: CheckedContinuation<Void, Never>) in
            DispatchQueue.main.async { ready.resume() }
        }
        XCTAssertTrue(controller.isReplyBubbleVisible)
        try await waitForDismissal()
        XCTAssertFalse(controller.isReplyBubbleVisible, "Rollback must still dismiss the bubble during speech")
    }

    @MainActor
    func testWaitingConfirmTerminalPauseAndVisibleClickThroughAnnotationsWithClear() async throws {
        _ = NSApplication.shared
        let controller = OverlayWindowController(allowDemoCapture: true)
        controller.updateMode(.drive)
        controller.setVisibility(visible: true)
        defer { controller.setVisibility(visible: false) }
        try await Task.sleep(nanoseconds: 50_000_000)

        // 1. Waiting-for-confirmation state (GuardianCard visible)
        let shownConfirm: Bool = await withCheckedContinuation { continuation in
            controller.showConfirmRequest(
                ConfirmRequestPayload(
                    checkId: "chk-1",
                    frameGen: 1,
                    command: ComputerCommand(
                        line: "press cmd+delete",
                        verb: "press",
                        args: [.string("cmd+delete")]
                    ),
                    mode: .drive,
                    inputCapturePID: getpid(),
                    targetBundleId: "com.apple.calculator",
                    confirmId: "cfm-portc-1",
                    cmdId: "cmd-portc-1",
                    summary: "Allow Delete Forever?",
                    countdownS: 10,
                    turnId: "turn-1",
                    actionId: "act-1"
                ),
                onShown: { continuation.resume(returning: $0) }
            )
        }
        try await Task.sleep(nanoseconds: 60_000_000)
        XCTAssertTrue(shownConfirm)
        XCTAssertTrue(controller.isConfirmCardVisible)
        try maybeSaveSnapshot(controller, name: "02-waiting-confirm.png")

        // Cancel pending confirm cleanly, then transition to terminal pause state
        controller.cancelPendingConfirm(id: "cfm-portc-1")
        controller.beginFollowUp()
        controller.updateState(
            .paused,
            label: "Screen made no progress, please take over.",
            detail: "stagnant_ui_loop"
        )
        try await Task.sleep(nanoseconds: 420_000_000)
        XCTAssertFalse(controller.isConfirmCardVisible)
        XCTAssertTrue(controller.isReplyBubbleVisible)
        try maybeSaveSnapshot(controller, name: "03-paused-terminal.png")
        controller.hideReplyBubble()
        try await Task.sleep(nanoseconds: 40_000_000)

        // 2. Annotate (`circle`, `rect`, `line` with endpoint-anchored label) -> visible -> click-through -> clear!
        XCTAssertEqual(controller.totalActiveAnnotationCount, 0)
        controller.drawInk(
            payload: InkDrawPayload(
                shape: "circle",
                rect: [220, 220, 80, 80],
                end: nil,
                color: "#00FFFF",
                text: "Equals",
                ttlMs: 300_000,
                clip: nil
            )
        )
        controller.drawInk(
            payload: InkDrawPayload(
                shape: "rect",
                rect: [340, 220, 120, 64],
                end: nil,
                color: "#0000FF",
                text: "Display",
                ttlMs: 8_000,
                clip: nil
            )
        )
        controller.drawInk(
            payload: InkDrawPayload(
                shape: "line",
                rect: [180, 180, 1, 1],
                end: [340, 220],
                color: "#008080",
                text: "Target Link",
                ttlMs: 8_000,
                clip: nil
            )
        )
        try await Task.sleep(nanoseconds: 140_000_000)
        XCTAssertEqual(controller.totalActiveAnnotationCount, 3)
        XCTAssertTrue(controller.secondaryCanvasIgnoreMouseEventsFlags.allSatisfy { $0 })
        // Move pointer far outside HUD capsule and verify click-through passthrough (`ignoresMouseEvents`)
        controller.refreshMousePassthrough(screenPoint: NSPoint(x: 12, y: 12))
        try maybeSaveSnapshot(controller, name: "05-annotation-visible-and-cleared.png")

        // Explicit clear removes all annotations across primary & secondary canvases
        controller.clearInk()
        try await Task.sleep(nanoseconds: 40_000_000)
        XCTAssertEqual(controller.totalActiveAnnotationCount, 0)
    }
}
