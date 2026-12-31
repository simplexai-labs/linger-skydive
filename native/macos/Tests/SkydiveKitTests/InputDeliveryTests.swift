import ApplicationServices
import Carbon
import XCTest
@testable import SkydiveKit

final class InputDeliveryTests: XCTestCase {
    func testBoundClickRetainsPositionOnlyOnTheReferencedDisplay() throws {
        let fence = DisplayFrameFence()
        _ = fence.recordFrame(displayID: 1, displayRect: CGRect(x: -400, y: 0, width: 400, height: 300),
                              frameWidth: 800, frameHeight: 600, scale: 2)
        let snapshot = fence.currentSnapshot()
        func point(_ x: Double, display: UInt32 = 1, preserve: Bool? = true, cue: Int? = nil) throws -> CGPoint? {
            let cmd = ComputerCommand(line: "click #1 left", verb: "click",
                element: ElementRef(tableId: "controls", index: 1, cueIndex: cue, preservePoint: preserve),
                target: CommandTargetPoint(x: x, y: 90, display: display, space: "points"))
            let copy = try JSONDecoder().decode(ComputerCommand.self, from: JSONEncoder().encode(cmd))
            return CommandExecutor.boundClickPoint(copy, in: snapshot)
        }
        XCTAssertEqual(try point(-300.5), CGPoint(x: -300.5, y: 90))
        XCTAssertNil(try point(0))
        XCTAssertNil(try point(-300, display: 2))
        XCTAssertNil(try point(-300, preserve: nil))
        XCTAssertNil(try point(-300, cue: 3))
    }

    private func executor(tracker: ModifierTracker = ModifierTracker(), tap: UserInputTap = UserInputTap()) -> CommandExecutor {
        let policy = PrivacyPolicy()
        let fence = DisplayFrameFence()
        _ = fence.recordFrame(displayID: 1, displayRect: CGRect(x: 0, y: 0, width: 400, height: 300),
                              frameWidth: 400, frameHeight: 300, scale: 1)
        return CommandExecutor(
            privacyPolicy: policy, frameFence: fence, axBuilder: AXSnapshotBuilder(privacyPolicy: policy),
            modifierTracker: tracker, inputTap: tap, frontmostBundleIDProvider: { "test.fixture" },
            frontmostPIDProvider: { 42 }, secureInputChecker: { false },
            liveTypingSink: { _, _ in }, backgroundSecureFieldChecker: { _ in false }
        )
    }

    private func compositeHold(_ executor: CommandExecutor, from origin: CGPoint, mode: SkydiveMode = .background) -> SharedPointer.Hold {
        SharedPointer.Hold(button: .left, origin: origin, mode: mode, owner: 42, destination: .init(pid: 42, windowID: 12),
                           displayID: 1, frameGen: 1, generation: executor.currentCancellationGeneration())
    }

    func testHeldKeyIsEitherDeliveredBeforeTheDrainOrNeverRegistered() {
        var releases: [CGKeyCode] = []
        let tracker = ModifierTracker { event, _ in
            releases.append(CGKeyCode(event.getIntegerValueField(.keyboardEventKeycode)))
        }
        let executor = executor(tracker: tracker)
        let generation = executor.currentCancellationGeneration()
        let code = CGKeyCode(kVK_Tab)
        XCTAssertFalse(executor.beginKeyPress(.key("tab"), code: code, flags: [], targetPID: 42,
                                              generation: generation, send: { _, _, _, _ in false }))
        XCTAssertTrue(tracker.snapshotHeld().isEmpty)
        XCTAssertTrue(executor.beginKeyPress(.key("tab"), code: code, flags: [], targetPID: 42,
                                             generation: generation) { _, _, _, _ in
            executor.recordInterruption()
            _ = tracker.releaseAIHeldOnly()
            return true
        })
        XCTAssertFalse(executor.beginKeyPress(.modifier("cmd"), code: CGKeyCode(kVK_Command), flags: .maskCommand,
                                              targetPID: 42, generation: generation) { _, _, _, _ in
            XCTFail("No down after interruption")
            return true
        })
        XCTAssertEqual(releases, [code])
        XCTAssertTrue(tracker.snapshotHeld().isEmpty)
    }

    func testNativeEditorStopsForegroundTypingWithoutSwallowingIMEEvents() {
        let tap = UserInputTap()
        let executor = executor(tap: tap)
        var events = 0
        _ = executor.postUnicodeText(
            "汉字", targetPID: nil, inputPID: 42, generation: executor.currentCancellationGeneration(),
            send: { _, _ in
                events += 1
                if events == 1 { tap.setNativeEditorFocused(true) }
            }
        )
        XCTAssertEqual(events, 2, "Complete the current key pair and stop before the second character")
        XCTAssertTrue(tap.ownsKeyboard)
        XCTAssertFalse(tap.isComposerCapturingText)
        tap.setNativeEditorFocused(false)
        XCTAssertFalse(tap.ownsKeyboard)
    }

    func testUnicodeInterruptionNeverSplitsPairsOrReportsSkippedAfterTheFirstCharacter() {
        let executor = executor()
        let skipped = CommandExecutionOutcome(ok: false, error: "stale_context", status: .skipped, code: .staleContext)
        for stopAt in [0, 1, 2, 3, 4, 5] {
            var events: [CGEventType] = []
            let delivery = executor.postUnicodeText(
                "A\t🧑‍🚀\nZ", targetPID: nil, inputPID: 42, generation: executor.currentCancellationGeneration(),
                validate: { stopAt > 0 },
                send: { event, _ in
                    events.append(event.type)
                    if events.count == 2 * stopAt - 1 { executor.recordInterruption() }
                }
            )
            XCTAssertEqual(events, Array(repeating: [CGEventType.keyDown, .keyUp], count: stopAt).flatMap { $0 })
            let receipt = delivery.failure(beforeStart: skipped)
            if stopAt == 0 {
                XCTAssertEqual(delivery, .notStarted)
                XCTAssertEqual(receipt?.code, .staleContext)
                XCTAssertEqual(receipt?.status, .skipped)
            } else if stopAt < 5 {
                XCTAssertEqual(delivery, .partial)
                XCTAssertEqual(receipt?.code, .effectUnknown)
                XCTAssertEqual(receipt?.error, "effect_unknown")
                XCTAssertEqual(receipt?.status, .error)
                XCTAssertFalse(receipt?.ok ?? true)
            } else {
                XCTAssertEqual(delivery, .complete)
                XCTAssertNil(receipt)
            }
        }
    }

    func testTargetChangesAfterTheFirstCharacterOrClickAreNotRetryable() {
        let executor = executor()
        let gen = executor.currentCancellationGeneration()
        var typed = 0
        let delivery = executor.postUnicodeText("abc", targetPID: nil, inputPID: 42, generation: gen,
                                                validate: { typed == 0 }, send: { _, _ in typed += 1 })
        XCTAssertEqual(typed, 2)
        XCTAssertEqual(delivery, .partial)
        XCTAssertEqual(executor.sendClickSteps(count: 2, generation: gen) { $0 == 1 }, .partial)
        XCTAssertEqual(executor.sendClickSteps(count: 2, generation: gen) { _ in false }, .notStarted)
        XCTAssertEqual(executor.sendScrollSteps(dx: 0, dy: 12, generation: gen) { _, _ in false }, .notStarted)
        var chunks = 0
        XCTAssertEqual(executor.sendScrollSteps(dx: 0, dy: 259, generation: gen) { _, _ in
            chunks += 1
            return chunks == 1
        }, .partial)
        XCTAssertEqual(chunks, 2)
    }

    func testSpeechReleasesOwnedInputsBeforeAnyHostReplyAndDoesNotRepeat() {
        var released = [CGEventType]()
        let tracker = ModifierTracker(releasePermission: { true }) { event, pid in
            XCTAssertEqual(pid, 42)
            released.append(event.type)
        }
        let exec = executor(tracker: tracker)
        tracker.markKeyDown("w", code: 13, targetPID: 42)
        tracker.markMouseDown("left", at: .zero, targetPID: 42, windowID: 71)
        exec.bumpHoldEpochForSpeechOnset(sequence: 7)
        XCTAssertTrue(exec.awaitsSpeechReply(7))
        XCTAssertTrue(tracker.snapshotHeld().isEmpty)
        XCTAssertEqual(released.filter { $0 == .keyUp }.count, 1)
        XCTAssertEqual(released.filter { $0 == .leftMouseUp }.count, 1)
        exec.bumpHoldEpochForSpeechOnset(sequence: 8)
        XCTAssertEqual(released.count, 2)
    }

    func testSpeechDoesNotCommitAnUnverifiedForegroundDrag() throws {
        for takenOver in [false, true] {
            var posted = [CGEvent]()
            let tracker = ModifierTracker(releasePermission: { true }) { event, _ in posted.append(event) }
            let exec = executor(tracker: tracker)
            let origin = CGPoint(x: 34, y: 37)
            let drag = SharedPointer.Hold(button: .left, origin: origin, mode: .drive, owner: 42,
                                          destination: .init(pid: 42, windowID: 472), displayID: 1, frameGen: 1,
                                          generation: exec.currentCancellationGeneration())
            XCTAssertTrue(exec.postHeldDown(drag))
            XCTAssertTrue(exec.postHeldDrag(drag, to: CGPoint(x: 135, y: 155)))
            if takenOver { _ = exec.recordInterruption() }
            var result: CommandResultCode?
            exec.bumpHoldEpochForSpeechOnset(sequence: 11, onUncertainRelease: { result = $0 })
            XCTAssertEqual(result, .effectUnknown)
            XCTAssertEqual(posted.filter { $0.type == .leftMouseUp }.count, 1)
            XCTAssertEqual(posted.filter { $0.type == .mouseMoved }.count, takenOver ? 0 : 1)
            if !takenOver { XCTAssertEqual(posted.last?.location, origin) }
            XCTAssertTrue(tracker.snapshotHeld().isEmpty)
        }
    }

    func testSpeechAtCompositeDropDoesNotDeliverToAnUnverifiedTarget() {
        for takenOver in [false, true] {
            var emergency = [CGEvent]()
            let tracker = ModifierTracker(releasePermission: { true }) { event, _ in emergency.append(event) }
            let exec = executor(tracker: tracker)
            let origin = CGPoint(x: 34, y: 37), end = CGPoint(x: 135, y: 155)
            var uncertain: CommandResultCode?
            var ordinary = [CGEventType]()
            let result = exec.postMouseDrag(
                compositeHold(exec, from: origin, mode: .drive), to: end,
                validate: { true }, validatePoint: { _ in true },
                validateDrop: {
                    XCTAssertEqual(ordinary.last, .leftMouseDragged)
                    if takenOver { _ = exec.recordInterruption() }
                    exec.bumpHoldEpochForSpeechOnset(sequence: 13, onUncertainRelease: { uncertain = $0 })
                    return false
                }
            ) { event, _, _ in ordinary.append(event.type) }
            XCTAssertEqual(result, .partial)
            XCTAssertEqual(uncertain, .effectUnknown)
            XCTAssertFalse(ordinary.contains(.leftMouseUp))
            XCTAssertEqual(emergency.filter { $0.type == .leftMouseUp }.count, 1)
            XCTAssertEqual(emergency.filter { $0.type == .mouseMoved }.count, takenOver ? 0 : 1)
            if !takenOver { XCTAssertEqual(emergency.last?.location, origin) }
            XCTAssertTrue(tracker.snapshotHeld().isEmpty)
        }
    }

    func testSpeechDuringDragCannotUseDeferredMouseUpAfterPermissionLoss() {
        let tracker = ModifierTracker(releasePermission: { false }) { _, _ in XCTFail("lost permission") }
        let exec = executor(tracker: tracker)
        let hold = compositeHold(exec, from: CGPoint(x: 30, y: 40), mode: .drive)
        var uncertain: CommandResultCode?
        let result = exec.postMouseDrag(hold, to: CGPoint(x: 100, y: 120),
            validate: { true }, validatePoint: { _ in true }
        ) { event, _, _ in
            if event.type == .leftMouseDown {
                exec.bumpHoldEpochForSpeechOnset(sequence: 15, onUncertainRelease: { uncertain = $0 })
            }
            XCTAssertNotEqual(event.type, .leftMouseUp)
        }
        XCTAssertEqual(result, .partial)
        XCTAssertEqual(uncertain, .executionFailed)
        XCTAssertEqual(tracker.currentMouseHold(), hold)
        _ = tracker.releaseAIHeldOnly(postEvents: false)
    }

    func testSpeechCannotReleaseAfterLosingPermission() {
        let tracker = ModifierTracker(releasePermission: { false }) { _, _ in XCTFail("lost lease") }
        let exec = executor(tracker: tracker)
        tracker.markKeyDown("w", code: 13, targetPID: 42)
        exec.bumpHoldEpochForSpeechOnset(sequence: 9)
        XCTAssertFalse(tracker.snapshotHeld().isEmpty)
        XCTAssertTrue(exec.awaitsSpeechReply(9))
    }

    func testReleaseAllRevalidatesTheActualRollbackAndAlwaysDrainsStaleMouseHolds() throws {
        for unchanged in [false, true] {
            var events = [CGEvent]()
            let tracker = ModifierTracker(releasePermission: { true }) { event, _ in events.append(event) }
            let executor = executor(tracker: tracker)
            let start = CGPoint(x: 25, y: 25)
            let hold = SharedPointer.Hold(button: .left, origin: start, mode: .drive, owner: 42,
                                          destination: .init(pid: 42, windowID: 471), displayID: 1, frameGen: 1,
                                          generation: executor.currentCancellationGeneration())
            let command = ComputerCommand(line: "hold mouse", verb: "hold", args: [.string("mouse")],
                                          target: .init(x: 25, y: 25, display: 1, space: "points"))
            let request = ConfirmRequestPayload(checkId: "check", frameGen: 1, command: command, mode: .drive,
                                                inputCapturePID: 42, targetBundleId: "test.app", confirmId: "confirm",
                                                cmdId: "c1", summary: "Hold", countdownS: 5, frameSeq: 10)
            let canvas = NativeGuardian.Target(frontPID: 42, pid: 42, role: "AXGroup", label: "Canvas",
                                               element: AXUIElementCreateApplication(getpid()), selected: [], secure: false)
            func pixels(_ luma: UInt8) -> NativeGuardian.Evidence {
                .init(canvas, patches: [GuardianPatch(luma: [UInt8](repeating: luma, count: 256))!])
            }
            let guardian = NativeGuardian()
            XCTAssertTrue(guardian.stage(request, evidence: pixels(42), revision: 8, now: 0))
            XCTAssertTrue(guardian.didShow("confirm"))
            let reserved = try XCTUnwrap(guardian.beginTab())
            XCTAssertEqual(guardian.finishTab(reserved, live: pixels(42), revision: 8, frame: 1, now: 1)?.approved, true)
            let payload = ComputerCommandsPayload(cmdId: "c1", checkId: "check", mode: .drive, frameSeq: 10,
                                                  frameGen: 1, inputCapturePID: 42, targetBundleId: "test.app", cmds: [command])
            let permit = try XCTUnwrap(guardian.claim(payload, now: 2))
            XCTAssertTrue(executor.postHeldDown(hold, review: permit))
            XCTAssertTrue(executor.postHeldDrag(hold, to: CGPoint(x: 80, y: 60)))
            var checks = 0
            let result = tracker.releaseForCommand(cursorPoint: CGPoint(x: 80, y: 60), validateDrop: { active, point, origin in
                checks += 1
                XCTAssertEqual(active, hold)
                XCTAssertEqual(point, start)
                XCTAssertNotNil(tracker.currentMouseHold())
                guard let origin else { XCTFail("missing rollback approval"); return false }
                return guardian.isCurrent(origin, live: pixels(unchanged ? 42 : 43), revision: 8, frame: 1, now: 3)
            }) { true }
            XCTAssertEqual(checks, 1)
            XCTAssertEqual(result.ok, unchanged)
            XCTAssertEqual(result.code, unchanged ? .ok : .effectUnknown)
            XCTAssertEqual(events.filter { $0.type == .leftMouseUp }.count, 1)
            XCTAssertEqual(events.last?.location, start)
            XCTAssertTrue(tracker.snapshotHeld().isEmpty)
        }
    }

    func testEmergencyReleaseCannotOvertakeMouseDown() {
        let entered = DispatchSemaphore(value: 0)
        let draining = DispatchSemaphore(value: 0)
        let allowPost = DispatchSemaphore(value: 0)
        let posted = DispatchSemaphore(value: 0)
        let done = DispatchSemaphore(value: 0)
        let tracker = ModifierTracker { event, pid in
            XCTAssertEqual(pid, 42)
            XCTAssertEqual(event.type, .leftMouseUp)
            XCTAssertEqual(posted.wait(timeout: .now()), .success)
        }
        DispatchQueue.global().async {
            let success = tracker.postPress(.mouseButton("left"), targetPID: 42, point: .zero, validate: { true }) {
                entered.signal()
                XCTAssertEqual(allowPost.wait(timeout: .now() + 2), .success)
                posted.signal()
            }
            XCTAssertTrue(success)
        }
        XCTAssertEqual(entered.wait(timeout: .now() + 2), .success)
        DispatchQueue.global().async {
            draining.signal()
            XCTAssertEqual(tracker.releaseAIHeldOnly(), ["mouse:left"])
            done.signal()
        }
        XCTAssertEqual(draining.wait(timeout: .now() + 2), .success)
        XCTAssertEqual(done.wait(timeout: .now() + 0.03), .timedOut)
        allowPost.signal()
        XCTAssertEqual(done.wait(timeout: .now() + 2), .success)
        XCTAssertTrue(tracker.snapshotHeld().isEmpty)
    }

    func testFocusChangeBeforeAChordNeverSendsAStaleModifier() {
        let executor = executor()
        var events: [Bool] = []
        let outcome = executor.postKeyCombo("cmd+shift+tab", targetPID: nil,
            generation: executor.currentCancellationGeneration(), validate: { false }) { _, down, _, _ in
                events.append(down)
                return true
            }
        XCTAssertEqual(outcome, .notStarted)
        XCTAssertEqual(events, [])
        var allowed = true
        let partial = executor.postKeyCombo("cmd+shift+tab", targetPID: nil,
            generation: executor.currentCancellationGeneration(), validate: { allowed }) { _, down, _, _ in
                events.append(down)
                allowed = false
                return true
            }
        XCTAssertEqual(partial, .partial)
        XCTAssertEqual(events, [true, false])
    }

    func testHeldButtonsUseTheirDraggedEventAndOriginalWindowThroughRelease() throws {
        let cases: [(SharedPointer.Button, CGEventType, CGEventType, CGEventType)] = [
            (.left, .leftMouseDown, .leftMouseDragged, .leftMouseUp),
            (.right, .rightMouseDown, .rightMouseDragged, .rightMouseUp),
            (.middle, .otherMouseDown, .otherMouseDragged, .otherMouseUp)
        ]
        for (button, down, drag, up) in cases {
            for mode in [SkydiveMode.drive, .background] {
                var events: [CGEvent] = []
                let tracker = ModifierTracker { event, pid in
                    XCTAssertEqual(pid, mode == .background ? 42 : nil)
                    XCTAssertEqual(event.getIntegerValueField(.eventSourceUserData), SkydiveProtocolConstants.syntheticEventMagic)
                    for raw: UInt32 in [91, 92] where mode == .background {
                        if let field = CGEventField(rawValue: raw) { XCTAssertEqual(event.getIntegerValueField(field), 471) }
                    }
                    events.append(event)
                }
                let executor = executor(tracker: tracker)
                let start = CGPoint(x: 10, y: 20), end = CGPoint(x: 61, y: 45)
                let hold = SharedPointer.Hold(button: button, origin: start, mode: mode, owner: 42,
                                              destination: .init(pid: 42, windowID: 471), displayID: 1, frameGen: 1,
                                              generation: executor.currentCancellationGeneration())
                XCTAssertTrue(executor.postHeldDown(hold))
                XCTAssertFalse(executor.postHeldDown(hold))
                XCTAssertTrue(executor.postHeldDrag(hold, to: CGPoint(x: 30.6, y: 22.2)))
                XCTAssertTrue(executor.postHeldDrag(hold, to: end))
                let press = try XCTUnwrap(tracker.takePress(.mouseButton(button.rawValue), consume: false))
                XCTAssertEqual(press.dragPoint, end)
                XCTAssertTrue(executor.postHeldUp(hold, at: end))
                XCTAssertFalse(executor.postHeldUp(hold, at: end))
                XCTAssertTrue(tracker.releaseAllHeld().isEmpty)
                XCTAssertEqual(events.map(\.type), [down, drag, drag, up])
                let drags = events.filter { $0.type == drag }
                XCTAssertEqual(drags.reduce(Int64(0)) { $0 + $1.getIntegerValueField(.mouseEventDeltaX) }, 51)
                XCTAssertEqual(drags.reduce(Int64(0)) { $0 + $1.getIntegerValueField(.mouseEventDeltaY) }, 25)
                XCTAssertEqual(events.last?.location, end)
            }
        }
    }

    func testInterruptedSplitDragDrainsOnlyOnceAndCannotPostAnotherMove() {
        for emergencyFirst in [false, true] {
            var events: [CGEvent] = []
            let tracker = ModifierTracker { event, pid in
                XCTAssertEqual(pid, 42)
                events.append(event)
            }
            let executor = executor(tracker: tracker)
            let hold = SharedPointer.Hold(button: .right, origin: CGPoint(x: 10, y: 20), mode: .background, owner: 42,
                                          destination: .init(pid: 42, windowID: 471), displayID: 1, frameGen: 1,
                                          generation: executor.currentCancellationGeneration())
            XCTAssertTrue(executor.postHeldDown(hold))
            XCTAssertTrue(executor.postHeldDrag(hold, to: CGPoint(x: 80, y: 48)))
            executor.recordInterruption()
            if emergencyFirst { _ = tracker.releaseAIHeldOnly() }
            XCTAssertFalse(executor.postHeldDrag(hold, to: CGPoint(x: 90, y: 55)))
            executor.cancelHeldMouse(hold)
            XCTAssertTrue(tracker.releaseAIHeldOnly().isEmpty)
            XCTAssertEqual(events.map(\.type), [.rightMouseDown, .rightMouseDragged, .rightMouseUp])
            XCTAssertEqual(events.last?.location, hold.origin)
            XCTAssertFalse(executor.postHeldDown(hold))
        }
    }

    func testCompositeDragChecksTheWindowAgainAfterMouseDown() {
        let tracker = ModifierTracker()
        let executor = executor(tracker: tracker)
        var events: [CGEventType] = []
        let result = executor.postMouseDrag(
            compositeHold(executor, from: CGPoint(x: 70, y: 70)), to: CGPoint(x: 120, y: 120),
            validate: { true }, validatePoint: { _ in !events.contains(.leftMouseDown) }
        ) { event, _, _ in events.append(event.type) }
        XCTAssertEqual(result, .partial)
        XCTAssertEqual(events, [.mouseMoved, .leftMouseDown, .leftMouseUp])
        XCTAssertTrue(tracker.snapshotHeld().isEmpty)
    }

    func testDragReleaseIsSentExactlyOnceEvenIfTheEmergencyHandlerDrainsThePress() {
        let start = CGPoint(x: 70, y: 70), end = CGPoint(x: 120, y: 120)
        let cases: [(CGEventType?, Bool, InputDelivery)] = [
            (.mouseMoved, false, .notStarted), (.leftMouseDown, false, .partial), (.leftMouseDown, true, .partial),
            (.leftMouseDragged, false, .partial), (.leftMouseDragged, true, .partial), (nil, false, .complete),
        ]
        for (stop, drain, expected) in cases {
            var events: [CGEventType] = []
            var releases: [CGPoint] = []
            let tracker = ModifierTracker { event, pid in
                XCTAssertEqual(pid, 42)
                XCTAssertEqual(event.type, .leftMouseUp)
                releases.append(event.location)
            }
            let executor = executor(tracker: tracker)
            let result = executor.postMouseDrag(
                compositeHold(executor, from: start), to: end, validate: { true }, validatePoint: { _ in true }
            ) { event, pid, _ in
                XCTAssertEqual(pid, 42)
                let interrupt = stop == event.type && !events.contains(event.type)
                events.append(event.type)
                if event.type == .leftMouseUp { releases.append(event.location) }
                if interrupt {
                    executor.recordInterruption()
                    if drain { _ = tracker.releaseAIHeldOnly() }
                }
            }
            XCTAssertEqual(result, expected)
            XCTAssertEqual(events.filter { $0 == .leftMouseDown }.count, expected == .notStarted ? 0 : 1)
            if stop == .leftMouseDragged { XCTAssertEqual(events.filter { $0 == .leftMouseDragged }.count, 1) }
            XCTAssertEqual(releases, expected == .notStarted ? [] : [expected == .complete ? end : start])
            XCTAssertTrue(tracker.snapshotHeld().isEmpty)
        }
    }

    func testPermitCanExpireAfterValidationBeforeRegisteringAPress() {
        let tracker = ModifierTracker { _, _ in XCTFail("unexpected release") }
        let driver = executor(tracker: tracker)
        let result = driver.postKeyCombo("cmd+delete", targetPID: 42, generation: driver.currentCancellationGeneration(),
                                         validate: { true }, permitLive: { false }) { _, _, _, _ in
            XCTFail("a revoked permit cannot send a key")
            return true
        }
        XCTAssertEqual(result, .notStarted)
        XCTAssertTrue(tracker.snapshotHeld().isEmpty)
    }

    func testRevocationOrReplacementDuringDragReleasesOnceWithoutDroppingOnTheNewControl() {
        let start = CGPoint(x: 70, y: 70), end = CGPoint(x: 120, y: 120)
        for cancelAtDown in [true, false] {
            let tracker = ModifierTracker { _, _ in }
            let driver = executor(tracker: tracker)
            var active = true
            var releases = [CGPoint]()
            var moved = false
            let result = driver.postMouseDrag(
                compositeHold(driver, from: start), to: end, validate: { true }, validatePoint: { _ in true },
                permitLive: { active }, validateDrop: { false }
            ) { event, _, _ in
                if event.type == .leftMouseDown, cancelAtDown { active = false }
                if event.type == .leftMouseDragged { moved = true }
                if event.type == .leftMouseUp { releases.append(event.location) }
            }
            XCTAssertEqual(result, .partial)
            XCTAssertEqual(moved, !cancelAtDown)
            XCTAssertEqual(releases, [start])
            XCTAssertTrue(tracker.snapshotHeld().isEmpty)
        }
    }

    func testDragUsesOnlyTheReceivingApplicationsHeldModifiers() {
        let tracker = ModifierTracker { _, _ in }
        tracker.markModifierDown("shift", targetPID: 42)
        tracker.markModifierDown("cmd", targetPID: 99)
        let driver = executor(tracker: tracker)
        var actions = [CGEventType]()
        let result = driver.postMouseDrag(
            compositeHold(driver, from: CGPoint(x: 60, y: 30)), to: CGPoint(x: 170, y: 90),
            validate: { true }, validatePoint: { _ in true }
        ) { event, _, _ in
            guard event.type != .mouseMoved else { return }
            actions.append(event.type)
            XCTAssertTrue(event.flags.contains(.maskShift))
            XCTAssertFalse(event.flags.contains(.maskCommand))
        }
        XCTAssertEqual(result, .complete)
        XCTAssertEqual(actions.first, .leftMouseDown)
        XCTAssertTrue(actions.contains(.leftMouseDragged))
        XCTAssertEqual(actions.last, .leftMouseUp)
    }

    func testSuccessfulAndUnverifiedAXWritesSurviveALateStop() {
        let executor = executor()
        let original = executor.currentCancellationGeneration()
        executor.recordInterruption()
        XCTAssertEqual(executor.backgroundAXOutcome(.handled("ax-insert"), pid: 42, generation: original)?.code, .ok)
        XCTAssertEqual(executor.backgroundAXOutcome(.failed(.effectUnknown), pid: 42, generation: original)?.code, .effectUnknown)
        XCTAssertEqual(executor.backgroundAXOutcome(.unsupported, pid: 42, generation: original)?.code, .cancelled)
    }

    func testUnapprovedLiveTypingNeverDispatchesAndCannotBecomeUnknownEffect() {
        let executor = executor()
        var capturedAt: Double?
        func run(_ updates: [StreamingCommandUpdate], command: ComputerCommand? = nil) -> CommandExecutionOutcome {
            executor.execute(payload: .init(cmdId: "c1", mode: .drive, frameSeq: 1, frameGen: 1,
                                            cmds: command.map { [$0] } ?? [], inputCaptureMonotonicMs: capturedAt,
                                            streamUpdates: updates))
        }
        let begin = StreamingCommandUpdate(op: .begin, commandId: "s", commandType: "type")
        let delta = StreamingCommandUpdate(op: .delta, commandId: "s", commandType: "type", append: "prefix")
        let ready = StreamingCommandUpdate(op: .ready, commandId: "s", commandType: "type")
        let cancel = StreamingCommandUpdate(op: .cancelled, commandId: "s", commandType: "type")
        let missingTarget = ComputerCommand(line: "focus", verb: "focus")
        XCTAssertTrue(run([begin, cancel]).ok)
        XCTAssertEqual(run([begin, delta]).error, "stream_input_denied")
        XCTAssertNil(executor.currentActiveTypingID())
        XCTAssertTrue(run([begin]).ok)
        let guide = executor.execute(payload: .init(cmdId: "c1", mode: .guide, frameSeq: 1, frameGen: 1,
                                                  streamUpdates: [delta]))
        XCTAssertEqual(guide.error, "stream_input_denied")
        XCTAssertNil(executor.currentActiveTypingID())
        let disguised = StreamingCommandUpdate(op: .ready, commandId: "s", commandType: "label",
            command: .init(line: "type prefix", verb: "type", args: [.string("prefix")]))
        XCTAssertEqual(run([disguised]).error, "stream_input_denied")
        for verb in ["move", "click", "drag", "scroll", "type", "press", "hold", "steer"] {
            let preview = StreamingCommandUpdate(op: .ready, commandId: "s", commandType: "label",
                command: .init(line: verb, verb: verb))
            XCTAssertEqual(run([preview]).error, "stream_input_denied", verb)
        }
        executor.recordInterruption(monotonicMs: 100)
        let afterInterruption = run([delta])
        XCTAssertNotEqual(afterInterruption.code, .effectUnknown)
        XCTAssertFalse(afterInterruption.ok)
        XCTAssertEqual(run([cancel]).code, .cancelled)
        XCTAssertEqual(run([begin]).code, .staleContext)
        capturedAt = 101
        XCTAssertEqual(run([begin, delta, ready]).error, "stream_input_denied")
        let laterError = run([begin, delta, ready], command: missingTarget)
        XCTAssertEqual(laterError.error, "stream_input_denied")
        XCTAssertNotEqual(laterError.code, .effectUnknown)
        XCTAssertEqual(run([], command: missingTarget).code, .executionFailed)
    }

    func testSpaceAliasesAndHoldsActivateTheFocusedButtonButNotAnOrdinaryDocument() {
        let element = AXUIElementCreateApplication(getpid())
        func target(_ role: String, secure: Bool = false) -> NativeGuardian.Target {
            .init(frontPID: 42, pid: 42, role: role, label: "Pay now", element: element, selected: [], secure: secure)
        }
        for verb in ["press", "hold"] {
            for key in ["space", "SpaceBar", "enter", "return"] {
                let cmd = ComputerCommand(line: "\(verb) \(key)", verb: verb, args: [.string(key)])
                let activation = NativeGuardian.activationKey(cmd)
                XCTAssertEqual(activation, CGKeyCode(key.lowercased().hasPrefix("space") ? kVK_Space : kVK_Return))
                XCTAssertTrue(target("AXButton").blocksUnapprovedInput(keyboardActivation: activation != nil))
                XCTAssertFalse(target("AXWebArea").blocksUnapprovedInput(keyboardActivation: activation != nil))
                XCTAssertTrue(target("AXTextField", secure: true).blocksUnapprovedInput(keyboardActivation: true))
            }
        }
        for shortcut in ["cmd+space", "ctrl+spacebar", "pagedown", "tab"] {
            XCTAssertNil(NativeGuardian.activationKey(.init(line: "press \(shortcut)", verb: "press", args: [.string(shortcut)])))
        }
        XCTAssertNil(NativeGuardian.activationKey(.init(line: "release space", verb: "release", args: [.string("space")])))
    }

    func testFeishuPlaceholderAndExactReadback() throws {
        let suffix = "\u{200B}\n\u{200B}\n\u{200B}"
        let hint = "Send to Alice"
        let empty = hint + "\n" + suffix
        let text = "Skydive 中文输入复测，无需回复。"
        var value = empty
        var active = true
        let target = AXSnapshotBuilder.feishuKeyboardTarget(
            text: text, current: { active }, read: { value },
            selection: { CFRange(location: 0, length: 0) }, placeholder: { hint }
        )
        XCTAssertTrue(target.useProcessUnicode)
        XCTAssertTrue(target.requiresReadback)
        let verify = try XCTUnwrap(target.verify)
        XCTAssertFalse(verify(), "Never acknowledge an unchanged placeholder")
        for damaged in ["SSkykyddiivvee.", text.replacingOccurrences(of: " ", with: ""), "\u{200B}\n" + text] {
            value = damaged + suffix
            XCTAssertFalse(verify())
        }
        value = text + suffix
        XCTAssertTrue(verify())
        active = false
        XCTAssertFalse(verify(), "The same text in another editor is not a receipt")
    }

    func testFeishuChecksSelectionAndPreservesDraft() throws {
        let suffix = "\u{200B}\n\u{200B}\n\u{200B}"
        let draft = "old 🪂"
        let text = "测试"
        var value = draft + suffix
        let target = AXSnapshotBuilder.feishuKeyboardTarget(
            text: text, current: { true }, read: { value },
            selection: { CFRange(location: draft.utf16.count, length: 0) }, placeholder: { nil }
        )
        let verify = try XCTUnwrap(target.verify)
        value = text + suffix
        XCTAssertFalse(verify(), "Existing content must not disappear")
        value = draft + text + suffix
        XCTAssertTrue(verify())
    }

    func testFeishuDeclinesUnverifiableEditsBeforePosting() {
        let empty = "hint\n\u{200B}\n\u{200B}\n\u{200B}"
        func check(_ text: String, before: String = empty, caret: Int = 0, changed: Bool = false) {
            var value = before
            let target = AXSnapshotBuilder.feishuKeyboardTarget(
                text: text, current: { true }, read: { value },
                selection: { CFRange(location: caret, length: 0) },
                placeholder: {
                    if changed { value = "user edit" }
                    return "hint"
                }
            )
            XCTAssertTrue(target.requiresReadback)
            XCTAssertNil(target.verify)
        }
        check("test", before: "hint")
        check("test", before: "user draft" + empty)
        check("test", caret: 1)
        check("test", changed: true)
        for text in ["", "a\nb", "a\r\nb", "a\tb"] { check(text) }
        var caret = 0
        let moved = AXSnapshotBuilder.feishuKeyboardTarget(
            text: "test", current: { true }, read: { empty },
            selection: { CFRange(location: caret, length: 0) },
            placeholder: { caret = 1; return "hint" }
        )
        XCTAssertNil(moved.verify)
    }

    func testProcessUnicodePreservesMixedTextAndStopsOnFocusChange() {
        let exec = executor()
        let gen = exec.currentCancellationGeneration()
        let text = "Skydive 中文输入复测，无需回复。"
        var chunks: [String] = []
        let delivery = exec.postUnicodeText(text, targetPID: 42, inputPID: 42, generation: gen,
                                           unicodeOnly: true, send: { event, pid in
            XCTAssertEqual(pid, 42)
            XCTAssertEqual(event.getIntegerValueField(.keyboardEventKeycode), Int64(CommandExecutor.unicodeInjectionVirtualKey))
            guard event.type == .keyDown else { return }
            var units = [UniChar](repeating: 0, count: 20)
            var count = 0
            event.keyboardGetUnicodeString(maxStringLength: 20, actualStringLength: &count, unicodeString: &units)
            chunks.append(String(decoding: units.prefix(count), as: UTF16.self))
        })
        XCTAssertEqual(delivery, .complete)
        XCTAssertEqual(chunks.count, 2)
        XCTAssertEqual(chunks.joined(), text)

        var events: [CGEventType] = []
        let interrupted = exec.postUnicodeText(text, targetPID: 42, inputPID: 42, generation: gen, unicodeOnly: true,
                                             validate: { events.isEmpty }, send: { event, _ in events.append(event.type) })
        XCTAssertEqual(events, [.keyDown, .keyUp])
        XCTAssertEqual(interrupted, .partial)
    }

    func testPrintableASCIICalculatorAndMixedCJKDeliverRealANSIKeyCodesAndFlags() throws {
        XCTAssertEqual(KeyboardLayout.shared.resolveStroke(" "), ResolvedKeyStroke(code: CGKeyCode(kVK_Space)))
        XCTAssertEqual(KeyboardLayout.shared.resolveStroke("\t"), ResolvedKeyStroke(code: CGKeyCode(kVK_Tab)))
        XCTAssertEqual(KeyboardLayout.shared.resolveStroke("\n"), ResolvedKeyStroke(code: CGKeyCode(kVK_Return)))

        // Every printable ASCII character (0x20..0x7E, all 95 chars) must resolve to a real non-0xFF hardware keycode.
        for codePoint in 0x20...0x7E {
            let scalar = try XCTUnwrap(UnicodeScalar(codePoint))
            let ch = Character(scalar)
            let resolved = try XCTUnwrap(KeyboardLayout.shared.resolveASCIIPrintable(ch), "Missing ASCII mapping for \(ch)")
            XCTAssertNotEqual(resolved.code, CommandExecutor.unicodeInjectionVirtualKey, "ASCII \(ch) must not fall back to 0xFF")
        }

        let exec = executor()
        let gen = exec.currentCancellationGeneration()

        // Calculator expression "18+18=\n" -> [1, 8, Shift+=, 1, 8, =, Return]
        var calcDowns: [(CGKeyCode, Bool)] = []
        let calcDelivery = exec.postUnicodeText("18+18=\n", targetPID: nil, inputPID: 42, generation: gen, send: { event, _ in
            if event.type == .keyDown {
                let code = CGKeyCode(event.getIntegerValueField(.keyboardEventKeycode))
                calcDowns.append((code, event.flags.contains(.maskShift)))
            }
        })
        XCTAssertEqual(calcDelivery, .complete)
        XCTAssertEqual(calcDowns.map(\.0), [
            CGKeyCode(kVK_ANSI_1),
            CGKeyCode(kVK_ANSI_8),
            CGKeyCode(kVK_ANSI_Equal),
            CGKeyCode(kVK_ANSI_1),
            CGKeyCode(kVK_ANSI_8),
            CGKeyCode(kVK_ANSI_Equal),
            CGKeyCode(kVK_Return),
        ])
        XCTAssertEqual(calcDowns.map(\.1), [false, false, true, false, false, false, false])

        // Multiplication "18*18=" and division "123/4="
        var mulDowns: [(CGKeyCode, Bool)] = []
        XCTAssertEqual(exec.postUnicodeText("18*18=", targetPID: nil, inputPID: 42, generation: gen, send: { event, _ in
            if event.type == .keyDown {
                mulDowns.append((CGKeyCode(event.getIntegerValueField(.keyboardEventKeycode)), event.flags.contains(.maskShift)))
            }
        }), .complete)
        XCTAssertEqual(mulDowns[2].0, CGKeyCode(kVK_ANSI_8))
        XCTAssertTrue(mulDowns[2].1)

        var divCodes: [CGKeyCode] = []
        XCTAssertEqual(exec.postUnicodeText("123/4=", targetPID: nil, inputPID: 42, generation: gen, send: { event, _ in
            if event.type == .keyDown {
                divCodes.append(CGKeyCode(event.getIntegerValueField(.keyboardEventKeycode)))
            }
        }), .complete)
        XCTAssertEqual(divCodes, [
            CGKeyCode(kVK_ANSI_1),
            CGKeyCode(kVK_ANSI_2),
            CGKeyCode(kVK_ANSI_3),
            CGKeyCode(kVK_ANSI_Slash),
            CGKeyCode(kVK_ANSI_4),
            CGKeyCode(kVK_ANSI_Equal),
        ])

        // Mixed CJK + space + ASCII ("黄润君 26"): CJK stays on 0xFF UTF-16 chunk, space & digits use real ANSI keycodes.
        var mixedCodes: [CGKeyCode] = []
        XCTAssertEqual(exec.postUnicodeText("黄润君 26", targetPID: nil, inputPID: 42, generation: gen, groupForIME: true, send: { event, _ in
            if event.type == .keyDown {
                mixedCodes.append(CGKeyCode(event.getIntegerValueField(.keyboardEventKeycode)))
            }
        }), .complete)
        XCTAssertEqual(mixedCodes, [
            CommandExecutor.unicodeInjectionVirtualKey,
            CGKeyCode(kVK_Space),
            CGKeyCode(kVK_ANSI_2),
            CGKeyCode(kVK_ANSI_6),
        ])

        // Calculator math operator normalization: ×/÷/− map to *//− ONLY for com.apple.calculator, preserved elsewhere.
        XCTAssertEqual(CommandExecutor.normalizeCalculatorOperators("18×18=", bundleID: "com.apple.calculator"), "18*18=")
        XCTAssertEqual(CommandExecutor.normalizeCalculatorOperators("123÷4=", bundleID: "com.apple.calculator"), "123/4=")
        XCTAssertEqual(CommandExecutor.normalizeCalculatorOperators("18×18= & 123÷4", bundleID: "com.apple.TextEdit"), "18×18= & 123÷4")
    }

    func testFeishuSingleLineKeyboardTargetUsesProcessUnicodeAndReadback() throws {
        XCTAssertTrue(AXSnapshotBuilder.isFeishuBundle("com.bytedance.macos.feishu"))
        XCTAssertTrue(AXSnapshotBuilder.isFeishuBundle("com.electron.lark"))
        XCTAssertFalse(AXSnapshotBuilder.isFeishuBundle("com.google.Chrome"))
        XCTAssertFalse(AXSnapshotBuilder.isFeishuBundle(nil))

        // Foreground AX value insertion must be bypassed for all Feishu/Lark fields so
        // non-ASCII single-line search inputs reach `feishuSingleLineKeyboardTarget`.
        XCTAssertFalse(CommandExecutor.shouldUseAXInsertForForegroundType(
            role: "AXTextField", webEditor: true, bundleID: "com.bytedance.macos.feishu"
        ))
        XCTAssertFalse(CommandExecutor.shouldUseAXInsertForForegroundType(
            role: "AXSearchField", webEditor: false, bundleID: "com.electron.lark"
        ))
        XCTAssertTrue(CommandExecutor.shouldUseAXInsertForForegroundType(
            role: "AXTextField", webEditor: false, bundleID: "com.google.Chrome"
        ))

        // 1. Placeholder-matching single-line search field (including placeholder-spanning selection):
        //    exact UTF-16 readback verification.
        let hint = "搜索（⌘K）"
        let query = "黄润君"
        var value: String? = hint
        var active = true
        let verifiedTarget = AXSnapshotBuilder.feishuSingleLineKeyboardTarget(
            text: query,
            current: { active },
            read: { value },
            selection: { CFRange(location: 0, length: hint.utf16.count) },
            placeholder: { hint }
        )
        XCTAssertTrue(verifiedTarget.useProcessUnicode)
        XCTAssertTrue(verifiedTarget.requiresReadback)
        XCTAssertFalse(verifiedTarget.allowUnverifiedProcessUnicode)
        let verify = try XCTUnwrap(verifiedTarget.verify)
        XCTAssertFalse(verify(), "Unchanged placeholder must not pass readback")
        value = "其他"
        XCTAssertFalse(verify())
        value = query
        XCTAssertTrue(verify())
        active = false
        XCTAssertFalse(verify(), "Lost focus must fail readback")

        // 2. Unreadable AXValue in Feishu search field still routes UTF-16 to Feishu PID,
        //    requiring visual verification via `effect_unknown`.
        let unreadable = AXSnapshotBuilder.feishuSingleLineKeyboardTarget(
            text: query,
            current: { true },
            read: { nil },
            selection: { nil },
            placeholder: { nil }
        )
        XCTAssertTrue(unreadable.useProcessUnicode)
        XCTAssertTrue(unreadable.requiresReadback)
        XCTAssertTrue(unreadable.allowUnverifiedProcessUnicode)
        XCTAssertNil(unreadable.verify)

        // 3. Newline submission in a single-line field skips literal-newline readback while
        //    still allowing direct PID UTF-16 + Return delivery.
        let submit = AXSnapshotBuilder.feishuSingleLineKeyboardTarget(
            text: "黄润君\n",
            current: { true },
            read: { "" },
            selection: { CFRange(location: 0, length: 0) },
            placeholder: { nil }
        )
        XCTAssertTrue(submit.useProcessUnicode)
        XCTAssertTrue(submit.requiresReadback)
        XCTAssertTrue(submit.allowUnverifiedProcessUnicode)
        XCTAssertNil(submit.verify)

        // 4. Empty text or unfocused editor is declined before posting.
        let empty = AXSnapshotBuilder.feishuSingleLineKeyboardTarget(
            text: "",
            current: { true },
            read: { "" },
            selection: { CFRange(location: 0, length: 0) },
            placeholder: { nil }
        )
        XCTAssertFalse(empty.allowUnverifiedProcessUnicode)
        XCTAssertNil(empty.verify)

        let unfocused = AXSnapshotBuilder.feishuSingleLineKeyboardTarget(
            text: query,
            current: { false },
            read: { "" },
            selection: { CFRange(location: 0, length: 0) },
            placeholder: { nil }
        )
        XCTAssertFalse(unfocused.allowUnverifiedProcessUnicode)
        XCTAssertNil(unfocused.verify)

        // 5. Malformed negative selection length on placeholder never normalizes into verified readback.
        let malformedSelection = AXSnapshotBuilder.feishuSingleLineKeyboardTarget(
            text: query,
            current: { true },
            read: { hint },
            selection: { CFRange(location: 0, length: -1) },
            placeholder: { hint }
        )
        XCTAssertTrue(malformedSelection.allowUnverifiedProcessUnicode)
        XCTAssertNil(malformedSelection.verify)

        // 6. `performType(..., skipAXInsert: true)` still runs element validation before skipping
        //    AX insert, so unknown or non-text elements never fabricate `.actionUnsupported`.
        let ax = AXSnapshotBuilder(privacyPolicy: PrivacyPolicy())
        let missing = ax.performType(tableId: "missing", index: 99, text: query, skipAXInsert: true)
        if case .failure(.actionUnsupported) = missing {
            XCTFail("skipAXInsert must not bypass element validation in performType")
        }
        XCTAssertNotNil(AXSnapshotBuilder.typeTargetError(role: "AXButton", canSetSelectedText: false))
    }
}
