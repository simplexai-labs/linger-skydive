import ApplicationServices
import XCTest
@testable import SkydiveKit

final class BackgroundFocusTests: XCTestCase {
    private typealias Identity = AXSnapshotBuilder.FocusIdentity<String>

    private func target(_ name: String = "name", window: String? = "form",
                        role: String = "AXTextField", secure: Bool = false) -> Identity {
        Identity(pid: 42, element: "input", window: window, role: role, identifier: name, secure: secure)
    }

    func testReusedHandleDoesNotSurviveFieldWindowOrSecurityChanges() {
        let start = target()
        XCTAssertTrue(start.matches(target(), equal: ==))
        XCTAssertFalse(start.matches(nil, equal: ==))
        XCTAssertFalse(start.matches(target("company"), equal: ==))
        XCTAssertFalse(start.matches(target(window: "other"), equal: ==))
        XCTAssertFalse(start.matches(target(window: nil), equal: ==))
        XCTAssertFalse(start.matches(target(role: "AXButton"), equal: ==))
        XCTAssertFalse(start.matches(target(secure: true), equal: ==))
    }

    func testSpeechFocusBindsWindowAndControlToOneUtterance() throws {
        let payload = ComputerCommandsPayload(cmdId: "speech", mode: .drive, frameSeq: 2, frameGen: 2,
            inputCapturePID: 42, inputSpeechSeq: 17)
        let decoded = try JSONDecoder().decode(ComputerCommandsPayload.self, from: JSONEncoder().encode(payload))
        let sequence = try XCTUnwrap(decoded.inputSpeechSeq)
        let start = SpeechFocus(sequence: sequence, target: target())
        XCTAssertTrue(start.matches(sequence: 17, live: target(), equal: ==))
        XCTAssertFalse(start.matches(sequence: 18, live: target(), equal: ==))
        XCTAssertFalse(start.matches(sequence: 17, live: target(window: "other"), equal: ==))
        XCTAssertFalse(start.matches(sequence: 17, live: target("replacement"), equal: ==))
        XCTAssertFalse(start.matches(sequence: 17, live: target(secure: true), equal: ==))
        XCTAssertFalse(start.matches(sequence: 17, live: nil, equal: ==))
        let noWindow = SpeechFocus(sequence: sequence, target: target(window: nil))
        XCTAssertFalse(noWindow.matches(sequence: 17, live: target(window: nil), equal: ==))
    }

    func testOnlyExplicitCurrentPlanCanWriteWhenTheAppHasNoLiveFocus() {
        func allows(_ table: String = "t1", plan: String? = "t1", window: CGWindowID? = 101,
                    live: CGWindowID? = 101, focused: Bool? = nil) -> Bool {
            AXSnapshotBuilder.permitsExplicitEditor(table: table, planning: plan, window: window,
                                                    liveWindow: live, matchesFocus: focused)
        }
        XCTAssertTrue(allows())
        XCTAssertFalse(allows("t0"))
        XCTAssertFalse(allows(plan: nil))
        XCTAssertFalse(allows("latest", plan: "latest"))
        XCTAssertFalse(allows(live: 102))
        XCTAssertFalse(allows(window: nil, live: nil))
        XCTAssertFalse(allows(focused: false))
    }

    // The local handle is just an opaque token. These branches must never
    // request a value, change focus or send input to an actual application.
    private func focus(_ role: String, current: @escaping () -> Bool) -> AXSnapshotBuilder.FocusedControl {
        let token = AXUIElementCreateApplication(ProcessInfo.processInfo.processIdentifier)
        return .init(target: .init(pid: 42, element: token, window: nil, role: role,
                                   identifier: "original", secure: false), current: current)
    }

    func testMissingAndNonEditableFocusCannotFallBackToAnotherField() {
        let builder = AXSnapshotBuilder(privacyPolicy: PrivacyPolicy())
        XCTAssertEqual(builder.performAXTypeFocused(focus: nil, text: "abc", canAct: { true }),
                       .failed(.staleTarget("missing_focus")))
        XCTAssertEqual(builder.performAXKeyCombo(focus: nil, combo: "cmd+a", canAct: { true }),
                       .failed(.staleTarget("missing_focus")))
        let button = focus("AXButton") { true }
        XCTAssertEqual(builder.performAXTypeFocused(focus: button, text: "abc", canAct: { true }), .unsupported)
        XCTAssertEqual(builder.performAXKeyCombo(focus: button, combo: "cmd+a", canAct: { true }), .unsupported)
        XCTAssertNil(builder.keyboardTarget(pid: 42, text: "abc", tableId: nil, index: nil, focus: button))
        let moved = focus("AXTextArea") { false }
        XCTAssertEqual(builder.performAXKeyCombo(focus: moved, combo: "return", canAct: { true }),
                       .failed(.staleTarget("focus_changed")))
        XCTAssertNil(builder.keyboardTarget(pid: 42, text: "abc", tableId: nil, index: nil, focus: moved))
    }

    func testTypingStopsBeforeSecondCharacterWhenFocusMovesWithinTheSameProcess() throws {
        let policy = PrivacyPolicy()
        let builder = AXSnapshotBuilder(privacyPolicy: policy)
        let executor = CommandExecutor(
            privacyPolicy: policy, frameFence: DisplayFrameFence(), axBuilder: builder,
            modifierTracker: ModifierTracker(), inputTap: UserInputTap(), frontmostBundleIDProvider: { "fixture" },
            frontmostPIDProvider: { 7 }, secureInputChecker: { false }, liveTypingSink: { _, _ in },
            backgroundSecureFieldChecker: { _ in false }
        )
        let start = target()
        var live = start
        let control = focus("AXTextArea") { start.matches(live, equal: ==) }
        let editor = try XCTUnwrap(builder.keyboardTarget(pid: 42, text: "汉字", tableId: nil, index: nil, focus: control))
        var events: [CGEventType] = []
        let delivery = executor.postUnicodeText(
            "汉字", targetPID: 42, inputPID: 42, generation: executor.currentCancellationGeneration(),
            validate: editor.current,
            send: { event, pid in
                XCTAssertEqual(pid, 42)
                events.append(event.type)
                live = self.target("company")
            }
        )
        XCTAssertEqual(events, [.keyDown, .keyUp])
        XCTAssertEqual(delivery, .partial)
        XCTAssertEqual(delivery.failure(beforeStart: .init(ok: false, error: "stale_context"))?.code, .effectUnknown)
    }
}
