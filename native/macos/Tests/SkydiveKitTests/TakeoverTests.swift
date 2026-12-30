import CoreGraphics
import Foundation
import XCTest
@testable import SkydiveKit

final class TakeoverTests: XCTestCase {
    func testPointerReturnRequiresAnUninterruptedDeliveryAndIsConsumedOnce() {
        let origin = CGPoint(x: -150, y: 13)
        let end = CGPoint(x: 850, y: 224)
        var pointer = SharedPointer.ReturnPosition()
        pointer.begin(at: origin)
        XCTAssertNil(pointer.take(current: end))
        pointer.begin(at: origin)
        pointer.sent(to: end)
        XCTAssertEqual(pointer.take(current: CGPoint(x: end.x + 0.5, y: end.y)), origin)
        XCTAssertNil(pointer.take(current: end))
        pointer.begin(at: origin)
        pointer.sent(to: end)
        XCTAssertNil(pointer.take(current: CGPoint(x: end.x + 3, y: end.y)))
        pointer.begin(at: origin)
        pointer.sent(to: end)
        pointer.cancel()
        pointer.sent(to: end)
        XCTAssertNil(pointer.take(current: end))
    }

    func testOldCursorReturnCannotConsumeANewerActionOrTurn() {
        var pointer = SharedPointer.ReturnPosition()
        pointer.begin(at: .zero)
        let target = CGPoint(x: 500, y: 150)
        pointer.sent(to: target)
        let old = pointer.revision
        pointer.deferReturn()
        XCTAssertNil(pointer.take(current: target, expected: old))
        let delayed = pointer.revision
        pointer.cancel()
        let start = CGPoint(x: 18, y: 220)
        pointer.begin(at: start)
        pointer.sent(to: target)
        XCTAssertNil(pointer.take(current: target, expected: delayed))
        XCTAssertEqual(pointer.take(current: target, expected: pointer.revision), start)
        XCTAssertNil(pointer.take(current: target))
    }

    func testTakeoverReleasesAtTheNewPointerWithoutMovingItBack() {
        let down = CGPoint(x: 300, y: 90)
        let live = CGPoint(x: 410, y: 330)
        var sent = [(CGEvent, pid_t?)]()
        let tracker = ModifierTracker(releasePermission: { true }) { sent.append(($0, $1)) }
        tracker.markMouseDown("left", at: down)
        tracker.markMouseDown("right", at: down, targetPID: 61)
        XCTAssertEqual(tracker.releaseIfPermitted(at: live).count, 2)
        XCTAssertTrue(tracker.releaseIfPermitted(at: live).isEmpty)
        XCTAssertEqual(sent.map { $0.0.type }, [.leftMouseUp, .rightMouseUp])
        XCTAssertEqual(sent.map { $0.0.location }, [live, down])
        XCTAssertEqual(sent.map { $0.1 }, [nil, 61])
    }

    func testBackgroundHoldCannotBuildAGlobalShortcut() {
        let hold = ComputerCommand(line: "hold cmd+tab", verb: "hold", args: [.string("cmd+tab")])
        XCTAssertEqual(ModePolicy.validate(mode: .background, command: hold), "background_mode_global_shortcut_denied")
        XCTAssertNil(ModePolicy.validate(mode: .drive, command: hold))
    }

    @MainActor
    func testVirtualFocusKeepsKeyOwnershipAndPassesRegisteredShortcuts() throws {
        final class Recorder: @unchecked Sendable { var keys: [UInt16] = []; var idle = 0; var approval = false }
        let recorder = Recorder()
        let tap = UserInputTap(secureInputChecker: { false })
        let launcher = try XCTUnwrap(HotKeySpec.launcher("Control+Option+S"))
        tap.isRegisteredShortcut = { $0 == launcher || $0 == .defaultStop }
        tap.routeEditorKey = { recorder.keys.append($0.code); return true }
        tap.onIdleEscape = { recorder.idle += 1 }
        tap.onGuardianInput = { recorder.approval = $0; return $0 }
        func passes(_ code: CGKeyCode, flags: CGEventFlags = [], up: Bool = false, repeated: Bool = false) throws -> Bool {
            let e = try XCTUnwrap(CGEvent(keyboardEventSource: nil, virtualKey: code, keyDown: !up))
            e.flags = flags
            e.setIntegerValueField(.keyboardEventAutorepeat, value: repeated ? 1 : 0)
            return tap.handlePhysicalInput(type: up ? .keyUp : .keyDown, event: e, activeTap: true) != nil
        }
        XCTAssertTrue(try passes(9))
        tap.setComposerCapturingText(true)
        XCTAssertTrue(try passes(9, repeated: true))
        XCTAssertTrue(try passes(9, up: true))
        XCTAssertTrue(try passes(1, flags: [.maskControl, .maskAlternate, .maskAlphaShift]))
        XCTAssertTrue(try passes(1, up: true))
        XCTAssertTrue(try passes(47, flags: [.maskCommand, .maskShift]))
        XCTAssertTrue(try passes(47, up: true))
        XCTAssertTrue(tap.isComposerCapturingText)
        XCTAssertTrue(recorder.keys.isEmpty)
        XCTAssertFalse(try passes(51))
        XCTAssertFalse(try passes(51, repeated: true))
        tap.setComposerCapturingText(false)
        XCTAssertFalse(try passes(51, repeated: true))
        tap.setComposerCapturingText(true)
        XCTAssertFalse(try passes(51, repeated: true))
        XCTAssertFalse(try passes(51, up: true))
        XCTAssertEqual(recorder.keys, [51, 51])
        tap.setMenuActive(true)
        XCTAssertTrue(try passes(48))
        XCTAssertFalse(recorder.approval)
        XCTAssertTrue(try passes(48, up: true))
        XCTAssertTrue(try passes(53))
        XCTAssertTrue(try passes(53, up: true))
        XCTAssertEqual(recorder.idle, 0)
        tap.setMenuActive(false)
        XCTAssertFalse(try passes(51))
        XCTAssertFalse(try passes(51, up: true))
        XCTAssertEqual(recorder.keys, [51, 51, 51])
    }

    func testSpeechPreservesOnlyTheLatestPhysicalRevisionAndRequiresANewerQuietFrame() {
        let tracker = ChannelQuietTracker(keyboardMs: 60, clickMs: 40)
        let gate = Takeover()
        let first = gate.begin(at: 100)
        gate.pauseForSpeech()
        _ = tracker.recordPhysicalInput(.leftMouseDown, nowMs: 120)
        let latest = gate.begin(at: 120)
        _ = tracker.recordPhysicalInput(.leftMouseUp, nowMs: 150)
        XCTAssertNil(gate.remaining(for: latest, tracker: tracker, now: 220))
        var meta: [String: JSONValue] = ["capture_monotonic_ms": .double(221)]
        gate.stamp(&meta, tracker: tracker)
        XCTAssertEqual(meta["resume_ready"], .bool(false))
        XCTAssertEqual(gate.resumeAfterSpeech(at: 240), latest)
        XCTAssertNil(gate.resumeAfterSpeech(at: 250))
        XCTAssertNil(gate.remaining(for: first, tracker: tracker, now: 250))
        XCTAssertEqual(gate.remaining(for: latest, tracker: tracker, now: 250), 0)
        gate.stamp(&meta, tracker: tracker)
        XCTAssertEqual(meta["resume_ready"], .bool(false))
        meta["capture_monotonic_ms"] = .double(241)
        gate.stamp(&meta, tracker: tracker)
        XCTAssertEqual(meta["resume_ready"], .bool(true))
        XCTAssertEqual(meta["interruption_revision"], .int(latest))
        gate.pauseForSpeech()
        gate.cancel()
        XCTAssertNil(gate.resumeAfterSpeech(at: 270))
        XCTAssertNil(gate.remaining(for: latest, tracker: tracker, now: 290))
    }

    func testGapRecoversOnlyMissingReleasesAndRequiresFreshFrame() {
        let tracker = ChannelQuietTracker(keyboardMs: 60, clickMs: 40)
        let gate = Takeover()
        _ = gate.begin(at: 100)
        _ = tracker.recordPhysicalInput(.keyDown, keyCode: 15, nowMs: 100)
        _ = tracker.recordPhysicalInput(.keyDown, keyCode: 9, nowMs: 101)
        _ = tracker.recordPhysicalInput(.leftMouseDown, nowMs: 102)
        _ = tracker.recordPhysicalInput(.flagsChanged, flags: .maskShift, nowMs: 103)
        tracker.reconcileAfterGap(nowMs: 200, keyDown: { $0 == 15 }, buttons: 1, flags: .maskShift)
        XCTAssertTrue(tracker.resumeAfter.isInfinite)
        _ = tracker.recordPhysicalInput(.keyUp, keyCode: 15, nowMs: 201)
        XCTAssertTrue(tracker.resumeAfter.isInfinite)
        tracker.reconcileAfterGap(nowMs: 202, keyDown: { _ in false }, buttons: 1, flags: [])
        XCTAssertTrue(tracker.resumeAfter.isInfinite)
        tracker.reconcileAfterGap(nowMs: 240, keyDown: { _ in false }, buttons: 0, flags: [])
        XCTAssertEqual(tracker.resumeAfter, 280)
        var frame: [String: JSONValue] = ["capture_monotonic_ms": .double(280)]
        gate.stamp(&frame, tracker: tracker)
        XCTAssertEqual(frame["resume_ready"], .bool(false))
        frame["capture_monotonic_ms"] = .double(281)
        gate.stamp(&frame, tracker: tracker)
        XCTAssertEqual(frame["resume_ready"], .bool(true))
    }

    func testNativeEscapeStopsWorkInLauncherMenuWithoutStealingMenuKeys() throws {
        final class Recorder: @unchecked Sendable {
            var interrupted = 0
            var killed = 0
        }
        for activeTap in [true, false] {
            for task in [true, false] {
                let events = Recorder()
                let tap = UserInputTap(secureInputChecker: { false })
                tap.escapeContextProvider = { (engaged: true, taskActive: task) }
                tap.setTTSSpeaking(!task)
                tap.setComposerCapturingText(true)
                tap.setMenuActive(true)
                tap.onSingleEscape = { events.interrupted += 1 }
                tap.onEscapeKillswitch = { events.killed += 1 }
                tap.onIdleEscape = { XCTFail("menu owns the Escape") }
                tap.onComposerEscape = { XCTFail("menu owns the Escape") }
                func escape(at time: UInt64, down: Bool = true, repeatKey: Bool = false) throws {
                    let event = try XCTUnwrap(CGEvent(keyboardEventSource: nil, virtualKey: 53, keyDown: down))
                    event.flags = []
                    event.timestamp = time
                    event.setIntegerValueField(.keyboardEventAutorepeat, value: repeatKey ? 1 : 0)
                    XCTAssertNotNil(tap.handlePhysicalInput(type: down ? .keyDown : .keyUp, event: event, activeTap: activeTap))
                }
                try escape(at: 10_000_000_000)
                XCTAssertEqual(events.interrupted, 1)
                tap.handleNativeEditorEscape(at: 10, playing: !task)
                try escape(at: 10_050_000_000, repeatKey: true)
                try escape(at: 10_100_000_000, down: false)
                XCTAssertEqual(events.killed, 0)
                try escape(at: 10_300_000_000)
                // Both callbacks can still see the task active before stop
                // propagation. The same second key must not start a new pair.
                tap.handleNativeEditorEscape(at: 10.3, playing: !task)
                XCTAssertEqual(events.interrupted, 1)
                XCTAssertEqual(events.killed, 1)
                XCTAssertTrue(tap.menuActive)
            }
        }
    }

    func testNativeEscapeInAnIdleMenuDoesNotInterruptOrDismissTheLauncher() throws {
        let tap = UserInputTap(secureInputChecker: { false })
        tap.setMenuActive(true)
        tap.escapeContextProvider = { (engaged: true, taskActive: false) }
        tap.onSingleEscape = { XCTFail("idle stop") }
        tap.onEscapeKillswitch = { XCTFail("single Escape") }
        tap.onIdleEscape = { XCTFail("menu owns the Escape") }
        tap.onComposerEscape = { XCTFail("menu owns the Escape") }
        let event = try XCTUnwrap(CGEvent(keyboardEventSource: nil, virtualKey: 53, keyDown: true))
        event.flags = []
        event.timestamp = 10_000_000_000
        XCTAssertNotNil(tap.handlePhysicalInput(type: .keyDown, event: event, activeTap: true))
        XCTAssertTrue(tap.menuActive)
    }

    func testNativeEscapeClosingMenuOnlyAcceptsAFreshPhysicalPress() throws {
        let event = try XCTUnwrap(CGEvent(keyboardEventSource: nil, virtualKey: 53, keyDown: true))
        event.flags = []
        event.timestamp = 10_000_000_000
        func escape() -> TimeInterval? {
            ComposerMenu.escapeClosingMenu(event, openedAt: .init(uptimeNanoseconds: 9_000_000_000))
        }
        XCTAssertEqual(escape(), 10)
        XCTAssertNil(ComposerMenu.escapeClosingMenu(event, openedAt: .init(uptimeNanoseconds: 11_000_000_000)))
        event.flags = [.maskCommand, .maskAlternate]
        XCTAssertNil(escape())
        event.flags = []
        event.setIntegerValueField(.keyboardEventAutorepeat, value: 1)
        XCTAssertNil(escape())
        event.setIntegerValueField(.keyboardEventAutorepeat, value: 0)
        event.setIntegerValueField(.keyboardEventKeycode, value: 48)
        XCTAssertNil(escape())
        event.setIntegerValueField(.keyboardEventKeycode, value: 53)
        event.setIntegerValueField(.eventSourceUserData, value: SkydiveProtocolConstants.syntheticEventMagic)
        XCTAssertNil(escape())
        event.setIntegerValueField(.eventSourceUserData, value: 0)
        event.type = .keyUp
        XCTAssertNil(escape())
    }

    func testNativeEscapeDuringMenuTrackingOnlyForwardsEachDownOnce() throws {
        let owner = ComposerMenu()
        var times: [TimeInterval] = []
        owner.onEscape = { times.append($0) }
        let event = try XCTUnwrap(CGEvent(keyboardEventSource: nil, virtualKey: 53, keyDown: true))
        event.flags = []
        event.timestamp = 1
        owner.menuWillOpen(owner.menu)
        owner.forwardMenuEscape(event)
        XCTAssertTrue(times.isEmpty)
        let now = DispatchTime.now().uptimeNanoseconds
        event.timestamp = now
        owner.forwardMenuEscape(event)
        owner.forwardMenuEscape(event)
        event.type = .keyUp
        event.timestamp = now + 20_000_000
        owner.forwardMenuEscape(event)
        XCTAssertEqual(times, [TimeInterval(now) / 1_000_000_000])
        event.type = .keyDown
        event.timestamp = now + 150_000_000
        owner.forwardMenuEscape(event)
        owner.menuDidClose(owner.menu)
        event.timestamp = now + 200_000_000
        owner.forwardMenuEscape(event)
        XCTAssertEqual(times.count, 2)
    }

    func testNativeEscapeFromMenuWithNoGlobalTapStopsOnlyActiveWorkOrSpeech() {
        final class Recorder: @unchecked Sendable { var interrupted = 0 }
        for task in [false, true] {
            let events = Recorder()
            let tap = UserInputTap(secureInputChecker: { false })
            tap.setMenuActive(true)
            tap.escapeContextProvider = { (engaged: true, taskActive: task) }
            tap.onSingleEscape = { events.interrupted += 1 }
            tap.onEscapeKillswitch = { XCTFail("duplicate interrupt") }
            tap.handleNativeEditorEscape(at: 10, playing: false)
            XCTAssertEqual(events.interrupted, task ? 1 : 0)
            tap.handleNativeEditorEscape(at: 11, playing: true)
            tap.handleNativeEditorEscape(at: 11, playing: true)
            XCTAssertEqual(events.interrupted, task ? 2 : 1)
        }
    }

    func testNativeEscapeAndGlobalTapCannotCountTheSamePressTwice() throws {
        final class Recorder: @unchecked Sendable { var interrupted = 0; var killed = 0 }
        for editorFirst in [true, false] {
            let events = Recorder()
            let tap = UserInputTap(secureInputChecker: { false })
            tap.setNativeEditorFocused(true)
            tap.escapeContextProvider = { (engaged: true, taskActive: true) }
            tap.onSingleEscape = { events.interrupted += 1 }
            tap.onEscapeKillswitch = { events.killed += 1 }
            let event = try XCTUnwrap(CGEvent(keyboardEventSource: nil, virtualKey: 53, keyDown: true))
            event.timestamp = 10_000_000_000
            event.flags = []
            if editorFirst { tap.handleNativeEditorEscape(at: 10, playing: false) }
            XCTAssertNotNil(tap.handlePhysicalInput(type: .keyDown, event: event, activeTap: false))
            if !editorFirst { tap.handleNativeEditorEscape(at: 10, playing: false) }
            XCTAssertEqual(events.interrupted, 1)
            XCTAssertEqual(events.killed, 0)
        }
        _ = ComposerEditor.key(53, flags: [], marked: true, repeated: true) { XCTFail("held Escape") }
        _ = ComposerEditor.key(53, flags: [.command, .option], marked: false, repeated: false) { XCTFail("system shortcut") }
    }

    func testNativeEscapeBelongsToTextInputButDoubleEscapeStillStops() throws {
        final class Recorder: @unchecked Sendable { var idle = 0; var stops = 0 }
        let events = Recorder()
        let tap = UserInputTap()
        tap.onIdleEscape = { events.idle += 1 }
        tap.onEscapeKillswitch = { events.stops += 1 }
        func escape(at time: UInt64) throws {
            let event = try XCTUnwrap(CGEvent(keyboardEventSource: nil, virtualKey: 53, keyDown: true))
            event.flags = []
            event.timestamp = time
            XCTAssertNotNil(tap.handleTapEvent(type: .keyDown, event: event))
        }
        tap.setNativeEditorFocused(true)
        try escape(at: 10_000_000_000)
        XCTAssertEqual(events.idle, 0)
        try escape(at: 10_400_000_000)
        XCTAssertEqual(events.stops, 1)
        tap.setNativeEditorFocused(false)
        try escape(at: 13_000_000_000)
        XCTAssertEqual(events.idle, 1)
    }

    func testSyntheticDragCannotMaskPhysicalMovementOrResetNudges() throws {
        final class Recorder: @unchecked Sendable { var scopes: [InputNackScope] = [] }
        let recorder = Recorder()
        let tap = UserInputTap()
        tap.setMode(.drive)
        tap.setDrivingTurn(true, initialCursor: .zero)
        tap.onScopedUserTakeover = { scope, _, _ in recorder.scopes.append(scope) }
        func movement(_ tag: Int64) throws -> CGEvent {
            let source = CGEventSource(stateID: .privateState)
            source?.userData = tag
            let event = try XCTUnwrap(CGEvent(mouseEventSource: source, mouseType: .mouseMoved,
                                              mouseCursorPosition: CGPoint(x: 150, y: 100), mouseButton: .left))
            event.setIntegerValueField(.eventSourceUserData, value: tag)
            XCTAssertEqual(event.getIntegerValueField(.eventSourceUserData), tag)
            tap.noteSyntheticCursor(CGPoint(x: event.location.x - 130, y: event.location.y))
            return event
        }
        let synthetic = try movement(SkydiveProtocolConstants.syntheticEventMagic)
        _ = tap.handleTapEvent(type: .mouseMoved, event: synthetic)
        XCTAssertTrue(recorder.scopes.isEmpty)
        let untagged = try movement(0)
        _ = tap.handleTapEvent(type: .mouseMoved, event: untagged)
        XCTAssertEqual(recorder.scopes, [.pointer])
        tap.noteSyntheticCursor(CGPoint(x: 20, y: 0))
        XCTAssertFalse(tap.evaluatePointerMove(at: CGPoint(x: 38, y: 0), now: 100))
        tap.noteSyntheticCursor(CGPoint(x: 22, y: 0))
        tap.setDrivingTurn(true, initialCursor: .zero)
        XCTAssertTrue(tap.evaluatePointerMove(at: CGPoint(x: 42, y: 0), now: 100.05))
    }

    func testZeroDelayStillRequiresReleaseAndFreshFrame() throws {
        let tracker = ChannelQuietTracker()
        let periods = tracker.currentPeriods()
        XCTAssertEqual(periods.pointerMs, 0)
        XCTAssertEqual(periods.keyboardMs, 0)
        XCTAssertEqual(periods.clickMs, 0)
        let gate = Takeover()
        let revision = gate.begin(at: 100)
        XCTAssertEqual(tracker.recordPhysicalInput(.leftMouseDown, nowMs: 100), .click)
        XCTAssertEqual(tracker.recordPhysicalInput(.leftMouseDragged, nowMs: 101), .click)
        XCTAssertEqual(tracker.recordPhysicalInput(.keyDown, keyCode: 7, nowMs: 102), .keyboard)
        XCTAssertEqual(tracker.recordPhysicalInput(.flagsChanged, flags: .maskShift, nowMs: 103), .keyboard)
        for action in InputChannel.allCases {
            XCTAssertFalse(tracker.isQuiet(for: action, nowMs: 110))
        }
        let retry = try XCTUnwrap(gate.remaining(for: revision, tracker: tracker, now: 110))
        XCTAssertTrue(retry.isFinite && retry > 0)
        var meta: [String: JSONValue] = ["capture_monotonic_ms": .double(110)]
        gate.stamp(&meta, tracker: tracker)
        XCTAssertEqual(meta["resume_ready"], .bool(false))
        XCTAssertNil(tracker.recordPhysicalInput(.leftMouseUp, nowMs: 120))
        XCTAssertNil(tracker.recordPhysicalInput(.keyUp, keyCode: 7, nowMs: 121))
        XCTAssertFalse(tracker.isQuiet(for: .click, nowMs: 125))
        XCTAssertEqual(tracker.recordPhysicalInput(.flagsChanged, flags: .maskAlphaShift, nowMs: 130), .keyboard)
        XCTAssertEqual(gate.remaining(for: revision, tracker: tracker, now: 130), 0)
        meta["capture_monotonic_ms"] = .double(130)
        gate.stamp(&meta, tracker: tracker)
        XCTAssertEqual(meta["resume_ready"], .bool(false))
        meta["capture_monotonic_ms"] = .double(131)
        gate.stamp(&meta, tracker: tracker)
        XCTAssertEqual(meta["resume_ready"], .bool(true))
        XCTAssertEqual(meta["interruption_revision"], .int(revision))
    }

    func testShorterSettingDoesNotShortenPendingWait() {
        let tracker = ChannelQuietTracker(pointerMs: 200, keyboardMs: 80, clickMs: 120)
        XCTAssertEqual(tracker.recordPhysicalInput(.mouseMoved, nowMs: 100), .pointer)
        tracker.updateQuietPeriods(pointerMs: 0)
        XCTAssertEqual(tracker.recordPhysicalInput(.mouseMoved, nowMs: 150), .pointer)
        XCTAssertEqual(tracker.remainingQuietMs(for: .click, nowMs: 200), 100)
        XCTAssertTrue(tracker.isQuiet(for: .pointer, nowMs: 200))
        XCTAssertEqual(tracker.recordPhysicalInput(.scrollWheel, nowMs: 220), .click)
        for action in InputChannel.allCases {
            XCTAssertEqual(tracker.remainingQuietMs(for: action, nowMs: 250), 90)
        }
        XCTAssertEqual(tracker.recordPhysicalInput(.keyDown, keyCode: 7, nowMs: 400), .keyboard)
        XCTAssertNil(tracker.recordPhysicalInput(.keyUp, keyCode: 7, nowMs: 600))
        XCTAssertEqual(tracker.remainingQuietMs(for: .keyboard, nowMs: 605), 75)
        XCTAssertEqual(tracker.remainingQuietMs(for: .click, nowMs: 605), 75)
        XCTAssertTrue(tracker.isQuiet(for: .pointer, nowMs: 605))
    }

    func testQuietAcrossChannelsRejectsStaleAndLateFrames() {
        let tracker = ChannelQuietTracker(pointerMs: 600, keyboardMs: 800, clickMs: 1_000)
        let gate = Takeover()
        tracker.recordHumanEvent(channel: .pointer, nowMs: 100)
        let first = gate.begin(at: 100)
        XCTAssertEqual(gate.remaining(for: first, tracker: tracker, now: 100), 600)
        tracker.recordHumanEvent(channel: .keyboard, nowMs: 300)
        tracker.recordHumanEvent(channel: .click, nowMs: 400)
        let latest = gate.begin(at: 400)
        XCTAssertNil(gate.remaining(for: first, tracker: tracker, now: 450))
        XCTAssertEqual(gate.remaining(for: latest, tracker: tracker, now: 450), 950)
        var meta: [String: JSONValue] = ["capture_monotonic_ms": .double(1400)]
        gate.stamp(&meta, tracker: tracker)
        XCTAssertEqual(meta["resume_ready"], .bool(false))
        meta["capture_monotonic_ms"] = .double(1401)
        gate.stamp(&meta, tracker: tracker)
        XCTAssertEqual(meta["resume_ready"], .bool(true))
        XCTAssertEqual(meta["interruption_revision"], .int(latest))
        gate.cancel()
        XCTAssertNil(gate.remaining(for: latest, tracker: tracker, now: 1500))
    }
}

extension TakeoverTests {
    func testLateScreenCannotUnlockSpeechOrClearNewerPrivacyFence() {
        var gate = VoicePrivacy()
        gate.suppress(at: 40)
        gate.suppress(at: 20)
        for image: [String: JSONValue] in [
            ["capture_monotonic_ms": .double(30)],
            ["capture_monotonic_ms": .double(41), "secure_input": .bool(true)],
            ["capture_monotonic_ms": .double(42), "tile_budget_tier": .string("inspect")],
        ] {
            gate.observe(image)
            XCTAssertTrue(gate.blocked)
        }
        gate.observe(["capture_monotonic_ms": .double(44)])
        XCTAssertFalse(gate.blocked)
    }

    func testLegacySectionChangesThePhysicalTargetBeforeDuplicateControlFrame() {
        let coordinator = SkydiveCoordinator(socketPath: "/tmp/offline", authToken: "fixture", shouldExitOnStop: false)
        func deliver(_ type: String, _ data: [String: JSONValue]) {
            coordinator.handleEnvelopeForTesting(WireEnvelope(type: type, id: "test", seq: 1, ts: 10, data: data))
        }
        deliver("session.created", [
            "mode": .string("background"),
            "target_bundle_id": .string("com.example.Target"),
            "capabilities": .object(["capture": .bool(false)]),
        ])
        let mode = JSONValue.object(["id": .string("mode"), "value": .string("guide")])
        deliver("settings.response", ["sections": .array([.object(["controls": .array([mode])])])])
        deliver("settings.response", ["mode": .string("guide")])
        XCTAssertNil(coordinator.currentCaptureSettingsForTesting().bundleID)
        XCTAssertEqual(coordinator.currentCaptureSettingsForTesting().mode, .guide)
    }
}
