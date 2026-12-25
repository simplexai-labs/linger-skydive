import AppKit
import CoreGraphics
import XCTest
@testable import SkydiveKit

@available(macOS 14.0, *)
final class PortsBCDJointIntegrationTests: XCTestCase {
    private final class JointTimelineBox: @unchecked Sendable {
        var releaseTimeline: [String] = []
        var userGen: UInt64 = 0
    }

    @MainActor
    private func maybeSaveJointSnapshot(_ controller: OverlayWindowController, name: String) throws {
        guard let dir = ProcessInfo.processInfo.environment["SKYDIVE_PORT_C_SCREENSHOT_DIR"],
              !dir.isEmpty else { return }
        let url = URL(fileURLWithPath: dir, isDirectory: true)
        try FileManager.default.createDirectory(at: url, withIntermediateDirectories: true)
        if let png = controller.captureHUDRegionSnapshotPNG() {
            try png.write(to: url.appendingPathComponent(name))
        }
    }

    @MainActor
    func testEndToEndPortsBCDUnifiedHUDAnnotationsCrossDisplayAndFirstClickTakeoverFlow() async throws {
        let app = NSApplication.shared
        let baselineWindows = Set(app.windows.map(ObjectIdentifier.init))

        let controller = OverlayWindowController(allowDemoCapture: true)
        controller.replyAutoHideOverrideSeconds = 0.09

        var restoredPIDs: [pid_t] = []
        let syntheticPageApp: (pid: pid_t?, bundleID: String?) = (6200, "com.example.syntheticpage")
        controller.canUseVirtualComposerInput = { false }
        controller.frontmostAppProvider = { syntheticPageApp }
        controller.transientPopupDetector = { _ in (windowID: 501, hasTransientPopup: false) }
        controller.onRestorePriorAppFocus = { restoredPIDs.append($0) }
        defer { controller.setVisibility(visible: false) }

        // 1. Summon launcher (`Port D` FocusCoordinator inside `Port C` single unified HUD):
        controller.toggleComposer()
        try await Task.sleep(nanoseconds: 60_000_000)
        XCTAssertTrue(controller.isHudVisible)
        XCTAssertTrue(controller.isComposerExpanded)
        XCTAssertEqual(controller.focusCoordinator.mode, .native)
        XCTAssertEqual(controller.lastSummonTarget?.previousAppPID, 6200)

        let createdOverlayPanels = app.windows
            .filter { !baselineWindows.contains(ObjectIdentifier($0)) }
            .filter { String(describing: type(of: $0)).contains("OverlayPanel") }
        XCTAssertEqual(createdOverlayPanels.count, 1, "Ports C and D must share a single unified OverlayPanel")

        // 2. Active working caption (>26 chars) + Port B/C visible annotations (`line`, `rect`, `circle`):
        controller.beginFollowUp()
        controller.updateState(.working, label: "Clicking \"Display 2 Apply Target\"", detail: nil)
        controller.drawInk(
            payload: InkDrawPayload(
                shape: "rect",
                rect: [210, 220, 140, 56],
                end: nil,
                color: "#00FFFF",
                text: "Selected Quote",
                ttlMs: 8_000,
                clip: nil
            )
        )
        controller.drawInk(
            payload: InkDrawPayload(
                shape: "line",
                rect: [180, 180, 1, 1],
                end: [360, 240],
                color: "#008080",
                text: "Target Link",
                ttlMs: 8_000,
                clip: nil
            )
        )
        controller.drawInk(
            payload: InkDrawPayload(
                shape: "circle",
                rect: [360, 220, 72, 72],
                end: nil,
                color: "#FFD700",
                text: "9604",
                ttlMs: 300_000,
                clip: nil
            )
        )
        try await Task.sleep(nanoseconds: 340_000_000)

        // Zero duplicate prompt in top ReplyBubble while WorkingPill shows current action:
        XCTAssertFalse(controller.isReplyBubbleVisible)
        XCTAssertTrue(controller.isWorkingPillVisible)
        XCTAssertEqual(controller.totalActiveAnnotationCount, 3)
        XCTAssertTrue(controller.secondaryCanvasIgnoreMouseEventsFlags.allSatisfy { $0 })
        try maybeSaveJointSnapshot(controller, name: "06-joint-bcd-hud-and-ink.png")

        // 3. Cross-display `2x -> 1x` movement-only cursor follow policy (`Port D`):
        XCTAssertFalse(
            ScreenCaptureManager.shouldFollowCursorDisplay(
                previousCursorDisplayID: 1,
                currentCursorDisplayID: 1,
                activeDisplayID: 2,
                movedOnly: true
            )
        )
        XCTAssertTrue(
            ScreenCaptureManager.shouldFollowCursorDisplay(
                previousCursorDisplayID: 1,
                currentCursorDisplayID: 2,
                activeDisplayID: 1,
                movedOnly: true
            )
        )

        // 4. Mid-action physical pointer takeover (`Port D` PointerController + UserInputTap):
        let box = JointTimelineBox()
        let pointer = PointerController(
            trackVirtualPointWithoutCursorHide: true,
            hideSystemCursorApplier: { true },
            showSystemCursorApplier: { box.releaseTimeline.append("cursor_shown") },
            warpSystemCursorApplier: { _ in
                box.releaseTimeline.append("cursor_warped")
                return true
            }
        )
        pointer.onCloseFenceAndBumpUserGeneration = {
            box.userGen &+= 1
            box.releaseTimeline.append("fence_closed")
            return box.userGen
        }
        pointer.onReleaseAIHeldInputs = {
            box.releaseTimeline.append("ai_held_released")
        }

        let tap = UserInputTap(
            pointerController: pointer,
            secureInputChecker: { false }
        )
        let userTargetA = CGPoint(x: 240, y: 200)
        let aiDisplacedTargetB = CGPoint(x: 980, y: 660)
        tap.setMode(.drive)
        tap.setDrivingTurn(true, initialCursor: userTargetA)
        tap.noteSyntheticCursor(aiDisplacedTargetB)

        let physicalClick = try XCTUnwrap(
            CGEvent(
                mouseEventSource: nil,
                mouseType: .leftMouseDown,
                mouseCursorPosition: aiDisplacedTargetB,
                mouseButton: .left
            )
        )
        let rewrittenEvent = tap.handlePhysicalInput(
            type: .leftMouseDown,
            event: physicalClick,
            activeTap: true
        )
        XCTAssertNotNil(rewrittenEvent)
        // First click MUST land on user target A (never on AI's displaced cursor B!):
        XCTAssertLessThanOrEqual(
            hypot(physicalClick.location.x - userTargetA.x, physicalClick.location.y - userTargetA.y),
            1.0
        )
        XCTAssertEqual(
            box.releaseTimeline,
            ["fence_closed", "ai_held_released", "cursor_warped", "cursor_shown"]
        )

        // 5. Spoken reply retention (`Port C` TTS speech-aware auto-hide) + annotation clear:
        controller.updateSpeakingState(true)
        controller.showReplyBubble("98 × 98 = 9604")
        controller.updateState(.done, label: "Done", detail: nil)
        for _ in 0..<25 where controller.displayedReplyBubbleText != "98 × 98 = 9604" {
            try await Task.sleep(nanoseconds: 25_000_000)
        }
        try await Task.sleep(nanoseconds: 180_000_000)
        XCTAssertTrue(controller.isReplyBubbleVisible, "Spoken reply must stay visible while TTS is speaking")

        controller.updateSpeakingState(false)
        for _ in 0..<30 where controller.isReplyBubbleVisible {
            try await Task.sleep(nanoseconds: 25_000_000)
        }
        XCTAssertFalse(controller.isReplyBubbleVisible, "Reply bubble must auto-hide after TTS completes")

        controller.clearInk()
        try await Task.sleep(nanoseconds: 40_000_000)
        XCTAssertEqual(controller.totalActiveAnnotationCount, 0)

        // 6. Collapse launcher -> focus lease restores synthetic page app (`PID 6200`) cleanly:
        controller.toggleComposer()
        try await Task.sleep(nanoseconds: 60_000_000)
        XCTAssertFalse(controller.isHudVisible)
        XCTAssertEqual(restoredPIDs, [6200])
    }
}
