import ApplicationServices
import CoreGraphics
import XCTest
@testable import SkydiveKit

final class InputOwnershipTests: XCTestCase {
    func testForegroundPointerRespectsOverlayInteractionAndOwnership() {
        final class Overlay: OverlayCommandVisuals {
            var prepared: [CGPoint] = []
            func prepareForPointerInput(at point: CGPoint) -> Bool {
                prepared.append(point)
                return false
            }
            func animateCursorMove(to point: CGPoint, duration: TimeInterval) {}
            func animateCursorClick(at point: CGPoint) {}
            func drawInk(payload: InkDrawPayload) {}
            func clearInk() {}
            func speakText(_ text: String) {}
        }
        let policy = PrivacyPolicy()
        let overlay = Overlay()
        let executor = CommandExecutor(
            privacyPolicy: policy, frameFence: DisplayFrameFence(),
            axBuilder: AXSnapshotBuilder(privacyPolicy: policy),
            modifierTracker: ModifierTracker(), inputTap: UserInputTap(),
            visuals: overlay, frontmostPIDProvider: { 51 }
        )
        let gen = executor.currentCancellationGeneration()
        let point = CGPoint(x: 18, y: 43)
        XCTAssertEqual(executor.preparePointer(at: point, targetPID: nil, inputPID: 51, generation: gen)?.code, .staleContext)
        XCTAssertNil(executor.preparePointer(at: point, targetPID: 32, inputPID: 32, generation: gen))
        XCTAssertEqual(executor.preparePointer(at: point, targetPID: nil, inputPID: 51, generation: gen + 1)?.code, .cancelled)
        XCTAssertEqual(overlay.prepared, [point])
        executor.setVisuals(nil)
        XCTAssertEqual(executor.preparePointer(at: point, targetPID: nil, inputPID: 32, generation: gen)?.code, .staleContext)
        XCTAssertNil(executor.preparePointer(at: point, targetPID: nil, inputPID: 51, generation: gen))
    }

    func testCoveredPointerTargetDisplacesOnlyTheCapsuleThatWouldCatchIt() {
        for screen in [CGRect(x: 0, y: 24, width: 1512, height: 880),
                       CGRect(x: -1920, y: -300, width: 1920, height: 1080)] {
            for y in [screen.minY + 24, screen.maxY - 58] {
                let anchor = CGRect(x: screen.midX - 132, y: y, width: 264, height: 42)
                let point = CGPoint(x: anchor.midX, y: anchor.midY)
                let displaced = OverlayWindowController.capsuleFrame(anchor, avoidingY: point.y, in: screen)
                XCTAssertTrue(screen.contains(displaced))
                XCTAssertFalse(displaced.contains(point))
                let idle = anchor.insetBy(dx: 22, dy: 0)
                let compact = OverlayWindowController.capsuleFrame(idle, avoidingY: point.y, in: screen)
                XCTAssertEqual(compact.midY, displaced.midY)
                let next = CGPoint(x: displaced.midX, y: displaced.midY)
                XCTAssertEqual(OverlayWindowController.capsuleFrame(anchor, avoidingY: next.y, in: screen), anchor)
            }
        }
    }

    func testTypeRejectsActionControlsWithoutLosingTextAndEditableWebFields() {
        for role in ["AXButton", "AXCheckBox", "AXLink", "AXMenuItem"] {
            XCTAssertEqual(
                AXSnapshotBuilder.typeTargetError(role: role, canSetSelectedText: true),
                .staleTarget("not_text_input")
            )
        }
        for role in ["AXTextField", "AXSearchField", "AXTextArea", "AXComboBox"] {
            XCTAssertNil(AXSnapshotBuilder.typeTargetError(role: role, canSetSelectedText: false))
        }
        XCTAssertNil(AXSnapshotBuilder.typeTargetError(role: "AXWebArea", canSetSelectedText: true))
        XCTAssertEqual(
            AXSnapshotBuilder.typeTargetError(role: "AXWebArea", canSetSelectedText: false),
            .staleTarget("not_text_input")
        )
    }

    func testAXKeyTimeoutIsTerminalAndCannotPostAnotherKey() throws {
        let policy = PrivacyPolicy()
        let executor = CommandExecutor(
            privacyPolicy: policy, frameFence: DisplayFrameFence(),
            axBuilder: AXSnapshotBuilder(privacyPolicy: policy),
            modifierTracker: ModifierTracker(), inputTap: UserInputTap()
        )
        for via in ["ax-confirm", "ax-cancel", "ax-select-all", "ax-delete"] {
            let timeout = try XCTUnwrap(AXSnapshotBuilder.keyActionResult(.cannotComplete, via: via))
            let outcome = try XCTUnwrap(executor.backgroundAXOutcome(
                timeout, pid: 42, generation: executor.currentCancellationGeneration()
            ))
            XCTAssertFalse(outcome.ok)
            XCTAssertEqual(outcome.code, .effectUnknown)
            XCTAssertEqual(AXSnapshotBuilder.keyActionResult(.success, via: via), .handled(via))
            XCTAssertNil(AXSnapshotBuilder.keyActionResult(.actionUnsupported, via: via))
        }
    }

    func testComboKeepsPreviouslyHeldModifierAndUsesOnlyTargetFlags() throws {
        let policy = PrivacyPolicy()
        let tracker = ModifierTracker { _, _ in XCTFail("Unexpected emergency release") }
        let executor = CommandExecutor(
            privacyPolicy: policy, frameFence: DisplayFrameFence(),
            axBuilder: AXSnapshotBuilder(privacyPolicy: policy),
            modifierTracker: tracker, inputTap: UserInputTap()
        )
        let tab = try XCTUnwrap(KeyboardLayout.shared.resolveStroke("tab")?.code)
        let generation = executor.currentCancellationGeneration()
        tracker.markModifierDown("cmd", targetPID: 51)
        for target: pid_t? in [nil, 41] {
            tracker.markModifierDown("shift", targetPID: target)
            for combo in ["shift+tab", "tab"] {
                var events: [Bool] = []
                XCTAssertTrue(executor.postKeyCombo(combo, targetPID: target, generation: generation) { code, down, flags, pid in
                    XCTAssertEqual(code, tab)
                    XCTAssertEqual(pid, target)
                    XCTAssertEqual(flags, .maskShift)
                    events.append(down)
                })
                XCTAssertEqual(events, [true, false])
            }
            XCTAssertNotNil(tracker.takePress(.modifier("shift"), preferredPID: target, exactPID: true))
        }
        XCTAssertEqual(tracker.snapshotHeld(), ["cmd"])
        let effective = (tracker.activeModifiers(targetPID: 51) + ["tab"]).joined(separator: "+")
        XCTAssertEqual(ModePolicy.backgroundShortcutError(effective), "background_mode_global_shortcut_denied")
    }

    func testStopDuringComboPreventsFurtherDownsAndReleasesEachKeyOnce() throws {
        let policy = PrivacyPolicy()
        let shift = try XCTUnwrap(ModifierTracker.keyCodeForModifier("shift"))
        let option = try XCTUnwrap(ModifierTracker.keyCodeForModifier("option"))
        let tab = try XCTUnwrap(KeyboardLayout.shared.resolveStroke("tab")?.code)
        for stopAfter in [shift, option, tab] {
            for emergencyDrain in [false, true] {
                var downs: [CGKeyCode] = []
                var ups: [CGKeyCode] = []
                let tracker = ModifierTracker { event, pid in
                    XCTAssertEqual(pid, 41)
                    ups.append(CGKeyCode(event.getIntegerValueField(.keyboardEventKeycode)))
                }
                let executor = CommandExecutor(
                    privacyPolicy: policy, frameFence: DisplayFrameFence(),
                    axBuilder: AXSnapshotBuilder(privacyPolicy: policy),
                    modifierTracker: tracker, inputTap: UserInputTap()
                )
                let completed = executor.postKeyCombo(
                    "shift+option+tab", targetPID: 41, generation: executor.currentCancellationGeneration()
                ) { code, down, _, pid in
                    XCTAssertEqual(pid, 41)
                    if !down { ups.append(code); return }
                    downs.append(code)
                    if code == stopAfter {
                        executor.recordInterruption()
                        if emergencyDrain { _ = tracker.releaseAIHeldOnly() }
                    }
                }
                XCTAssertFalse(completed)
                XCTAssertEqual(downs, stopAfter == shift ? [shift] : stopAfter == option ? [shift, option] : [shift, option, tab])
                XCTAssertEqual(ups.sorted(), downs.sorted())
                XCTAssertTrue(tracker.snapshotHeld().isEmpty)
            }
        }
    }

    func testStopDuringAXQueryPreventsWriteAndSyntheticFallback() {
        let policy = PrivacyPolicy()
        let executor = CommandExecutor(
            privacyPolicy: policy, frameFence: DisplayFrameFence(),
            axBuilder: AXSnapshotBuilder(privacyPolicy: policy),
            modifierTracker: ModifierTracker(), inputTap: UserInputTap()
        )
        for selectedText in [true, false] {
            let generation = executor.currentCancellationGeneration()
            let result = AXSnapshotBuilder.insertText(
                "x", canAct: { executor.currentCancellationGeneration() == generation },
                isSettable: { attribute in
                    if selectedText { executor.recordInterruption() }
                    return selectedText || attribute == kAXValueAttribute
                },
                value: { "old" },
                selection: {
                    executor.recordInterruption()
                    return CFRange(location: 3, length: 0)
                },
                write: { _, _ in XCTFail("Unexpected write after interruption"); return .success }
            )
            XCTAssertThrowsError(try result.get()) { XCTAssertEqual($0 as? AXExecutionError, .cancelled) }
            let stale = executor.backgroundAXOutcome(.unsupported, pid: 42, generation: generation)
            XCTAssertEqual(stale?.status, .skipped)
            XCTAssertEqual(stale?.code, .cancelled)
            XCTAssertNil(executor.backgroundAXOutcome(
                .unsupported, pid: 42, generation: executor.currentCancellationGeneration()
            ))
        }
    }

    func testAXSelectionWriteNeverRetriesWhileReadbackLags() throws {
        for outcome in [AXError.success, .cannotComplete] {
            var writes: [String] = []
            let result = AXSnapshotBuilder.insertText(
                "new", canAct: { true }, isSettable: { _ in true },
                value: { XCTFail("A delayed value must not trigger reinsertion"); return "old" },
                selection: { nil },
                write: { attribute, text in
                    writes.append(attribute)
                    XCTAssertEqual(text, "new")
                    return outcome
                }
            )
            if outcome == .success {
                try result.get()
            } else {
                XCTAssertThrowsError(try result.get()) {
                    XCTAssertEqual($0 as? AXExecutionError, .effectUnknown)
                }
            }
            XCTAssertEqual(writes, [kAXSelectedTextAttribute])
        }
    }

    func testPlainFieldRequiresReadbackAndDoesNotReplayAnUnconfirmedWrite() throws {
        for delay in [0, 1, 100] {
            var writes: [String] = []
            var readsAfterWrite = 0
            let result = AXSnapshotBuilder.insertText(
                "ABC", singleLine: true, canAct: { true }, isSettable: { _ in true },
                value: {
                    guard !writes.isEmpty else { return "old" }
                    readsAfterWrite += 1
                    return readsAfterWrite > delay ? "ABC" : "old"
                },
                selection: { CFRange(location: 0, length: 3) },
                write: { attribute, text in
                    writes.append(attribute)
                    XCTAssertEqual(text, "ABC")
                    return .success
                }
            )
            XCTAssertEqual(writes, [kAXValueAttribute])
            if delay == 100 {
                XCTAssertThrowsError(try result.get()) {
                    XCTAssertEqual($0 as? AXExecutionError, .effectUnknown)
                }
            } else {
                try result.get()
                XCTAssertGreaterThan(readsAfterWrite, delay)
            }
        }
    }

    func testPlainFieldRejectsInterveningEditsAndCancellationDuringVerification() {
        for changed in [true, false] {
            var active = true
            var reads = 0
            var writes = 0
            let result = AXSnapshotBuilder.insertText(
                "new", singleLine: true, canAct: { active }, isSettable: { _ in true },
                value: {
                    reads += 1
                    if writes > 0 { active = false }
                    return changed && reads > 1 ? "edit" : ""
                },
                selection: { CFRange(location: 0, length: 0) },
                write: { _, _ in writes += 1; return .success }
            )
            XCTAssertEqual(writes, changed ? 0 : 1)
            XCTAssertThrowsError(try result.get()) {
                XCTAssertEqual($0 as? AXExecutionError, changed ? .staleTarget("field_changed") : .cancelled)
            }
        }
    }

    func testAXValueFallbackPreservesTextBeyondPreviewAndHonorsUTF16Caret() throws {
        let prefix = String(repeating: "a", count: 5000) + "\u{1F4CC}"
        for length in [0, 3] {
            var writes: [String] = []
            try AXSnapshotBuilder.insertText(
                "new", canAct: { true }, isSettable: { $0 == kAXValueAttribute },
                value: { prefix + "old-tail" },
                selection: { CFRange(location: prefix.utf16.count, length: length) },
                write: { attribute, text in
                    XCTAssertEqual(attribute, kAXValueAttribute)
                    writes.append(text)
                    return .success
                }
            ).get()
            XCTAssertEqual(writes, [prefix + (length == 0 ? "newold-tail" : "new-tail")])
        }
    }

    func testAXValueFallbackNeverOverwritesUnreadableOrChangedText() {
        for current in [nil, "short"] {
            let result = AXSnapshotBuilder.insertText(
                "new", canAct: { true }, isSettable: { $0 == kAXValueAttribute },
                value: { current }, selection: { CFRange(location: 10, length: 0) },
                write: { _, _ in XCTFail("Unexpected full replacement"); return .success }
            )
            XCTAssertThrowsError(try result.get()) {
                XCTAssertEqual($0 as? AXExecutionError, current == nil ? .actionUnsupported("AXType") : .staleTarget("selection_changed"))
            }
        }
    }

    func testInterruptionBetweenClicksPreventsNextMouseDown() {
        let policy = PrivacyPolicy()
        let executor = CommandExecutor(
            privacyPolicy: policy, frameFence: DisplayFrameFence(),
            axBuilder: AXSnapshotBuilder(privacyPolicy: policy),
            modifierTracker: ModifierTracker(), inputTap: UserInputTap()
        )
        let initial = executor.currentCancellationGeneration()
        var emitted: [Int] = []
        XCTAssertFalse(executor.sendClickSteps(count: 2, generation: initial) { index in
            emitted.append(index)
            executor.recordInterruption(monotonicMs: 12)
            return true
        })
        XCTAssertEqual(emitted, [1])
        XCTAssertTrue(executor.isStaleContext(captureMonotonicMs: 11, captureNtpMs: nil))
        XCTAssertFalse(executor.sendClickSteps(count: 1, generation: initial) { _ in
            XCTFail("Posted a click after cancellation")
            return true
        })
        XCTAssertTrue(executor.sendClickSteps(count: 2, generation: executor.currentCancellationGeneration()) { index in
            emitted.append(index)
            return true
        })
        XCTAssertEqual(emitted, [1, 1, 2])
    }

    func testBoundProcessCannotBeReplacedByAnOverlappingWindowOrSameBundle() {
        let policy = PrivacyPolicy()
        let executor = CommandExecutor(
            privacyPolicy: policy, frameFence: DisplayFrameFence(),
            axBuilder: AXSnapshotBuilder(privacyPolicy: policy),
            modifierTracker: ModifierTracker(), inputTap: UserInputTap()
        )
        executor.setBoundTarget(bundleID: "com.apple.finder", pid: Int32.max)
        XCTAssertNil(executor.resolveBackgroundPID(
            at: .zero, preferredBundleID: "com.apple.finder", capturePID: Int32.max
        ))
        XCTAssertNil(executor.resolveBackgroundPID(
            at: .zero, preferredBundleID: "com.apple.finder", capturePID: nil
        ))
        XCTAssertEqual(executor.currentBackgroundTarget().pid, Int32.max)
    }

    func testUnpairedNamedReleaseFailsWithoutDisturbingOtherHeldInputs() {
        let tracker = ModifierTracker { _, _ in XCTFail("Unexpected release") }
        let policy = PrivacyPolicy()
        let executor = CommandExecutor(
            privacyPolicy: policy, frameFence: DisplayFrameFence(),
            axBuilder: AXSnapshotBuilder(privacyPolicy: policy),
            modifierTracker: tracker, inputTap: UserInputTap(),
            frontmostBundleIDProvider: { "com.example.FixtureApp" },
            secureInputChecker: { false }
        )
        tracker.markModifierDown("cmd", targetPID: 41)
        for mode in [SkydiveMode.background, .drive] {
            for key in ["mouse", "w", "shift"] {
                let result = executor.execute(payload: ComputerCommandsPayload(
                    cmdId: "unpaired-\(key)", mode: mode, frameSeq: 1, frameGen: 1,
                    targetBundleId: "com.nonexistent.bundle.id",
                    cmds: [ComputerCommand(line: "release \(key)", verb: "release", args: [.string(key)])]
                ))
                XCTAssertFalse(result.ok)
                XCTAssertEqual(result.error, mode == .background ? "no_target_app" : "input_not_held")
            }
        }
        XCTAssertEqual(tracker.takePress(.modifier("cmd"), consume: false)?.targetPID, 41)
        XCTAssertEqual(tracker.takePress(.modifier("cmd"), preferredPID: 51)?.targetPID, 41)
        XCTAssertTrue(tracker.snapshotHeld().isEmpty)
    }

    func testEmergencyReleaseUsesEachOriginalTargetAndNeverMovesTheRealCursorForBackground() {
        var events: [(CGEventType, pid_t?, CGPoint)] = []
        let tracker = ModifierTracker { event, pid in
            events.append((event.type, pid, event.location))
        }
        let start = CGPoint(x: 102, y: 77)
        tracker.markModifierDown("shift", targetPID: 31)
        tracker.markKeyDown("w", code: 13, targetPID: 41)
        tracker.markMouseDown("left", at: start, targetPID: 51)
        XCTAssertTrue(tracker.activeModifierFlags(targetPID: 31).contains(.maskShift))
        XCTAssertFalse(tracker.activeModifierFlags(targetPID: 41).contains(.maskShift))
        XCTAssertFalse(tracker.activeModifierFlags().contains(.maskShift))

        // A stale or missing coordinator target cannot redirect release events.
        XCTAssertEqual(tracker.releaseAIHeldOnly(targetPID: 99), ["key:w", "shift", "mouse:left"])
        // Quartz reports a modifier release as a flags change.
        XCTAssertEqual(events.map { $0.0.rawValue }, [CGEventType.keyUp, .flagsChanged, .leftMouseUp].map(\.rawValue))
        XCTAssertEqual(events.map { $0.1 }, [41, 31, 51])
        XCTAssertEqual(events.last?.2, start)
        XCTAssertTrue(tracker.releaseAIHeldOnly().isEmpty)
        XCTAssertEqual(events.count, 3)
    }

    func testTwoProcessesCanHoldTheSameKeyAndAChangedTargetCannotStealRelease() {
        var targets: [pid_t?] = []
        let tracker = ModifierTracker { _, pid in targets.append(pid) }
        tracker.markKeyDown("arrowup", code: 126, targetPID: 41)
        tracker.markKeyDown("arrowup", code: 126, targetPID: 51)
        let pressed = tracker.takePress(.key("up"), code: 126, preferredPID: 41)
        XCTAssertEqual(pressed?.targetPID, 41)
        XCTAssertEqual(pressed?.code, 126)
        tracker.markMouseDown("right", at: .zero, targetPID: 51)
        XCTAssertEqual(tracker.takePress(.mouseButton("right"), preferredPID: 99)?.targetPID, 51)
        XCTAssertEqual(tracker.releaseAllHeld(), ["key:arrowup"])
        XCTAssertEqual(targets, [51])
    }

    func testForegroundRollbackStaysOnHIDAfterSwitchingToBackground() {
        var events: [(CGEventType, pid_t?)] = []
        let tracker = ModifierTracker { event, pid in events.append((event.type, pid)) }
        tracker.markMouseDown("left", at: CGPoint(x: 200, y: 100))
        tracker.markMouseDown("right", at: CGPoint(x: 300, y: 150), targetPID: 61)
        _ = tracker.releaseAllHeld(targetPID: 61)
        XCTAssertEqual(events.map { $0.0 }, [.mouseMoved, .leftMouseUp, .rightMouseUp])
        XCTAssertEqual(events.map { $0.1 }, [nil, nil, 61])
    }

    func testScrollStopsAtInterruptionAndNextGenerationPreservesBothAxes() {
        let policy = PrivacyPolicy()
        let executor = CommandExecutor(
            privacyPolicy: policy, frameFence: DisplayFrameFence(),
            axBuilder: AXSnapshotBuilder(privacyPolicy: policy),
            modifierTracker: ModifierTracker(), inputTap: UserInputTap()
        )
        let first = executor.currentCancellationGeneration()
        var count = 0
        let completed = executor.sendScrollSteps(dx: 0, dy: 5000, generation: first) { _, _ in
            count += 1
            if count == 2 { executor.recordInterruption() }
        }
        XCTAssertFalse(completed)
        XCTAssertEqual(count, 2)
        XCTAssertFalse(executor.sendScrollSteps(dx: 0, dy: 10, generation: first) { _, _ in
            XCTFail("Posted a scroll from a cancelled generation")
        })
        var sumX: Int32 = 0
        var sumY: Int32 = 0
        let next = executor.currentCancellationGeneration()
        XCTAssertTrue(executor.sendScrollSteps(dx: -150, dy: 255, generation: next) { x, y in
            XCTAssertLessThanOrEqual(abs(x), 120)
            XCTAssertLessThanOrEqual(abs(y), 120)
            sumX += x
            sumY += y
        })
        XCTAssertEqual(sumX, 150)
        XCTAssertEqual(sumY, -255)
    }
}
