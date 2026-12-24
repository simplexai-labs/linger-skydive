import ApplicationServices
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
        var onSecureInputCheck: (() -> Void)?
        var secureFieldPIDs: Set<pid_t> = []
        var focusedControls: [pid_t: AXSnapshotBuilder.FocusedControl] = [:]
        var windowAccess: AXWindowAccess = AXWindowAccess(excludedPIDs: [100])
        var windows: [SharedPointer.Window] = []
        var protectedPIDs: Set<pid_t> = []
        var pidBundles: [pid_t: String] = [
            100: "com.heylinger.desktop",
            200: "com.apple.calculator",
            300: "com.apple.mail",
            999: "com.apple.keychainaccess",
        ]
        var cursor = CGPoint(x: 40, y: 40)
        var events: [RecordedHIDEvent] = []
    }

    final class DriveDeliveryHarness: @unchecked Sendable {
        let state = HarnessState()
        let fence: DisplayFrameFence
        let inputTap: UserInputTap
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
            self.fence = fence
            let tap = UserInputTap()
            self.inputTap = tap
            // Simulate Linger's own frontmost PID (100) being self-excluded from ScreenCaptureKit.
            let ax = AXSnapshotBuilder(privacyPolicy: policy, windowAccess: { state.windowAccess })

            let exec = CommandExecutor(
                privacyPolicy: policy,
                frameFence: fence,
                axBuilder: ax,
                modifierTracker: ModifierTracker(releasePermission: { true }) { _, _ in },
                inputTap: tap,
                frontmostBundleIDProvider: { state.frontmostBundleID },
                frontmostPIDProvider: { state.frontmostPID },
                secureInputChecker: {
                    state.onSecureInputCheck?()
                    return state.secureInput
                },
                backgroundSecureFieldChecker: { pid in state.secureFieldPIDs.contains(pid) }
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
            exec.focusedControlOverride = { pid in
                state.focusedControls[pid]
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

    static func verifyDriveWindowLevelTypeFallbackWithoutAXFocusedEditor() throws {
        let harness = DriveDeliveryHarness()
        // Frontmost is Calculator (PID 200, non-Mail, non-protected, no AX focused editable control).
        harness.state.frontmostPID = 200
        harness.state.frontmostBundleID = "com.apple.calculator"
        harness.state.windowAccess = .unrestricted

        let calcType = harness.executor.execute(
            payload: ComputerCommandsPayload(
                cmdId: "type-calculator",
                mode: .drive,
                frameSeq: 1,
                frameGen: 1,
                cmds: [
                    ComputerCommand(
                        line: "type \"123+45\"",
                        verb: "type",
                        args: [.string("123+45")]
                    )
                ]
            )
        )
        try check(calcType.ok, "Expected drive type fallback to succeed on Calculator, got \(String(describing: calcType.error))")
        try check(calcType.observed["via"] == "hid-events", "Expected via=hid-events")
        let keyDownCount = harness.state.events.filter { $0.type == .keyDown && $0.targetPID == nil }.count
        let keyUpCount = harness.state.events.filter { $0.type == .keyUp && $0.targetPID == nil }.count
        try check(keyDownCount > 0 && keyDownCount == keyUpCount, "Expected paired HID keyDown/keyUp events, got down=\(keyDownCount) up=\(keyUpCount)")

        // Mail without an AX focused editor must NOT use the blind window fallback.
        harness.state.events.removeAll()
        harness.state.frontmostPID = 300
        harness.state.frontmostBundleID = "com.apple.mail"
        let mailType = harness.executor.execute(
            payload: ComputerCommandsPayload(
                cmdId: "type-mail-no-focus",
                mode: .drive,
                frameSeq: 1,
                frameGen: 1,
                cmds: [
                    ComputerCommand(
                        line: "type \"hello\"",
                        verb: "type",
                        args: [.string("hello")]
                    )
                ]
            )
        )
        try check(!mailType.ok, "Expected Mail without AX editor focus to reject blind window typing")
        try check(mailType.code == .staleContext, "Expected Mail without focus to fail with .staleContext, got \(mailType.code)")
        try check(harness.state.events.isEmpty, "Expected zero keystrokes delivered to Mail without editor focus")

        // Secure field active on target PID must NOT use window fallback.
        harness.state.frontmostPID = 200
        harness.state.frontmostBundleID = "com.apple.calculator"
        harness.state.secureFieldPIDs = [200]
        let secureFieldType = harness.executor.execute(
            payload: ComputerCommandsPayload(
                cmdId: "type-secure-field",
                mode: .drive,
                frameSeq: 1,
                frameGen: 1,
                cmds: [
                    ComputerCommand(
                        line: "type \"99\"",
                        verb: "type",
                        args: [.string("99")]
                    )
                ]
            )
        )
        try check(!secureFieldType.ok, "Expected secure field to block typing")
        try check(harness.state.events.isEmpty, "Expected zero keystrokes when backgroundSecureFieldChecker is true")
        harness.state.secureFieldPIDs.removeAll()

        // R1-2: When `focus != nil` and `focus.target.secure == true` (or `focus` is a non-editable control
        // rejected by `keyboardTarget`), `.drive` `type` MUST be blocked and MUST NOT fall back to blind window typing!
        let dummyElement = AXUIElementCreateApplication(getpid())
        let secureFocusIdentity = AXSnapshotBuilder.FocusIdentity<AXUIElement>(
            pid: 200,
            element: dummyElement,
            window: nil,
            role: "AXTextField",
            identifier: "password",
            secure: true
        )
        harness.state.focusedControls[200] = AXSnapshotBuilder.FocusedControl(
            target: secureFocusIdentity,
            current: { true }
        )
        for sampleText in ["secret", "secret\n"] {
            let focusedSecureOutcome = harness.executor.execute(
                payload: ComputerCommandsPayload(
                    cmdId: "type-focused-secure",
                    mode: .drive,
                    frameSeq: 1,
                    frameGen: 1,
                    cmds: [
                        ComputerCommand(
                            line: "type \(sampleText)",
                            verb: "type",
                            args: [.string(sampleText)]
                        )
                    ]
                )
            )
            try check(!focusedSecureOutcome.ok, "Expected focused secure field to reject drive typing")
            try check(
                focusedSecureOutcome.code == .secureInput ||
                    focusedSecureOutcome.code == .staleContext ||
                    focusedSecureOutcome.error == "guardian_denied",
                "Expected secure/stale/guardian rejection for secure focus, got code=\(focusedSecureOutcome.code) err=\(String(describing: focusedSecureOutcome.error))"
            )
            try check(harness.state.events.isEmpty, "Expected zero keystrokes when focusedControl.target.secure == true")
        }

        let nonEditableButtonFocus = AXSnapshotBuilder.FocusIdentity<AXUIElement>(
            pid: 200,
            element: dummyElement,
            window: nil,
            role: "AXButton",
            identifier: "equals",
            secure: false
        )
        harness.state.focusedControls[200] = AXSnapshotBuilder.FocusedControl(
            target: nonEditableButtonFocus,
            current: { true }
        )
        // Non-secure, non-editable Calculator controls (e.g. focused `=` AXButton) fall back to
        // window-level Unicode delivery in `.drive` mode (WHI-1903), while secure controls above remain blocked.
        for sampleText in ["42", "42\t"] {
            harness.state.events.removeAll()
            let focusedNonEditableOutcome = harness.executor.execute(
                payload: ComputerCommandsPayload(
                    cmdId: "type-focused-non-editable",
                    mode: .drive,
                    frameSeq: 1,
                    frameGen: 1,
                    cmds: [
                        ComputerCommand(
                            line: "type \(sampleText)",
                            verb: "type",
                            args: [.string(sampleText)]
                        )
                    ]
                )
            )
            try check(
                focusedNonEditableOutcome.ok,
                "Expected non-secure non-editable drive typing fallback ok=true for \(sampleText.debugDescription), got err=\(String(describing: focusedNonEditableOutcome.error))"
            )
            try check(
                focusedNonEditableOutcome.observed["via"] == "hid-events",
                "Expected via=hid-events on non-editable drive typing fallback"
            )
            try check(
                !harness.state.events.isEmpty,
                "Expected keystrokes delivered via window-level fallback for \(sampleText.debugDescription)"
            )
        }
        harness.state.focusedControls.removeAll()
    }

    static func verifyPressKeyComboValidationAndPreStartErrorClassification() throws {
        let harness = DriveDeliveryHarness()
        harness.state.frontmostPID = 200
        harness.state.frontmostBundleID = "com.apple.calculator"
        harness.state.windowAccess = .unrestricted

        // 1. Genuinely unknown key name returns `unknown_key_combo`.
        let unknownKey = harness.executor.execute(
            payload: ComputerCommandsPayload(
                cmdId: "press-unknown",
                mode: .drive,
                frameSeq: 1,
                frameGen: 1,
                cmds: [
                    ComputerCommand(
                        line: "press hyper_nonexistent_key",
                        verb: "press",
                        args: [.string("hyper_nonexistent_key")]
                    )
                ]
            )
        )
        try check(!unknownKey.ok, "Expected unknown key ok=false")
        try check(unknownKey.error == "unknown_key_combo", "Expected unknown_key_combo, got \(String(describing: unknownKey.error))")

        // 2. Valid key combo blocked before start by `ownsKeyboard` (native editor focused) returns `stale_context` (NOT `unknown_key_combo`!).
        harness.inputTap.setNativeEditorFocused(true)
        let blockedByFocus = harness.executor.execute(
            payload: ComputerCommandsPayload(
                cmdId: "press-blocked-focus",
                mode: .drive,
                frameSeq: 1,
                frameGen: 1,
                cmds: [
                    ComputerCommand(
                        line: "press cmd+c",
                        verb: "press",
                        args: [.string("cmd+c")]
                    )
                ]
            )
        )
        harness.inputTap.setNativeEditorFocused(false)
        try check(!blockedByFocus.ok, "Expected blocked press ok=false")
        try check(blockedByFocus.error == "stale_context", "Expected stale_context instead of unknown_key_combo, got \(String(describing: blockedByFocus.error))")
        try check(blockedByFocus.code == .staleContext, "Expected code=.staleContext, got \(blockedByFocus.code)")

        // 3. Valid key combo whose display `frameGen` advances mid-batch (after `executeBatch` captured `fenceSnapshot`,
        // right before `executeSingle` runs `case "press":`) returns `.staleDisplayFrame` (NOT `.cancelled`!).
        let gen = harness.executor.currentCancellationGeneration()
        var bumpedMidBatch = false
        harness.state.onSecureInputCheck = {
            if !bumpedMidBatch {
                bumpedMidBatch = true
                _ = harness.fence.bumpGeneration()
            }
        }
        let staleFrameOutcome = harness.executor.execute(
            payload: ComputerCommandsPayload(
                cmdId: "press-stale-frame-mid-batch",
                mode: .drive,
                frameSeq: 1,
                frameGen: 1,
                cmds: [
                    ComputerCommand(
                        line: "press return",
                        verb: "press",
                        args: [.string("return")]
                    )
                ]
            ),
            turnGeneration: gen
        )
        harness.state.onSecureInputCheck = nil
        try check(bumpedMidBatch, "Expected mid-batch frameGen bump to fire")
        try check(!staleFrameOutcome.ok, "Expected stale frame press ok=false")
        try check(staleFrameOutcome.code == .staleDisplayFrame, "Expected .staleDisplayFrame, got \(staleFrameOutcome.code)")
        try check(staleFrameOutcome.error == "stale_display_frame", "Expected stale_display_frame, got \(String(describing: staleFrameOutcome.error))")
    }

    static func verifyCalculatorBackspaceButtonGuardianExemption() throws {
        let dummyElement = AXUIElementCreateApplication(getpid())

        for label in ["Delete", "删除", "Clear", "All Clear", "清除", "全部清除", "⌫", "⌫ Delete", "AC", "C"] {
            let calcBackspace = NativeGuardian.Target(
                frontPID: 200,
                pid: 200,
                role: "AXButton",
                label: label,
                element: dummyElement,
                selected: [],
                secure: false,
                bundleID: "com.apple.calculator"
            )
            try check(
                !calcBackspace.blocksUnapprovedInput(keyboardActivation: false),
                "Calculator AXButton '\(label)' should not block unapproved input"
            )
        }

        for label in ["Delete", "删除"] {
            // Same 'Delete' / '删除' AXButton in Finder or Mail MUST still block unapproved input!
            let finderDelete = NativeGuardian.Target(
                frontPID: 400,
                pid: 400,
                role: "AXButton",
                label: label,
                element: dummyElement,
                selected: [],
                secure: false,
                bundleID: "com.apple.finder"
            )
            try check(
                finderDelete.blocksUnapprovedInput(keyboardActivation: false),
                "Finder AXButton '\(label)' must still block unapproved input"
            )
        }

        // R1-2: Sensitive non-backspace/clear button labels inside Calculator MUST STILL be blocked!
        for sensitiveCalcLabel in ["Pay", "购买", "Delete Account", "删除账号"] {
            let calcSensitive = NativeGuardian.Target(
                frontPID: 200,
                pid: 200,
                role: "AXButton",
                label: sensitiveCalcLabel,
                element: dummyElement,
                selected: [],
                secure: false,
                bundleID: "com.apple.calculator"
            )
            try check(
                calcSensitive.blocksUnapprovedInput(keyboardActivation: false),
                "Sensitive non-backspace Calculator AXButton '\(sensitiveCalcLabel)' must still block unapproved input"
            )
        }

        // Secure node inside Calculator must STILL block unapproved input!
        let secureCalcNode = NativeGuardian.Target(
            frontPID: 200,
            pid: 200,
            role: "AXButton",
            label: "Delete",
            element: dummyElement,
            selected: [],
            secure: true,
            bundleID: "com.apple.calculator"
        )
        try check(
            secureCalcNode.blocksUnapprovedInput(keyboardActivation: false),
            "Secure node must always block unapproved input even in Calculator"
        )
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

    func testDriveWindowLevelTypeFallbackDeliversUnicodeWithoutAXFocusedEditor() throws {
        try VisibleWindowDriveDeliverySuite.verifyDriveWindowLevelTypeFallbackWithoutAXFocusedEditor()
    }

    func testPressKeyComboValidationAndPreStartErrorClassification() throws {
        try VisibleWindowDriveDeliverySuite.verifyPressKeyComboValidationAndPreStartErrorClassification()
    }

    func testCalculatorBackspaceButtonIsExemptFromGuardianDeleteBlock() throws {
        try VisibleWindowDriveDeliverySuite.verifyCalculatorBackspaceButtonGuardianExemption()
    }
}
#endif
