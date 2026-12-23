import CoreGraphics
import Foundation
@testable import SkydiveKit
#if canImport(XCTest)
import XCTest
#endif

enum VisibleWindowDriveDeliverySuite {
    struct Failure: Error, CustomStringConvertible {
        let description: String
    }

    struct RecordedHIDEvent {
        let type: CGEventType
        let location: CGPoint
        let targetPID: pid_t?
    }

    final class HarnessState: @unchecked Sendable {
        var frontmostPID: pid_t = 100
        var frontmostBundleID: String? = "com.heylinger.desktop"
        var secureInput = false
        var windowAccess: AXWindowAccess = AXWindowAccess(excludedPIDs: [100])
        var windows: [SharedPointer.Window] = []
        var protectedPIDs: Set<pid_t> = []
        var pidBundles: [pid_t: String] = [
            100: "com.heylinger.desktop",
            200: "com.apple.calculator",
            999: "com.apple.keychainaccess",
        ]
        var cursor = CGPoint(x: 40, y: 40)
        var events: [RecordedHIDEvent] = []
    }

    final class DriveDeliveryHarness: @unchecked Sendable {
        let state = HarnessState()
        let executor: CommandExecutor

        init() {
            let state = self.state
            let policy = PrivacyPolicy()
            let fence = DisplayFrameFence()
            _ = fence.recordFrame(
                displayID: 1,
                displayRect: CGRect(x: 0, y: 0, width: 1280, height: 800),
                frameWidth: 1280,
                frameHeight: 800,
                scale: 1
            )
            // Simulate Linger's own frontmost PID (100) being self-excluded from ScreenCaptureKit.
            let ax = AXSnapshotBuilder(privacyPolicy: policy, windowAccess: { state.windowAccess })

            let exec = CommandExecutor(
                privacyPolicy: policy,
                frameFence: fence,
                axBuilder: ax,
                modifierTracker: ModifierTracker(releasePermission: { true }) { _, _ in },
                inputTap: UserInputTap(),
                frontmostBundleIDProvider: { state.frontmostBundleID },
                frontmostPIDProvider: { state.frontmostPID },
                secureInputChecker: { state.secureInput },
                backgroundSecureFieldChecker: { _ in false }
            )
            self.executor = exec

            exec.setPointerSpeedMode(.fast)
            exec.axTrustedOverride = { true }
            exec.pointerBoundaryOverride = { point, _, _ in
                CGRect(x: 8, y: 32, width: 1264, height: 736).contains(point) ? point : nil
            }
            exec.foregroundWindowsOverride = { start, end in
                state.windows.filter { win in
                    win.bounds.contains(start) && (end.map { win.bounds.contains($0) } ?? true)
                }
            }
            exec.pidProtectedOverride = { pid in
                state.protectedPIDs.contains(pid)
            }
            exec.pidBundleIDOverride = { pid in
                state.pidBundles[pid]
            }
            exec.cursorLocationOverride = {
                state.cursor
            }
            exec.eventDeliveryOverride = { event, targetPID, _, _ in
                state.cursor = event.location
                state.events.append(
                    RecordedHIDEvent(
                        type: event.type,
                        location: event.location,
                        targetPID: targetPID
                    )
                )
            }
        }
    }

    private static func check(_ condition: Bool, _ message: String) throws {
        if !condition {
            throw Failure(description: message)
        }
    }

    static func verifyVisibleNonFrontmostWindowDelivery() throws {
        let harness = DriveDeliveryHarness()
        harness.state.windows = [
            SharedPointer.Window(
                id: 77,
                owner: 200,
                layer: 0,
                bounds: CGRect(x: 600, y: 100, width: 500, height: 550)
            )
        ]

        let clickOutcome = harness.executor.execute(
            payload: ComputerCommandsPayload(
                cmdId: "click-side-by-side",
                mode: .drive,
                frameSeq: 1,
                frameGen: 1,
                inputCapturePID: nil,
                cmds: [
                    ComputerCommand(
                        line: "click 760 280",
                        verb: "click",
                        args: [.int(760), .int(280)],
                        target: CommandTargetPoint(x: 760, y: 280, display: 1, space: "points")
                    )
                ]
            )
        )
        try check(clickOutcome.ok, "Expected non-frontmost click ok=true, got error=\(String(describing: clickOutcome.error))")
        try check(clickOutcome.code == .ok, "Expected click code=.ok, got \(clickOutcome.code)")
        try check(clickOutcome.observed["via"] == "hid-events", "Expected via=hid-events")
        try check(harness.state.events.contains { $0.type == .leftMouseDown && $0.targetPID == nil }, "Missing leftMouseDown")
        try check(harness.state.events.contains { $0.type == .leftMouseUp && $0.targetPID == nil }, "Missing leftMouseUp")

        harness.state.events.removeAll()
        let scrollOutcome = harness.executor.execute(
            payload: ComputerCommandsPayload(
                cmdId: "scroll-side-by-side",
                mode: .drive,
                frameSeq: 1,
                frameGen: 1,
                inputCapturePID: nil,
                cmds: [
                    ComputerCommand(
                        line: "scroll 760 320 0 180",
                        verb: "scroll",
                        args: [.int(760), .int(320), .int(0), .int(180)],
                        target: CommandTargetPoint(x: 760, y: 320, display: 1, space: "points")
                    )
                ]
            )
        )
        try check(scrollOutcome.ok, "Expected non-frontmost scroll ok=true, got error=\(String(describing: scrollOutcome.error))")
        try check(scrollOutcome.code == .ok, "Expected scroll code=.ok, got \(scrollOutcome.code)")
        try check(harness.state.events.contains { $0.type == .scrollWheel }, "Missing scrollWheel event")

        harness.state.events.removeAll()
        let moveOutcome = harness.executor.execute(
            payload: ComputerCommandsPayload(
                cmdId: "move-side-by-side",
                mode: .drive,
                frameSeq: 1,
                frameGen: 1,
                inputCapturePID: nil,
                cmds: [
                    ComputerCommand(
                        line: "move 820 340",
                        verb: "move",
                        args: [.int(820), .int(340)],
                        target: CommandTargetPoint(x: 820, y: 340, display: 1, space: "points")
                    )
                ]
            )
        )
        try check(moveOutcome.ok, "Expected non-frontmost move ok=true, got error=\(String(describing: moveOutcome.error))")
        try check(harness.state.events.contains { $0.type == .mouseMoved }, "Missing mouseMoved event")

        harness.state.events.removeAll()
        let dragOutcome = harness.executor.execute(
            payload: ComputerCommandsPayload(
                cmdId: "drag-side-by-side",
                mode: .drive,
                frameSeq: 1,
                frameGen: 1,
                inputCapturePID: nil,
                cmds: [
                    ComputerCommand(
                        line: "drag 700 260 860 360",
                        verb: "drag",
                        args: [.int(700), .int(260), .int(860), .int(360)],
                        target: CommandTargetPoint(x: 700, y: 260, display: 1, space: "points"),
                        endTarget: CommandTargetPoint(x: 860, y: 360, display: 1, space: "points")
                    )
                ]
            )
        )
        try check(dragOutcome.ok, "Expected non-frontmost drag ok=true, got error=\(String(describing: dragOutcome.error))")
        try check(harness.state.events.contains { $0.type == .leftMouseDown }, "Missing drag leftMouseDown")
        try check(harness.state.events.contains { $0.type == .leftMouseDragged }, "Missing drag leftMouseDragged")
        try check(harness.state.events.contains { $0.type == .leftMouseUp }, "Missing drag leftMouseUp")
    }

    static func verifyProtectedWindowAndSecureInputBlocking() throws {
        let harness = DriveDeliveryHarness()
        harness.state.protectedPIDs = [999]
        harness.state.windows = [
            SharedPointer.Window(
                id: 88,
                owner: 999,
                layer: 0,
                bounds: CGRect(x: 600, y: 100, width: 500, height: 550)
            ),
            SharedPointer.Window(
                id: 77,
                owner: 200,
                layer: 0,
                bounds: CGRect(x: 80, y: 100, width: 450, height: 550)
            ),
        ]

        for (id, cmd) in [
            (
                "click-protected",
                ComputerCommand(
                    line: "click 760 280",
                    verb: "click",
                    args: [.int(760), .int(280)],
                    target: CommandTargetPoint(x: 760, y: 280, display: 1, space: "points")
                )
            ),
            (
                "scroll-protected",
                ComputerCommand(
                    line: "scroll 760 280 0 180",
                    verb: "scroll",
                    args: [.int(760), .int(280), .int(0), .int(180)],
                    target: CommandTargetPoint(x: 760, y: 280, display: 1, space: "points")
                )
            ),
            (
                "move-protected",
                ComputerCommand(
                    line: "move 760 280",
                    verb: "move",
                    args: [.int(760), .int(280)],
                    target: CommandTargetPoint(x: 760, y: 280, display: 1, space: "points")
                )
            ),
            (
                "drag-protected",
                ComputerCommand(
                    line: "drag 760 280 860 360",
                    verb: "drag",
                    args: [.int(760), .int(280), .int(860), .int(360)],
                    target: CommandTargetPoint(x: 760, y: 280, display: 1, space: "points"),
                    endTarget: CommandTargetPoint(x: 860, y: 360, display: 1, space: "points")
                )
            ),
        ] {
            let outcome = harness.executor.execute(
                payload: ComputerCommandsPayload(
                    cmdId: id,
                    mode: .drive,
                    frameSeq: 1,
                    frameGen: 1,
                    inputCapturePID: nil,
                    cmds: [cmd]
                )
            )
            try check(!outcome.ok, "\(id): expected ok=false")
            try check(outcome.error == "protected_app", "\(id): expected error=protected_app, got \(String(describing: outcome.error))")
            try check(outcome.nackReason == "protected_app", "\(id): expected nackReason=protected_app")
            try check(outcome.code == .protectedApp, "\(id): expected code=.protectedApp, got \(outcome.code)")
        }
        try check(harness.state.events.isEmpty, "Expected zero HID events on protected window")

        harness.state.secureInput = true
        let secureOutcome = harness.executor.execute(
            payload: ComputerCommandsPayload(
                cmdId: "click-secure-input",
                mode: .drive,
                frameSeq: 1,
                frameGen: 1,
                inputCapturePID: nil,
                cmds: [
                    ComputerCommand(
                        line: "click 220 260",
                        verb: "click",
                        args: [.int(220), .int(260)],
                        target: CommandTargetPoint(x: 220, y: 260, display: 1, space: "points")
                    )
                ]
            )
        )
        try check(!secureOutcome.ok, "Expected secure_input ok=false")
        try check(secureOutcome.error == "secure_input", "Expected error=secure_input")
        try check(secureOutcome.code == .secureInput, "Expected code=.secureInput")
        try check(harness.state.events.isEmpty, "Expected zero HID events under secure_input")
    }

    static func verifyExplicitInputCapturePIDStaleContext() throws {
        let harness = DriveDeliveryHarness()
        harness.state.frontmostPID = 100
        harness.state.frontmostBundleID = "com.example.FrontApp"
        harness.state.pidBundles[100] = "com.example.FrontApp"
        harness.state.windowAccess = .unrestricted
        harness.state.windows = [
            SharedPointer.Window(
                id: 77,
                owner: 200,
                layer: 0,
                bounds: CGRect(x: 600, y: 100, width: 500, height: 550)
            )
        ]

        for (id, cmd) in [
            (
                "click-mismatch",
                ComputerCommand(
                    line: "click 760 280",
                    verb: "click",
                    args: [.int(760), .int(280)],
                    target: CommandTargetPoint(x: 760, y: 280, display: 1, space: "points")
                )
            ),
            (
                "scroll-mismatch",
                ComputerCommand(
                    line: "scroll 760 280 0 180",
                    verb: "scroll",
                    args: [.int(760), .int(280), .int(0), .int(180)],
                    target: CommandTargetPoint(x: 760, y: 280, display: 1, space: "points")
                )
            ),
        ] {
            let outcome = harness.executor.execute(
                payload: ComputerCommandsPayload(
                    cmdId: id,
                    mode: .drive,
                    frameSeq: 1,
                    frameGen: 1,
                    inputCapturePID: 100,
                    cmds: [cmd]
                )
            )
            try check(!outcome.ok, "\(id): expected ok=false")
            try check(outcome.error == "stale_context", "\(id): expected error=stale_context, got \(String(describing: outcome.error))")
            try check(outcome.code == .staleContext, "\(id): expected code=.staleContext, got \(outcome.code)")
        }
        try check(harness.state.events.isEmpty, "Expected zero HID events on mismatched inputCapturePID")
    }
}

#if canImport(XCTest)
final class VisibleWindowDriveDeliveryTests: XCTestCase {
    func testDriveModeWithoutInputCapturePIDDeliversClickScrollMoveAndDragToVisibleNonFrontmostWindow() throws {
        try VisibleWindowDriveDeliverySuite.verifyVisibleNonFrontmostWindowDelivery()
    }

    func testDriveModeBlocksProtectedVisibleNonFrontmostWindowAndSecureInput() throws {
        try VisibleWindowDriveDeliverySuite.verifyProtectedWindowAndSecureInputBlocking()
    }

    func testDriveModeWithExplicitInputCapturePIDStillRejectsMismatchedWindowOwnerWithStaleContext() throws {
        try VisibleWindowDriveDeliverySuite.verifyExplicitInputCapturePIDStaleContext()
    }
}
#endif
