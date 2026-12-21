import ApplicationServices
import Carbon
import XCTest
@testable import SkydiveKit

final class GuardianTests: XCTestCase {
    private let command = ComputerCommand(line: "press cmd+delete", verb: "press", args: [.string("cmd+delete")])
    private let element = AXUIElementCreateApplication(getpid())
    private let guardian = NativeGuardian()

    private func request(seconds: Double = 30, item: ComputerCommand? = nil) -> ConfirmRequestPayload {
        ConfirmRequestPayload(checkId: "check", frameGen: 2, command: item ?? command,
                              mode: .drive, inputCapturePID: 42, targetBundleId: "test.app",
                              confirmId: "confirm", cmdId: "c1", summary: "Move to Trash", countdownS: seconds)
    }

    private func payload(check: String? = "check", mode: SkydiveMode = .drive, frame: UInt64 = 2,
                         pid: pid_t = 42, bundle: String = "test.app",
                         commands: [ComputerCommand]? = nil, stream: Bool = false) -> ComputerCommandsPayload {
        ComputerCommandsPayload(cmdId: "c1", checkId: check, mode: mode, frameSeq: 10,
                                frameGen: frame, inputCapturePID: pid, targetBundleId: bundle, cmds: commands ?? [command],
                                streamUpdates: stream ? [.init(op: .begin, commandId: "x", commandType: "type")] : nil)
    }

    private func target(label: String = "List", secure: Bool = false, front: pid_t = 42,
                        selected: [AXUIElement] = []) -> NativeGuardian.Target {
        .init(frontPID: front, pid: 42, role: "AXList", label: label,
              element: element, selected: selected, secure: secure)
    }

    private func approve() {
        XCTAssertTrue(guardian.stage(request(), target: target(), revision: 8, now: 0))
        XCTAssertTrue(guardian.didShow("confirm"))
        XCTAssertEqual(guardian.resolve(tab: true, now: 10)?.approved, true)
    }

    func testApprovalRequiresVisiblePromptLiveTargetAndDeadline() {
        XCTAssertFalse(guardian.stage(request(), target: target(secure: true), revision: 8))
        XCTAssertFalse(guardian.stage(request(), target: target(front: 43), revision: 8))
        XCTAssertFalse(guardian.stage(request(seconds: 60), target: target(), revision: 8))
        XCTAssertFalse(guardian.stage(request(item: .init(line: "double 1 2", verb: "double")), target: target(), revision: 8))
        XCTAssertTrue(guardian.stage(request(), target: target(), revision: 8, now: 0))
        XCTAssertFalse(guardian.didShow("wrong-id"))
        XCTAssertEqual(guardian.resolve(tab: true, now: 10)?.approved, false)
        XCTAssertNil(guardian.claim(payload(), now: 12))
        XCTAssertTrue(guardian.stage(request(), target: target(), revision: 8, now: 0))
        XCTAssertTrue(guardian.didShow("confirm"))
        XCTAssertEqual(guardian.resolve(tab: true, now: 30_000)?.approved, false)
        XCTAssertNil(guardian.claim(payload(), now: 30_001))
        approve()
        XCTAssertNil(guardian.claim(payload(), now: 30_000))
    }

    func testWrongPayloadBurnsApprovalIncludingBatchOrStream() {
        let other = ComputerCommand(line: "press return", verb: "press", args: [.string("return")])
        for invalid in [payload(check: nil), payload(check: "old"), payload(mode: .background), payload(frame: 3),
                        payload(pid: 43), payload(bundle: "other.app"), payload(commands: [other]),
                        payload(commands: [command, command]), payload(stream: true)] {
            approve()
            XCTAssertNil(guardian.claim(invalid, now: 15))
            XCTAssertNil(guardian.claim(payload(), now: 16))
        }
    }

    func testSingleUseAndRevalidationAfterDispatchWait() throws {
        approve()
        let permit = try XCTUnwrap(guardian.claim(payload(), now: 20))
        XCTAssertNil(guardian.claim(payload(), now: 21))
        XCTAssertTrue(guardian.isCurrent(permit, target: target(), revision: 8, frame: 2, now: 22))
        for changed in [target(secure: true), target(front: 12), target(label: "Changed"), target(selected: [element])] {
            XCTAssertFalse(guardian.isCurrent(permit, target: changed, revision: 8, frame: 2, now: 22))
        }
        XCTAssertFalse(guardian.isCurrent(permit, target: nil, revision: 8, frame: 2, now: 22))
        XCTAssertFalse(guardian.isCurrent(permit, target: target(), revision: 9, frame: 2, now: 22))
        XCTAssertFalse(guardian.isCurrent(permit, target: target(), revision: 8, frame: 3, now: 22))
        XCTAssertFalse(guardian.isCurrent(permit, target: target(), revision: 8, frame: 2, now: 30_000))
        XCTAssertNil(guardian.resolve(tab: false))
        XCTAssertFalse(guardian.isCurrent(permit, target: target(), revision: 8, frame: 2, now: 25))
    }

    func testCancellationInvalidatesPendingAndGrantedChecks() {
        XCTAssertTrue(guardian.stage(request(), target: target(), revision: 8, now: 0))
        XCTAssertTrue(guardian.didShow("confirm"))
        XCTAssertNil(guardian.resolve(tab: false, checkID: "older"))
        XCTAssertEqual(guardian.resolve(tab: false, id: "confirm")?.approved, false)
        XCTAssertNil(guardian.resolve(tab: true, now: 20))
        XCTAssertNil(guardian.claim(payload(), now: 21))
        approve()
        XCTAssertNil(guardian.resolve(tab: false, checkID: "check"))
        XCTAssertNil(guardian.claim(payload(), now: 21))
    }

    func testSoftwareGeneratedTabIsNeverAnApproval() throws {
        let event = try XCTUnwrap(CGEvent(keyboardEventSource: nil, virtualKey: CGKeyCode(kVK_Tab), keyDown: true))
        func accepted(_ type: UInt32? = 3, active: Bool = true, capturing: Bool = false, secure: Bool = false) -> Bool {
            NativeGuardian.isPhysicalTab(event, active: active, capturing: capturing, secure: secure, hidType: type)
        }
        event.flags = []
        XCTAssertFalse(accepted(nil))
        XCTAssertFalse(accepted(0))
        event.setIntegerValueField(.eventSourceUnixProcessID, value: Int64(getpid()))
        XCTAssertFalse(accepted())
        event.setIntegerValueField(.eventSourceUnixProcessID, value: 0)
        event.setIntegerValueField(.eventSourceUserData, value: SkydiveProtocolConstants.syntheticEventMagic)
        XCTAssertFalse(accepted())
        event.setIntegerValueField(.eventSourceUserData, value: 0)
        XCTAssertFalse(accepted(active: false))
        XCTAssertFalse(accepted(capturing: true))
        XCTAssertFalse(accepted(secure: true))
        event.flags = [.maskShift]
        XCTAssertFalse(accepted())
        event.flags = []
        event.setIntegerValueField(.keyboardEventAutorepeat, value: 1)
        XCTAssertFalse(accepted())
    }

    func testLegacyCommandsCannotSkipLocalClassification() {
        for word in ["Pay", "Place order", "结账", "购买", "删除", "Ｐａｙ", "de\u{200D}lete"] {
            XCTAssertTrue(NativeGuardian.isSensitive(word))
        }
        XCTAssertFalse(NativeGuardian.isSensitive("repayment schedule"))
        func requires(_ combo: String, app: String? = nil, held: [String] = []) -> Bool {
            NativeGuardian.requiresApproval(.init(line: "press \(combo)", verb: "press", args: [.string(combo)]),
                                            bundle: app, held: held)
        }
        XCTAssertTrue(requires("cmd+del"))
        XCTAssertTrue(requires("backspace", held: ["command"]))
        XCTAssertTrue(requires("delete", app: "com.apple.finder"))
        XCTAssertFalse(requires("delete", app: "com.apple.TextEdit"))
    }

    func testLiveTypingRejectsEvenSafePrefixBeforeSensitiveSuffixOrSecureFocus() {
        let policy = PrivacyPolicy()
        let fence = DisplayFrameFence()
        _ = fence.recordFrame(displayID: 1, displayRect: CGRect(x: 0, y: 0, width: 500, height: 500),
                              frameWidth: 500, frameHeight: 500, scale: 1)
        final class Recorder: @unchecked Sendable {
            let lock = NSLock()
            var typed = ""
            var secure = false
        }
        let recorder = Recorder()
        let executor = CommandExecutor(
            privacyPolicy: policy, frameFence: fence, axBuilder: AXSnapshotBuilder(privacyPolicy: policy),
            modifierTracker: ModifierTracker(), inputTap: UserInputTap(),
            frontmostBundleIDProvider: { "test.app" }, frontmostPIDProvider: { 42 },
            secureInputChecker: { false },
            liveTypingSink: { chunk, _ in recorder.lock.withLock { recorder.typed += chunk } },
            backgroundSecureFieldChecker: { _ in recorder.lock.withLock { recorder.secure } }
        )
        func apply(_ op: StreamCommandOp, _ chunk: String? = nil) -> Bool {
            executor.execute(payload: .init(cmdId: "cmd", mode: .drive, frameSeq: 1, frameGen: 1,
                                            streamUpdates: [.init(op: op, commandId: "typing", commandType: "type",
                                                                  append: chunk)])).ok
        }
        XCTAssertTrue(apply(.begin))
        XCTAssertFalse(apply(.delta, "pa"))
        XCTAssertFalse(apply(.delta, "y"))
        XCTAssertNil(executor.currentActiveTypingID())
        XCTAssertTrue(apply(.begin))
        recorder.lock.withLock { recorder.secure = true }
        XCTAssertFalse(apply(.delta, "secret"))
        XCTAssertEqual(recorder.lock.withLock { recorder.typed }, "")
    }
}
