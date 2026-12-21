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
        XCTAssertTrue(guardian.stage(request(), evidence: .init(target()), revision: 8, now: 0))
        XCTAssertTrue(guardian.didShow("confirm"))
        guard let reservation = guardian.beginTab() else { return XCTFail("visible Tab was ignored") }
        XCTAssertEqual(guardian.finishTab(reservation, live: .init(target()), revision: 8, frame: 2, now: 10)?.approved, true)
    }

    func testApprovalRequiresVisiblePromptLiveTargetAndDeadline() {
        XCTAssertFalse(guardian.stage(request(), evidence: .init(target(secure: true)), revision: 8))
        XCTAssertFalse(guardian.stage(request(), evidence: .init(target(front: 43)), revision: 8))
        XCTAssertFalse(guardian.stage(request(seconds: 60), evidence: .init(target()), revision: 8))
        XCTAssertFalse(guardian.stage(request(item: .init(line: "double 1 2", verb: "double")), evidence: .init(target()), revision: 8))
        XCTAssertTrue(guardian.stage(request(), evidence: .init(target()), revision: 8, now: 0))
        XCTAssertFalse(guardian.didShow("wrong-id"))
        XCTAssertNil(guardian.beginTab())
        XCTAssertEqual(guardian.cancel()?.approved, false)
        XCTAssertNil(guardian.claim(payload(), now: 12))
        XCTAssertTrue(guardian.stage(request(), evidence: .init(target()), revision: 8, now: 0))
        XCTAssertTrue(guardian.didShow("confirm"))
        guard let reservation = guardian.beginTab() else { return XCTFail("missing Tab") }
        XCTAssertEqual(guardian.finishTab(reservation, live: .init(target()), revision: 8, frame: 2, now: 30_000)?.approved, false)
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
        XCTAssertTrue(guardian.isCurrent(permit, live: .init(target()), revision: 8, frame: 2, now: 22))
        for changed in [target(secure: true), target(front: 12), target(label: "Changed"), target(selected: [element])] {
            XCTAssertFalse(guardian.isCurrent(permit, live: .init(changed), revision: 8, frame: 2, now: 22))
        }
        XCTAssertFalse(guardian.isCurrent(permit, live: nil, revision: 8, frame: 2, now: 22))
        XCTAssertFalse(guardian.isCurrent(permit, live: .init(target()), revision: 9, frame: 2, now: 22))
        XCTAssertFalse(guardian.isCurrent(permit, live: .init(target()), revision: 8, frame: 3, now: 22))
        XCTAssertFalse(guardian.isCurrent(permit, live: .init(target()), revision: 8, frame: 2, now: 30_000))
        XCTAssertNil(guardian.cancel())
        XCTAssertFalse(guardian.isCurrent(permit, live: .init(target()), revision: 8, frame: 2, now: 25))
    }

    func testCancellationInvalidatesPendingAndGrantedChecks() {
        XCTAssertTrue(guardian.stage(request(), evidence: .init(target()), revision: 8, now: 0))
        XCTAssertTrue(guardian.didShow("confirm"))
        XCTAssertNil(guardian.cancel(checkID: "older"))
        XCTAssertEqual(guardian.cancel(id: "confirm")?.approved, false)
        XCTAssertNil(guardian.beginTab())
        XCTAssertNil(guardian.claim(payload(), now: 21))
        approve()
        XCTAssertNil(guardian.cancel(checkID: "check"))
        XCTAssertNil(guardian.claim(payload(), now: 21))
    }

    private func review(drag: Bool = false, seq: UInt64? = 10, mode: SkydiveMode = .drive) -> ConfirmRequestPayload {
        let item = ComputerCommand(line: drag ? "drag 10 20 30 40" : "click 10 20", verb: drag ? "drag" : "click",
                                   target: .init(x: 10, y: 20, display: 1, space: "points"),
                                   endTarget: drag ? .init(x: 30, y: 40, display: 1, space: "points") : nil)
        return ConfirmRequestPayload(checkId: "check", frameGen: 2, command: item,
                                     mode: mode, inputCapturePID: 42, targetBundleId: "test.app",
                                     confirmId: "confirm", cmdId: "c1", summary: "Review", countdownS: 5,
                                     frameSeq: seq)
    }

    private func pixels(_ values: [UInt8]) -> NativeGuardian.Evidence {
        let patches = values.map { GuardianPatch(luma: [UInt8](repeating: $0, count: 256))! }
        return .init(target(label: "Canvas"), destination: values.count == 2 ? target(label: "Destination") : nil,
                     patches: patches)
    }

    private func reserve(_ review: ConfirmRequestPayload, _ evidence: NativeGuardian.Evidence) throws -> NativeGuardian.Permit {
        XCTAssertTrue(guardian.stage(review, evidence: evidence, revision: 8, now: 0))
        XCTAssertTrue(guardian.didShow("confirm"))
        let permit = try XCTUnwrap(guardian.beginTab())
        XCTAssertNil(guardian.beginTab())
        return permit
    }

    func testCanvasCannotUseMissingPixelsWrongFrameOrAnUntrustedDigest() throws {
        let canvas = pixels([42])
        XCTAssertFalse(guardian.stage(review(), evidence: pixels([]), revision: 8))
        XCTAssertFalse(guardian.stage(review(seq: nil), evidence: canvas, revision: 8))
        XCTAssertFalse(guardian.stage(review(mode: .background), evidence: canvas, revision: 8))
        XCTAssertFalse(guardian.stage(review(drag: true), evidence: canvas, revision: 8))
        var forged = review()
        forged.targetPatchHash = UInt64.max
        XCTAssertFalse(guardian.stage(forged, evidence: canvas, revision: 8))
        let bytes = try JSONEncoder().encode(forged)
        XCTAssertNil(try JSONDecoder().decode(ConfirmRequestPayload.self, from: bytes).targetPatchHash)
        let grant = try reserve(review(seq: 11), canvas)
        XCTAssertEqual(grant.targetPatchHash, canvas.patches.first?.targetPatchHash)
        XCTAssertEqual(grant.request.targetPatchHash, grant.targetPatchHash)
        XCTAssertTrue(try XCTUnwrap(guardian.finishTab(grant, live: canvas, revision: 8, frame: 2, now: 5)).approved)
        XCTAssertNil(guardian.claim(payload(commands: [grant.request.command]), now: 6))
        XCTAssertNil(guardian.claim(.init(cmdId: "c1", checkId: "check", mode: .drive, frameSeq: 11, frameGen: 2,
                                         inputCapturePID: 42, targetBundleId: "test.app", cmds: [grant.request.command]), now: 7))
    }

    func testSwappedOrUnavailablePatchCannotApproveAtTabOrMouseDown() throws {
        let original = pixels([42])
        for changed in [nil, pixels([]), pixels([43])] {
            let awaiting = try reserve(review(), original)
            let refusal = try XCTUnwrap(guardian.finishTab(awaiting, live: changed, revision: 8, frame: 2, now: 1))
            XCTAssertFalse(refusal.approved)
            XCTAssertTrue(refusal.stale)
            XCTAssertEqual(refusal.request.responseData(approved: false, stale: refusal.stale)["code"], .string("stale_context"))
            XCTAssertNil(guardian.claim(payload(commands: [awaiting.request.command]), now: 2))
            let next = try reserve(review(), original)
            XCTAssertTrue(try XCTUnwrap(guardian.finishTab(next, live: original, revision: 8, frame: 2, now: 3)).approved)
            let packet = payload(commands: [next.request.command])
            let claimed = try XCTUnwrap(guardian.claim(packet, now: 4))
            XCTAssertFalse(guardian.isCurrent(claimed, live: changed, revision: 8, frame: 2, now: 5))
            XCTAssertNil(guardian.claim(packet, now: 6))
        }
    }

    func testBothDragEndpointsAreIndependentlyBound() throws {
        let original = pixels([12, 34])
        for changed in [pixels([12, 33]), pixels([13, 34]), pixels([34, 12])] {
            let grant = try reserve(review(drag: true), original)
            XCTAssertFalse(try XCTUnwrap(guardian.finishTab(grant, live: changed, revision: 8, frame: 2, now: 1)).approved)
        }
        let grant = try reserve(review(drag: true), original)
        XCTAssertTrue(try XCTUnwrap(guardian.finishTab(grant, live: original, revision: 8, frame: 2, now: 1)).approved)
        let claimed = try XCTUnwrap(guardian.claim(payload(commands: [grant.request.command]), now: 2))
        XCTAssertFalse(guardian.isCurrent(claimed, live: pixels([12, 35]), revision: 8, frame: 2, now: 3))
    }

    func testCancellationDuringCaptureCannotApproveAnotherPrompt() throws {
        let ticket = guardian.reserveStage(checkID: "check")
        _ = guardian.cancel(checkID: "check")
        let original = pixels([40])
        XCTAssertFalse(guardian.stage(review(), evidence: original, revision: 8, ifUnchanged: ticket))
        let first = try reserve(review(), original)
        XCTAssertNotNil(guardian.cancel())
        let second = try reserve(review(), original)
        XCTAssertNil(guardian.finishTab(first, live: original, revision: 8, frame: 2, now: 2))
        XCTAssertTrue(guardian.isPending)
        XCTAssertFalse(try XCTUnwrap(guardian.finishTab(second, live: original, revision: 9, frame: 2, now: 2)).approved)
        XCTAssertNil(guardian.claim(payload(commands: [first.request.command]), now: 3))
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
