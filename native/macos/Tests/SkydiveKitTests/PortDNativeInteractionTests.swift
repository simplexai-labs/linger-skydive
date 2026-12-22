import AppKit
import CoreGraphics
import XCTest
@testable import SkydiveKit

@available(macOS 14.0, *)
final class PortDNativeInteractionTests: XCTestCase {
    private final class TakeoverProbeBox: @unchecked Sendable {
        var timeline: [String] = []
        var warpedPoints: [CGPoint] = []
        var warpShouldSucceed = true
        var userGen: UInt64 = 0
        var failClosedReason: String?
        var takeoverCount = 0
    }

    @MainActor
    func testLauncherFirstWakeRepeatedToggleSharesSingleHUDWithPortCAndRestoresFocusLease() async throws {
        let app = NSApplication.shared
        let preExistingWindows = Set(app.windows.map(ObjectIdentifier.init))

        let controller = OverlayWindowController(allowDemoCapture: true)
        var restoredPIDs: [pid_t] = []
        let simulatedFrontmost: (pid: pid_t?, bundleID: String?) = (4242, "com.apple.Safari")
        var simulatedPopup: (windowID: UInt32?, hasTransientPopup: Bool) = (101, false)

        controller.canUseVirtualComposerInput = { false } // Force `.native` focus lease path when no popup is open
        controller.frontmostAppProvider = { simulatedFrontmost }
        controller.transientPopupDetector = { _ in simulatedPopup }
        controller.onRestorePriorAppFocus = { restoredPIDs.append($0) }
        defer { controller.setVisibility(visible: false) }

        // 1. First wake: opens unified HUD + composer, captures focus lease for PID 4242, creates only ONE HUD panel!
        controller.toggleComposer()
        try await Task.sleep(nanoseconds: 60_000_000)
        XCTAssertTrue(controller.isHudVisible)
        XCTAssertTrue(controller.isComposerExpanded)
        XCTAssertEqual(controller.focusCoordinator.mode, .native)
        XCTAssertEqual(controller.lastSummonTarget?.previousAppPID, 4242)
        XCTAssertEqual(controller.lastSummonTarget?.previousBundleID, "com.apple.Safari")
        let firstLeaseID = controller.focusCoordinator.focusLeaseID
        XCTAssertGreaterThan(firstLeaseID, 0)

        // Verify single unified HUD window (zero duplicate panel between Port C & Port D)
        let newPanels = app.windows.filter { !preExistingWindows.contains(ObjectIdentifier($0)) }
        let overlayPanels = newPanels.filter { String(describing: type(of: $0)).contains("OverlayPanel") }
        XCTAssertEqual(overlayPanels.count, 1, "Port C and Port D must share a single unified OverlayPanel")

        // 2. Collapse via toggle -> restores focus to PID 4242!
        controller.toggleComposer()
        try await Task.sleep(nanoseconds: 60_000_000)
        XCTAssertFalse(controller.isHudVisible)
        XCTAssertFalse(controller.isComposerExpanded)
        XCTAssertEqual(restoredPIDs, [4242])

        // 3. Repeated toggle wake while a right-click context menu / popover is open:
        // MUST stay passive `.none` so the open context menu is never killed!
        simulatedPopup = (101, true)
        controller.toggleComposer()
        try await Task.sleep(nanoseconds: 60_000_000)
        XCTAssertTrue(controller.isHudVisible)
        XCTAssertTrue(controller.isComposerExpanded)
        XCTAssertEqual(controller.focusCoordinator.mode, .none)

        // Collapse from passive `.none` -> zero unwanted `activate()` calls
        controller.toggleComposer()
        try await Task.sleep(nanoseconds: 60_000_000)
        XCTAssertEqual(restoredPIDs, [4242])

        // 4. External app switch invalidates focus lease so dismiss never yanks user back to old app!
        simulatedPopup = (101, false)
        controller.toggleComposer()
        try await Task.sleep(nanoseconds: 60_000_000)
        XCTAssertTrue(controller.focusCoordinator.hasValidReturnLease)
        controller.handleExternalApplicationActivated(pid: 7777)
        XCTAssertFalse(controller.focusCoordinator.hasValidReturnLease)
        controller.toggleComposer()
        try await Task.sleep(nanoseconds: 60_000_000)
        XCTAssertEqual(restoredPIDs, [4242], "External app switch must invalidate prior focus-return lease")

        // 5. Submission target resolution fallback when Skydive holds key focus:
        let resolved = SkydiveCoordinator.resolveSubmissionTarget(
            frontmostPID: getpid(),
            frontmostBundleID: "com.heylinger.skydive",
            ownPID: getpid(),
            ownBundleID: "com.heylinger.skydive",
            fallbackPID: 4242,
            fallbackBundleID: "com.apple.Safari"
        )
        XCTAssertEqual(resolved.pid, 4242)
        XCTAssertEqual(resolved.bundleID, "com.apple.Safari")
        XCTAssertTrue(resolved.usedFallback)

        // 6. Rollback (`enableFocusLeaseRestore = false`): bypasses lease capture & restore cleanly
        controller.enableFocusLeaseRestore = false
        controller.toggleComposer()
        try await Task.sleep(nanoseconds: 50_000_000)
        XCTAssertNil(controller.lastSummonTarget)
        controller.toggleComposer()
        try await Task.sleep(nanoseconds: 50_000_000)
        XCTAssertEqual(restoredPIDs, [4242])
    }

    func testPointerTakeoverMidDragRewritesFirstClickToUserTargetWithZeroPostTakeoverInjectionsAndFailClosedSwallow() throws {
        let box = TakeoverProbeBox()

        let pointer = PointerController(
            trackVirtualPointWithoutCursorHide: true,
            hideSystemCursorApplier: { true },
            showSystemCursorApplier: { box.timeline.append("cursor_shown") },
            warpSystemCursorApplier: { pt in
                guard box.warpShouldSucceed else { return false }
                box.warpedPoints.append(pt)
                box.timeline.append("cursor_warped")
                return true
            }
        )
        pointer.onCloseFenceAndBumpUserGeneration = {
            box.userGen &+= 1
            box.timeline.append("fence_closed")
            return box.userGen
        }
        pointer.onReleaseAIHeldInputs = {
            box.timeline.append("ai_held_released")
        }
        pointer.onFailClosedAbortDrive = { reason in
            box.failClosedReason = reason
            box.timeline.append("fail_closed:\(reason)")
        }

        // User starts at A = (220, 180); AI moves/drags hardware cursor to B = (960, 640)
        let userPointA = CGPoint(x: 220, y: 180)
        let aiPointB = CGPoint(x: 960, y: 640)
        XCTAssertEqual(pointer.enterDriveControl(initialPoint: userPointA), .sharedControl)
        pointer.recordAgentSyntheticMove(to: aiPointB)
        XCTAssertEqual(pointer.currentPoints.userVirtual, userPointA)
        XCTAssertEqual(pointer.currentPoints.agentHardware, aiPointB)

        // User physically nudges (+15, -10) and clicks while OS hardware cursor is still at AI's B!
        let clickEvent = try XCTUnwrap(
            CGEvent(
                mouseEventSource: nil,
                mouseType: .leftMouseDown,
                mouseCursorPosition: aiPointB,
                mouseButton: .left
            )
        )
        let outcome = pointer.handlePhysicalPointerEvent(
            type: .leftMouseDown,
            event: clickEvent,
            deltaX: 15,
            deltaY: -10,
            nowMonotonicMs: 1_000
        )

        let expectedUserTarget = CGPoint(x: 235, y: 170)
        XCTAssertEqual(
            outcome,
            .passThroughRewrittenToUserPoint(
                originalLocation: aiPointB,
                userPoint: expectedUserTarget,
                userInputGeneration: 1
            )
        )
        // Intercepted CGEvent location MUST now be rewritten to user target A' (never AI's B)!
        XCTAssertLessThanOrEqual(hypot(clickEvent.location.x - expectedUserTarget.x, clickEvent.location.y - expectedUserTarget.y), 1.0)
        XCTAssertEqual(box.warpedPoints, [expectedUserTarget])
        // Strict fence-first ordering: fence closes BEFORE held inputs release and BEFORE warp!
        XCTAssertEqual(box.timeline, ["fence_closed", "ai_held_released", "cursor_warped", "cursor_shown"])
        XCTAssertEqual(pointer.state, .userTakeover)

        // Resume blocked until BOTH 1000ms click cooldown AND fresh post-takeover frame arrive:
        XCTAssertFalse(pointer.canResumeAfterTakeover(nowMonotonicMs: 1_500, latestFrameCapturedMonotonicMs: 1_600))
        XCTAssertFalse(pointer.canResumeAfterTakeover(nowMonotonicMs: 2_100, latestFrameCapturedMonotonicMs: 999))
        XCTAssertTrue(pointer.canResumeAfterTakeover(nowMonotonicMs: 2_100, latestFrameCapturedMonotonicMs: 2_050))

        // Fail-closed swallow verification: if cursor warp fails, click MUST be swallowed so B is never clicked!
        box.timeline.removeAll()
        box.warpShouldSucceed = false
        _ = pointer.enterDriveControl(initialPoint: userPointA)
        pointer.recordAgentSyntheticMove(to: aiPointB)

        let tap = UserInputTap(
            pointerController: pointer,
            secureInputChecker: { false }
        )
        tap.setMode(.drive)
        tap.setDrivingTurn(true, initialCursor: userPointA)
        tap.noteSyntheticCursor(aiPointB)

        let failedWarpClick = try XCTUnwrap(
            CGEvent(
                mouseEventSource: nil,
                mouseType: .leftMouseDown,
                mouseCursorPosition: aiPointB,
                mouseButton: .left
            )
        )
        let tapResult = tap.handlePhysicalInput(type: .leftMouseDown, event: failedWarpClick, activeTap: true)
        XCTAssertNil(tapResult, "Active tap must fail-closed swallow click when cursor warp fails so AI target B is never hit")
        XCTAssertEqual(box.failClosedReason, "cursor_warp_failed")

        // Rollback verification (`enableFirstClickUserTargetRewrite = false`): passes through without rewrite while still notifying takeover
        tap.enableFirstClickUserTargetRewrite = false
        tap.onUserTakeover = { box.takeoverCount += 1 }
        tap.setDrivingTurn(true, initialCursor: userPointA)
        let rbClick = try XCTUnwrap(
            CGEvent(
                mouseEventSource: nil,
                mouseType: .leftMouseDown,
                mouseCursorPosition: aiPointB,
                mouseButton: .left
            )
        )
        let rbResult = tap.handlePhysicalInput(type: .leftMouseDown, event: rbClick, activeTap: true)
        XCTAssertNotNil(rbResult)
        XCTAssertEqual(box.takeoverCount, 1)
    }

    func testCrossDisplayMovedCursorFollowPolicyAndRollback() {
        // Parked cursor on Display 1 while capture peeked/aligned to Display 2: MUST NOT yank capture back!
        XCTAssertFalse(
            ScreenCaptureManager.shouldFollowCursorDisplay(
                previousCursorDisplayID: 1,
                currentCursorDisplayID: 1,
                activeDisplayID: 2,
                movedOnly: true
            )
        )
        // Actual user cursor movement from Display 1 -> Display 2 (or Display 2 -> Display 1): MUST follow!
        XCTAssertTrue(
            ScreenCaptureManager.shouldFollowCursorDisplay(
                previousCursorDisplayID: 1,
                currentCursorDisplayID: 2,
                activeDisplayID: 1,
                movedOnly: true
            )
        )
        XCTAssertTrue(
            ScreenCaptureManager.shouldFollowCursorDisplay(
                previousCursorDisplayID: 2,
                currentCursorDisplayID: 1,
                activeDisplayID: 2,
                movedOnly: true
            )
        )
        // Rollback (`movedOnly: false`): restores unconditional cursor-display follow
        XCTAssertTrue(
            ScreenCaptureManager.shouldFollowCursorDisplay(
                previousCursorDisplayID: 1,
                currentCursorDisplayID: 1,
                activeDisplayID: 2,
                movedOnly: false
            )
        )
    }
}
