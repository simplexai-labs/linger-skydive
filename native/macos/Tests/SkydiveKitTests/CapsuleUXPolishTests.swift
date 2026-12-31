import AppKit
import XCTest
@testable import SkydiveKit

@available(macOS 14.0, *)
final class CapsuleUXPolishTests: XCTestCase {
    func testConciseErrorDisplayMapsRawErrorsToShortPhrasesAndIcons() {
        let baseUrl = OverlayWindowController.conciseErrorDisplay(
            for: #"No baseUrl configured for live HTTP provider "openai-compatible""#
        )
        XCTAssertEqual(baseUrl.message, "No model configured")
        XCTAssertEqual(baseUrl.symbolName, "exclamationmark.circle")

        // Word-boundary check: "40100ms" must match timeout, NOT HTTP 401!
        let slow = OverlayWindowController.conciseErrorDisplay(for: "Request timed out after 40100ms")
        XCTAssertEqual(slow.message, "Slow connection")
        XCTAssertEqual(slow.symbolName, "wifi.exclamationmark")

        let offline = OverlayWindowController.conciseErrorDisplay(for: "TypeError: fetch failed ECONNREFUSED")
        XCTAssertEqual(offline.message, "Connection failed")
        XCTAssertEqual(offline.symbolName, "wifi.exclamationmark")

        let auth = OverlayWindowController.conciseErrorDisplay(for: "HTTP 401 Unauthorized: invalid_api_key")
        XCTAssertEqual(auth.message, "Invalid API key")
        XCTAssertEqual(auth.symbolName, "exclamationmark.circle")

        // Permission check precedes generic voice fallback.
        let micPerm = OverlayWindowController.conciseErrorDisplay(for: "Microphone permission denied")
        XCTAssertEqual(micPerm.message, "Permissions needed")
        XCTAssertEqual(micPerm.symbolName, "lock.shield")

        let voice = OverlayWindowController.conciseErrorDisplay(for: "Local transcription failed. Check Voice settings.")
        XCTAssertEqual(voice.message, "Voice unavailable")
        XCTAssertEqual(voice.symbolName, "mic.slash")

        let voiceUnconfigured = OverlayWindowController.conciseErrorDisplay(for: "Voice not configured")
        XCTAssertEqual(voiceUnconfigured.message, "Voice not configured")
        XCTAssertEqual(voiceUnconfigured.symbolName, "mic.slash")

        let voiceKey = OverlayWindowController.conciseErrorDisplay(for: "Invalid voice key")
        XCTAssertEqual(voiceKey.message, "Invalid voice key")
        XCTAssertEqual(voiceKey.symbolName, "exclamationmark.circle")

        let brand = OverlayWindowController.conciseErrorDisplay(for: "OpenAI unreachable")
        XCTAssertEqual(brand.message, "OpenAI unreachable")
    }

    @MainActor
    func testSingleSlotMicAndStopCompactRecordingMutedWorkingAndErrorStates() async throws {
        _ = NSApplication.shared
        let controller = OverlayWindowController(allowDemoCapture: true)
        controller.replyAutoHideOverrideSeconds = 30
        var dispatchedMicActions: [MicButtonAction] = []
        controller.onMicrophoneAction = { dispatchedMicActions.append($0) }
        controller.setVisibility(visible: true, openComposer: true)
        defer { controller.setVisibility(visible: false) }
        try await Task.sleep(nanoseconds: 180_000_000)

        let snapDir = ProcessInfo.processInfo.environment["SKYDIVE_UX_SNAPSHOT_DIR"]
        func saveRetinaSnap(_ filename: String) throws {
            guard let snapDir, !snapDir.isEmpty else { return }
            let dirURL = URL(fileURLWithPath: snapDir, isDirectory: true)
            try FileManager.default.createDirectory(at: dirURL, withIntermediateDirectories: true)
            guard let png = controller.captureHUDRegionSnapshotPNG(padding: 36, minimumScale: 2.0),
                  let srcImage = NSImage(data: png) else {
                XCTFail("Failed to capture HUD snapshot for \(filename)")
                return
            }
            let size = srcImage.size
            let scale: CGFloat = 2.0
            let pw = max(1, Int(ceil(size.width * scale)))
            let ph = max(1, Int(ceil(size.height * scale)))
            guard let rep = NSBitmapImageRep(
                bitmapDataPlanes: nil,
                pixelsWide: pw,
                pixelsHigh: ph,
                bitsPerSample: 8,
                samplesPerPixel: 4,
                hasAlpha: true,
                isPlanar: false,
                colorSpaceName: .calibratedRGB,
                bytesPerRow: 0,
                bitsPerPixel: 0
            ) else { return }
            rep.size = size
            NSGraphicsContext.saveGraphicsState()
            if let ctx = NSGraphicsContext(bitmapImageRep: rep) {
                NSGraphicsContext.current = ctx
                NSColor(srgbRed: 0.91, green: 0.915, blue: 0.925, alpha: 1.0).setFill()
                NSRect(origin: .zero, size: size).fill()
                srcImage.draw(in: NSRect(origin: .zero, size: size))
            }
            NSGraphicsContext.restoreGraphicsState()
            guard let outData = rep.representation(using: .png, properties: [:]) else { return }
            try outData.write(to: dirURL.appendingPathComponent(filename))
        }

        // 1. Idle state: composer pill (240pt), Mic visible ONLY, Stop hidden.
        let idleFrame = controller.capsuleFrameForTesting
        XCTAssertEqual(idleFrame.width, OverlayWindowController.compactIdleWidth, accuracy: 1.0)
        XCTAssertTrue(controller.isMicButtonVisibleForTesting, "Idle state must show Mic icon")
        XCTAssertFalse(controller.isStopButtonVisibleForTesting, "Idle state must hide Stop icon")
        XCTAssertFalse(controller.isRecordingIndicatorVisibleForTesting)
        let idleMicRightOffset = idleFrame.width - controller.micButtonCenterInCapsuleForTesting.x
        XCTAssertEqual(idleMicRightOffset, 18.0, accuracy: 0.5)
        let idleMicScreenX = idleFrame.minX + controller.micButtonCenterInCapsuleForTesting.x
        try saveRetinaSnap("01-capsule-idle.png")

        // The capsule and its action slot must not move between states, so a second click
        // without moving the pointer stops a recording started by mistake.
        func assertActionSlotDidNotMove(_ button: CGPoint, _ state: String, line: UInt = #line) {
            let frame = controller.capsuleFrameForTesting
            XCTAssertEqual(frame.minX, idleFrame.minX, accuracy: 0.5, state, line: line)
            XCTAssertEqual(frame.width, idleFrame.width, accuracy: 0.5, state, line: line)
            XCTAssertEqual(frame.minX + button.x, idleMicScreenX, accuracy: 0.5, state, line: line)
        }

        // 2. Recording (active) state: idle width, animated dots + live pickup indicator,
        //    Stop visible ONLY at exact same trailing slot (18pt from right edge), Mic hidden.
        controller.updateState(.listening, label: "Listening", detail: nil)
        controller.updateMicrophone(.listening)
        controller.updateAudioLevel(0.68, micActive: true)
        try await Task.sleep(nanoseconds: 220_000_000)

        let recFrame = controller.capsuleFrameForTesting
        assertActionSlotDidNotMove(controller.stopButtonCenterInCapsuleForTesting, "recording")
        XCTAssertFalse(controller.isMicButtonVisibleForTesting, "Mic icon must never appear alongside Stop during recording")
        XCTAssertTrue(controller.isStopButtonVisibleForTesting, "Recording state must show Stop icon")
        XCTAssertTrue(controller.isRecordingIndicatorVisibleForTesting, "Recording dots must replace Control computer on the left")
        XCTAssertTrue(controller.isRecordingLiveIndicatorVisibleForTesting, "Active recording must show active mic pickup indicator")
        XCTAssertFalse(controller.isRecordingMutedGlyphVisibleForTesting)
        XCTAssertTrue(controller.recordingIndicatorHitTargetsSelfForTesting(), "Recording indicator must accept first mouse and route hits to itself")
        if !NSWorkspace.shared.accessibilityDisplayShouldReduceMotion {
            XCTAssertTrue(controller.isRecordingDotsAnimatingForTesting, "Recording dots must animate sequentially when active")
        }
        let recStopRightOffset = recFrame.width - controller.stopButtonCenterInCapsuleForTesting.x
        XCTAssertEqual(recStopRightOffset, idleMicRightOffset, accuracy: 0.5, "Stop and Mic must occupy the exact same right slot")
        XCTAssertEqual(
            controller.stopButtonCenterInCapsuleForTesting.y,
            controller.micButtonCenterInCapsuleForTesting.y,
            accuracy: 0.5
        )
        controller.clickRecordingIndicatorForTesting()
        XCTAssertEqual(dispatchedMicActions.last, .mute)
        try saveRetinaSnap("02-capsule-recording-active.png")
        controller.clickCapsuleBackgroundForTesting()
        XCTAssertFalse(controller.isEditorVisibleForTesting, "A click beside Stop must not replace recording with the editor")
        XCTAssertTrue(controller.isRecordingIndicatorVisibleForTesting)

        // 3. Muted state: dot animation stopped, muted glyph visible, click dispatches .unmute.
        controller.updateMicrophone(.muted)
        controller.updateAudioLevel(0.9, micActive: true)
        try await Task.sleep(nanoseconds: 220_000_000)

        let mutedFrame = controller.capsuleFrameForTesting
        assertActionSlotDidNotMove(controller.stopButtonCenterInCapsuleForTesting, "muted")
        XCTAssertFalse(controller.isMicButtonVisibleForTesting)
        XCTAssertTrue(controller.isStopButtonVisibleForTesting)
        XCTAssertTrue(controller.isRecordingIndicatorVisibleForTesting)
        XCTAssertFalse(controller.isRecordingDotsAnimatingForTesting, "Muted state must stop dot animation")
        XCTAssertTrue(controller.isRecordingMutedGlyphVisibleForTesting, "Muted state must display muted indicator")
        XCTAssertFalse(controller.isRecordingLiveIndicatorVisibleForTesting)
        XCTAssertTrue(controller.recordingIndicatorHitTargetsSelfForTesting(), "Muted mic.slash glyph must not swallow clicks")
        controller.clickRecordingIndicatorForTesting()
        XCTAssertEqual(dispatchedMicActions.last, .unmute)
        let mutedStopRightOffset = mutedFrame.width - controller.stopButtonCenterInCapsuleForTesting.x
        XCTAssertEqual(mutedStopRightOffset, idleMicRightOffset, accuracy: 0.5)
        try saveRetinaSnap("03-capsule-recording-muted.png")

        // 3b. Paused & Starting mic actions align with MicAudioState.buttonAction(showsStop: true).
        controller.updateMicrophone(.paused)
        try await Task.sleep(nanoseconds: 120_000_000)
        controller.clickRecordingIndicatorForTesting()
        XCTAssertEqual(dispatchedMicActions.last, .mute)

        controller.updateMicrophone(.starting)
        try await Task.sleep(nanoseconds: 120_000_000)
        controller.clickRecordingIndicatorForTesting()
        XCTAssertEqual(dispatchedMicActions.last, .cancel)

        // 4. Working state: idle width ("Working [■]"), Stop ONLY on right, no duplicate sub-pill.
        controller.updateMicrophone(.off)
        controller.updateState(.working, label: "Working", detail: nil)
        try await Task.sleep(nanoseconds: 260_000_000)

        let workingFrame = controller.capsuleFrameForTesting
        assertActionSlotDidNotMove(controller.stopButtonCenterInCapsuleForTesting, "working")
        XCTAssertEqual(controller.displayedCapsuleStateTextForTesting, "Working")
        XCTAssertFalse(controller.isMicButtonVisibleForTesting)
        XCTAssertTrue(controller.isStopButtonVisibleForTesting)
        XCTAssertFalse(controller.isWorkingPillVisible, "Generic Working should not render a duplicate sub-pill")
        let workStopRightOffset = workingFrame.width - controller.stopButtonCenterInCapsuleForTesting.x
        XCTAssertEqual(workStopRightOffset, idleMicRightOffset, accuracy: 0.5)
        try saveRetinaSnap("04-capsule-working.png")

        // 4b. Opening composer during Working and closing cleanly restores "Working" (never "Control computer").
        controller.setComposerOpen(true, focus: true)
        try await Task.sleep(nanoseconds: 120_000_000)
        XCTAssertTrue(controller.isEditorVisibleForTesting)
        controller.updateState(.working, label: "Working", detail: nil)
        try await Task.sleep(nanoseconds: 120_000_000)
        controller.setComposerOpen(false)
        try await Task.sleep(nanoseconds: 140_000_000)
        XCTAssertFalse(controller.isEditorVisibleForTesting)
        XCTAssertEqual(controller.displayedCapsuleStateTextForTesting, "Working")

        // 5a. Concise error state (provider baseUrl error -> "No model configured").
        controller.updateState(
            .error,
            label: #"No baseUrl configured for live HTTP provider "openai-compatible""#,
            detail: nil
        )
        try await Task.sleep(nanoseconds: 240_000_000)

        XCTAssertTrue(controller.isMicButtonVisibleForTesting, "Error/idle state restores Mic icon on right")
        XCTAssertFalse(controller.isStopButtonVisibleForTesting, "Error/idle state hides Stop icon")
        XCTAssertTrue(controller.isReplyBubbleVisible)
        XCTAssertEqual(controller.displayedReplyBubbleText, "No model configured")
        XCTAssertTrue(controller.isReplyErrorIconVisibleForTesting)
        try saveRetinaSnap("05-capsule-error-no-model.png")

        // 5b. Concise error state during active recording ("Slow connection").
        controller.updateState(.listening, label: "Listening", detail: nil)
        controller.updateMicrophone(.listening)
        controller.showReplyBubble("Request timed out after 30000ms", isError: true)
        try await Task.sleep(nanoseconds: 240_000_000)
        XCTAssertEqual(controller.displayedReplyBubbleText, "Slow connection")
        XCTAssertTrue(controller.isReplyErrorIconVisibleForTesting)
        try saveRetinaSnap("06-capsule-error-slow-connection.png")

        // 5c. Subsequent normal reply after an error pill must NOT inherit error text.
        controller.updateState(.thinking, label: "Thinking", detail: nil)
        controller.showReplyBubble("All set.", isError: false)
        try await Task.sleep(nanoseconds: 180_000_000)
        XCTAssertEqual(controller.displayedReplyBubbleText, "All set.")
        XCTAssertFalse(controller.isReplyErrorIconVisibleForTesting)

        // 6. Hiding HUD stops animations and late audio ticks while hidden never re-arm them.
        controller.setVisibility(visible: false)
        try await Task.sleep(nanoseconds: 260_000_000)
        controller.updateMicrophone(.listening)
        controller.updateAudioLevel(0.75, micActive: true)
        try await Task.sleep(nanoseconds: 120_000_000)
        XCTAssertFalse(controller.isRecordingDotsAnimatingForTesting, "Hidden HUD must never re-arm infinite dot animations")
    }
}
