import Carbon
import XCTest
@testable import SkydiveKit

final class LauncherGestureTests: XCTestCase {
    @MainActor
    func testCarbonConflictKeepsOldShortcutAndDeliversOnePress() throws {
        guard ProcessInfo.processInfo.environment["SKYDIVE_TEST_HOT_KEYS"] == "1" else {
            throw XCTSkip("Requires an isolated macOS desktop")
        }
        // Use two temporary, non-default combinations. Send only local Carbon
        // events to this process. No hardware key or desktop injection is used.
        let original = try XCTUnwrap(HotKeySpec.launcher("Control+Option+Shift+Command+F10"))
        let replacement = try XCTUnwrap(HotKeySpec.launcher("Control+Option+Shift+Command+F11"))
        let signature: OSType = 0x4c415531
        let launcher = HotKeyManager(signature: signature)
        let other = HotKeyManager(signature: 0x4c415532)
        defer { other.unregister(); launcher.unregister() }
        guard launcher.register(spec: original), other.register(spec: replacement) else {
            throw XCTSkip("Test combinations unavailable")
        }
        XCTAssertFalse(launcher.register(spec: replacement))
        XCTAssertNotEqual(launcher.lastError, noErr)
        XCTAssertEqual(launcher.current, original)
        XCTAssertFalse(other.register(spec: original))

        final class Counter: @unchecked Sendable {
            private let lock = NSLock()
            private var count = 0
            func record() { lock.withLock { count += 1 } }
            var value: Int { lock.withLock { count } }
        }
        let presses = Counter()
        launcher.onPressed = { presses.record() }
        func send(_ kind: Int, id: UInt32) throws {
            var ref: EventRef?
            XCTAssertEqual(CreateEvent(nil, OSType(kEventClassKeyboard), UInt32(kind),
                GetCurrentEventTime(), 0, &ref), noErr)
            let event = try XCTUnwrap(ref)
            defer { ReleaseEvent(event) }
            var key = EventHotKeyID(signature: signature, id: id)
            XCTAssertEqual(SetEventParameter(event, EventParamName(kEventParamDirectObject),
                EventParamType(typeEventHotKeyID), MemoryLayout<EventHotKeyID>.size, &key), noErr)
            XCTAssertEqual(SendEventToEventTarget(event, GetApplicationEventTarget()), noErr)
        }
        try send(kEventHotKeyPressed, id: 1)
        try send(kEventHotKeyPressed, id: 1)
        try send(kEventHotKeyReleased, id: 1)
        XCTAssertEqual(presses.value, 1)
        other.unregister()
        XCTAssertTrue(launcher.register(spec: replacement))
        XCTAssertTrue(other.register(spec: original))
        try send(kEventHotKeyPressed, id: 2)
        try send(kEventHotKeyReleased, id: 2)
        XCTAssertEqual(presses.value, 2)
        let systemKeys = try XCTUnwrap(HotKeySpec.enabledSystemShortcuts())
        if let systemKey = systemKeys.first(where: { $0.carbonModifiers != 0 }) {
            XCTAssertFalse(launcher.register(spec: systemKey))
            XCTAssertEqual(launcher.lastError, OSStatus(eventHotKeyExistsErr))
            XCTAssertEqual(launcher.current, replacement)
        }
    }

    func testFinalAfterReleaseWinsOnceAndDoesNotCrossStopOrAnotherGesture() {
        var held = HeldDictation(untilRelease: true)
        held.appendFinal("Open")
        held.waitForFinal(generation: 8)
        XCTAssertNil(held.resolve(generation: 7, partial: "earlier", commit: true))
        held.appendFinal("Calendar")
        XCTAssertEqual(held.resolve(generation: 8, partial: "", commit: true), "Open Calendar")
        XCTAssertNil(held.resolve(generation: 8, partial: "stale", commit: true))
        held.waitForFinal(generation: 9)
        XCTAssertNil(held.resolve(generation: 9, partial: "private", commit: false))
        XCTAssertNil(held.resolve(generation: 9, partial: "late", commit: true))
        held.waitForFinal(generation: 10)
        XCTAssertNil(held.resolve(generation: 10, partial: "Unfinished", commit: true))
    }

    func testNativeSpeechCommitsAllHeldSegmentsOnlyOnceAndDropsCancelledText() {
        var press = HeldDictation(untilRelease: true)
        press.appendFinal("Open")
        press.appendFinal("the calendar")
        XCTAssertEqual(press.finish(commit: true), "Open the calendar")
        XCTAssertNil(press.finish(commit: true))
        press.appendFinal("Private")
        XCTAssertNil(press.finish(commit: false))
        XCTAssertNil(press.finish(commit: true))
        var live = HeldDictation()
        live.appendFinal("Open")
        XCTAssertTrue(live.hasBufferedWords)
        live.waitForFinal(generation: 11)
        XCTAssertEqual(live.resolve(generation: 11, partial: "", commit: true), "Open")
        XCTAssertNil(live.finish(commit: true))
    }

    func testStopShortcutUsesCommandShiftPeriod() {
        XCTAssertEqual(HotKeySpec.parse("Cmd+Shift+."), .defaultStop)
        XCTAssertEqual(HotKeySpec.parse("Command+Shift+Period"), .defaultStop)
        XCTAssertEqual(HotKeySpec.defaultStop.keyCode, 47)
        XCTAssertEqual(HotKeySpec.defaultStop.carbonModifiers, 0x300)
        XCTAssertNil(HotKeySpec.parse("Command+Shift"))
        XCTAssertNotEqual(HotKeySpec.parse("Cmd+Period"), .defaultStop)
    }

    func testLauncherCannotClaimTheStopKeyWhileIdle() {
        XCTAssertNil(HotKeySpec.launcher("Cmd+Shift+."))
        XCTAssertNil(HotKeySpec.launcher("shift+command+period"))
        XCTAssertNil(HotKeySpec.launcher("space"))
        XCTAssertEqual(HotKeySpec.launcher("option+space"), .defaultLauncher)
        XCTAssertNotNil(HotKeySpec.launcher("Control+Period"))
    }

    func testPressFiresOnceAndReleaseOnlyRearms() {
        var key = HotKeyRegistration(spec: .defaultLauncher, signature: 1, id: 7)
        XCTAssertEqual(key.receive(signature: 1, id: 7, down: false), .consumed)
        XCTAssertEqual(key.receive(signature: 1, id: 7, down: true), .trigger)
        for _ in 0..<30 {
            XCTAssertEqual(key.receive(signature: 1, id: 7, down: true), .consumed)
        }
        XCTAssertEqual(key.receive(signature: 1, id: 7, down: false), .consumed)
        XCTAssertEqual(key.receive(signature: 1, id: 7, down: true), .trigger)
    }

    func testStopAndLauncherIgnoreEachOtherAndStaleReleases() {
        let launch: UInt32 = 0x534B4456
        let stop: UInt32 = 0x534B5354
        var launcher = HotKeyRegistration(spec: .defaultLauncher, signature: launch, id: 1)
        var emergency = HotKeyRegistration(spec: .defaultStop, signature: stop, id: 1)
        XCTAssertEqual(launcher.receive(signature: stop, id: 1, down: true), .unhandled)
        XCTAssertEqual(emergency.receive(signature: stop, id: 1, down: true), .trigger)
        XCTAssertEqual(launcher.receive(signature: launch, id: 1, down: true), .trigger)
        XCTAssertEqual(emergency.receive(signature: launch, id: 1, down: false), .unhandled)
        XCTAssertEqual(emergency.receive(signature: stop, id: 1, down: true), .consumed)
        launcher = HotKeyRegistration(spec: .defaultLauncher, signature: launch, id: 2)
        XCTAssertEqual(launcher.receive(signature: launch, id: 2, down: true), .trigger)
        XCTAssertEqual(launcher.receive(signature: launch, id: 1, down: false), .unhandled)
        XCTAssertEqual(launcher.receive(signature: launch, id: 2, down: true), .consumed)
    }

    func testColdLaunchCoalescesPressesUntilReadyAndNeverReplaysTwice() {
        var delivery = ShortcutDelivery()
        guard case .launch = delivery.press() else { return XCTFail("Expected a cold launch") }
        XCTAssertEqual(delivery.press(), .none)
        delivery.disconnected()
        XCTAssertEqual(delivery.press(), .none)
        XCTAssertEqual(delivery.clientReady(), .deliver(.show))
        XCTAssertNil(delivery.pending)
        XCTAssertEqual(delivery.clientReady(), .none)
        XCTAssertEqual(delivery.press(), .deliver(.toggle))
        XCTAssertEqual(delivery.press(), .deliver(.toggle))
    }

    func testHostShowsBeforeHelperIsReady() {
        checkColdLaunch(hostFirst: true)
    }

    func testHelperIsReadyBeforeHostShows() {
        checkColdLaunch(hostFirst: false)
    }

    private func checkColdLaunch(hostFirst: Bool) {
        var delivery = ShortcutDelivery()
        var visible = false
        var voiceStarts = 0
        func receive(_ effect: ShortcutDelivery.Effect) {
            guard case .deliver(let intent) = effect,
                  let next = intent.nextVisibility(currentlyVisible: visible) else { return }
            let input = LauncherInput.resolve(saved: "voice", hasDraft: false, canRecord: !visible)
            visible = next
            if next && input.requestsVoice { voiceStarts += 1 }
        }

        guard case .launch = delivery.press() else { return XCTFail("Expected a cold launch") }
        XCTAssertEqual(delivery.press(), .none)
        if hostFirst { visible = true }
        receive(delivery.clientReady())
        XCTAssertTrue(visible)
        if !hostFirst { visible = true }
        receive(delivery.clientReady())
        XCTAssertTrue(visible)
        XCTAssertEqual(voiceStarts, hostFirst ? 0 : 1)
        XCTAssertNil(LauncherShortcutIntent.show.nextVisibility(currentlyVisible: true))

        // A new physical press after handoff must still toggle the visible launcher.
        receive(delivery.press())
        XCTAssertFalse(visible)
        XCTAssertEqual(voiceStarts, hostFirst ? 0 : 1)
    }

    func testLateTimeoutCannotConsumeAnotherLaunchOrReplayARetiredShortcut() {
        var delivery = ShortcutDelivery()
        XCTAssertEqual(ShortcutDelivery.timeout, 10)
        guard case .launch(let first) = delivery.press() else { return XCTFail("Missing first launch") }
        delivery.expire(first)
        XCTAssertEqual(delivery.clientReady(), .none)
        delivery.disconnected()
        guard case .launch(let second) = delivery.press() else { return XCTFail("Missing second launch") }
        delivery.expire(first)
        XCTAssertEqual(delivery.pending, second)
        XCTAssertEqual(delivery.clientReady(), .deliver(.show))
        delivery.disconnected()
        _ = delivery.press()
        delivery.cancelPending()
        XCTAssertEqual(delivery.clientReady(), .none)
    }

    func testReconnectStopsAfterThreeDelays() {
        var reconnect = ShortcutReconnect()
        XCTAssertEqual(reconnect.nextDelay(), 1)
        XCTAssertEqual(reconnect.nextDelay(), 3)
        XCTAssertEqual(reconnect.nextDelay(), 10)
        XCTAssertNil(reconnect.nextDelay())
        XCTAssertNil(reconnect.nextDelay())
    }
}
