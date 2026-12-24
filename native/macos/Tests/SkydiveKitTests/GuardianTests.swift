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

    func testMailPasteMenuRejectsAnUnobservedEditorBeforeMenuLookup() {
        let policy = PrivacyPolicy()
        let fence = DisplayFrameFence()
        _ = fence.recordFrame(displayID: 1, displayRect: CGRect(x: 0, y: 0, width: 500, height: 500),
                              frameWidth: 500, frameHeight: 500, scale: 1)
        // No application or real menu can be addressed by this test.
        let executor = CommandExecutor(
            privacyPolicy: policy, frameFence: fence, axBuilder: AXSnapshotBuilder(privacyPolicy: policy),
            modifierTracker: ModifierTracker(), inputTap: UserInputTap(),
            frontmostBundleIDProvider: { "com.apple.mail" }, frontmostPIDProvider: { pid_t.max },
            secureInputChecker: { false }, backgroundSecureFieldChecker: { _ in false }
        )
        let menu = ComputerCommand(line: "menu \"Edit > Paste\"", verb: "menu", args: [.string("Edit > Paste")])
        let r = executor.execute(payload: payload(check: nil, frame: 1, pid: pid_t.max,
                                                   bundle: "com.apple.mail", commands: [menu]))
        XCTAssertFalse(r.ok)
        XCTAssertEqual(r.status, .skipped)
        XCTAssertEqual(r.code, .staleContext)
        XCTAssertEqual(r.error, "stale_context")
    }

    func testMailEditRequiresTheFrameEditorEvenWithHeldModifiersOrLocalizedMenus() {
        func requires(_ arg: String, _ verb: String = "press", held: [String] = []) -> Bool {
            let item = ComputerCommand(line: verb + " " + arg, verb: verb, args: [.string(arg)])
            return NativeGuardian.requiresMailEditor(item, held: held)
        }
        for key in ["command+v", "meta+SHIFT+v", "cmd+opt+shift+V", "ctrl+v", "cmd+x", "x", "shift+x"] {
            XCTAssertTrue(requires(key), key)
        }
        XCTAssertTrue(requires("v", "hold", held: ["cmd"]))
        XCTAssertTrue(requires("x", "hold"))
        for menu in ["Edit > Paste", "Edit > Paste and Match Style", "Edit > Cut", "Edit > Paste > ",
                     "Edit > Paste Special > Plain Text",
                     "\u{7f16}\u{8f91} > \u{7c98}\u{8d34}", "\u{7de8}\u{8f2f} > \u{8cbc}\u{4e0a}"] {
            XCTAssertTrue(requires(menu, "menu"), menu)
        }
        for key in ["cmd+f", "command+shift+d", "down", "tab", "ctrl+enter", "return", "delete"] {
            XCTAssertFalse(requires(key), key)
        }
        XCTAssertFalse(requires("Mailbox > Get All New Mail", "menu"))
        XCTAssertFalse(requires("v", "release", held: ["command"]))
        XCTAssertFalse(requires("mouse", "hold"))
    }

    func testPasteRechecksTheOriginalEditorAfterWaitingAndBeforeTheMainKey() throws {
        let policy = PrivacyPolicy()
        let cmdKey = try XCTUnwrap(ModifierTracker.keyCodeForModifier("cmd"))
        let cmd = ComputerCommand(line: "press cmd+v", verb: "press", args: [.string("cmd+v")])
        let original = AXSnapshotBuilder.FocusIdentity(pid: 42, element: 9, window: 8, role: "AXTextArea",
                                                      identifier: "compose", secure: false)
        for switchAfter in [0, 1, 2] {
            let tracker = ModifierTracker { _, _ in XCTFail("unexpected emergency drain") }
            let executor = CommandExecutor(privacyPolicy: policy, frameFence: DisplayFrameFence(),
                                           axBuilder: AXSnapshotBuilder(privacyPolicy: policy),
                                           modifierTracker: tracker, inputTap: UserInputTap())
            var downs: [CGKeyCode] = []
            var ups: [CGKeyCode] = []
            let result = executor.postKeyCombo("cmd+v", targetPID: nil,
                                               generation: executor.currentCancellationGeneration(),
                                               validate: {
                let active = AXSnapshotBuilder.FocusIdentity(pid: 42, element: 9,
                                                             window: downs.count < switchAfter ? 8 : 7,
                                                             role: "AXTextArea", identifier: "compose", secure: false)
                return !NativeGuardian.requiresMailEditor(cmd, held: []) || original.matches(active, equal: ==)
            }, send: { code, down, _, _ in
                if down { downs.append(code) } else { ups.append(code) }
                return true
            })
            XCTAssertEqual(downs.count, switchAfter)
            if switchAfter == 1 { XCTAssertEqual(downs, [cmdKey]) }
            XCTAssertEqual(result, [.notStarted, .partial, .complete][switchAfter])
            XCTAssertEqual(ups, Array(downs.reversed()))
            XCTAssertTrue(tracker.snapshotHeld().isEmpty)
        }
    }

    func testMailDeletionAndSendKeysRequireAReviewOutsideAVerifiedEdit() {
        func key(_ combo: String, verb: String = "press") -> ComputerCommand {
            .init(line: "\(verb) \(combo)", verb: verb, args: [.string(combo)])
        }
        for bundle in ["com.apple.mail", "org.mozilla.thunderbird", "com.microsoft.Outlook"] {
            for alias in ["delete", "BackSpace", "del", "forwarddelete"] {
                XCTAssertTrue(NativeGuardian.requiresApproval(key(alias), bundle: bundle, held: []))
                XCTAssertTrue(NativeGuardian.isPlainDelete(key(alias), held: []))
                XCTAssertFalse(NativeGuardian.isPlainDelete(key(alias), held: ["shift"]))
                XCTAssertFalse(NativeGuardian.isPlainDelete(key(alias, verb: "hold"), held: []))
                XCTAssertFalse(NativeGuardian.isPlainDelete(key("ctrl+" + alias), held: []))
            }
            XCTAssertTrue(NativeGuardian.requiresApproval(key("delete+x"), bundle: bundle, held: []))
            XCTAssertFalse(NativeGuardian.isPlainDelete(key("delete+x"), held: []))
            XCTAssertFalse(NativeGuardian.requiresApproval(key("down"), bundle: bundle, held: []))
            XCTAssertFalse(NativeGuardian.requiresApproval(key("cmd+f"), bundle: bundle, held: []))
        }
        for combo in ["ctrl+enter", "CONTROL+Return", "cmd+return", "ctrl+shift+enter", "ctrl+\nreturn"] {
            XCTAssertTrue(NativeGuardian.requiresApproval(key(combo), bundle: "test.app", held: []))
        }
        let forged = ComputerCommand(line: "hold delete", verb: "hold", args: [.string("delete")],
                                     element: .init(tableId: "ax-mail", index: 1),
                                     target: .init(x: 12, y: 12, display: 1, space: "points"))
        XCTAssertTrue(NativeGuardian.requiresApproval(forged, bundle: "com.apple.mail", held: []))
        XCTAssertNil(NativeGuardian.points(for: forged))
        XCTAssertTrue(NativeGuardian.requiresApproval(key("return"), bundle: "test.app", held: ["control"]))
        XCTAssertFalse(NativeGuardian.requiresApproval(key("delete"), bundle: "com.apple.TextEdit", held: []))
        XCTAssertFalse(NativeGuardian.requiresApproval(key("delete"), bundle: "com.apple.mail.other", held: []))
        XCTAssertFalse(NativeGuardian.isEditorRole("AXRow"))
        XCTAssertFalse(NativeGuardian.isEditorRole("AXWebArea"))
        XCTAssertFalse(NativeGuardian.isEditorRole("AXSecureTextField"))
    }

    private func mailReview(_ command: ComputerCommand, label: String = "Delete",
                            focusRole: String = "AXTable", focusID: String = "messages",
                            owner: AXUIElement? = nil, row: String? = "Message A",
                            secure: Bool = false) -> NativeGuardian.Evidence? {
        let target = NativeGuardian.Target(frontPID: 42, pid: 42, role: "AXButton", label: label,
                                           element: element, selected: [], secure: false)
        let window = owner ?? element
        let focus = AXSnapshotBuilder.FocusIdentity(pid: 42, element: element, window: window,
                                                    role: focusRole, identifier: focusID, secure: secure)
        return NativeGuardian.Evidence.review(command, target: target, destination: nil, bundle: "com.apple.mail",
            focus: { focus }, window: { _ in window }, selection: { _, _, _ in
                guard let row else { return nil }
                return ([self.element], [["AXRow", nil, row, nil, "row-1"]])
            })
    }

    func testMailReviewRejectsRowsIdentifiedOnlyByAReusableIdentifier() {
        // The simulated list reuses the same native row and row-1 identifier.
        for label in ["", "   ", "\u{200B}", "\u{2060} \u{200F}"] {
            XCTAssertNil(mailReview(command, row: label))
        }
        XCTAssertNotNil(mailReview(command, row: "Message A"))
        XCTAssertTrue(NativeGuardian.hasMailRowLabel(title: nil, description: "Inbox"))
        XCTAssertFalse(NativeGuardian.hasMailRowLabel(title: nil, description: nil))
    }

    func testMailReviewBindsTheWindowAndReusedRowIdentityBeforeAndAfterTab() throws {
        let point = CommandTargetPoint(x: 60, y: 35, display: 1, space: "points")
        let requests = [
            ComputerCommand(line: "click 60 35", verb: "click", target: point),
            ComputerCommand(line: "press #3", verb: "press", args: [.string("#3")],
                            element: .init(tableId: "ax-mail", index: 3), target: point),
            ComputerCommand(line: "menu", verb: "menu", args: [.string("Message > Delete")]),
            ComputerCommand(line: "menu", verb: "menu", args: [.string("\u{90ae}\u{4ef6} > \u{5220}\u{9664}")]),
            command,
        ]
        for item in requests {
            let review = ConfirmRequestPayload(checkId: "check", frameGen: 2, command: item,
                mode: .drive, inputCapturePID: 42, targetBundleId: "com.apple.mail",
                confirmId: "confirm", cmdId: "c1", summary: "Delete", countdownS: 5, frameSeq: 10)
            let original = try XCTUnwrap(mailReview(item))
            XCTAssertEqual(original.mail?.selected.count, 1)
            XCTAssertFalse(guardian.stage(review, evidence: .init(original.target), revision: 8))
            XCTAssertNil(mailReview(item, row: nil))
            XCTAssertNil(mailReview(item, secure: true))
            XCTAssertNil(mailReview(item, focusRole: "AXGroup", row: nil))
            let changedWindow = try XCTUnwrap(mailReview(item, owner: AXUIElementCreateSystemWide()))
            let recycledRow = try XCTUnwrap(mailReview(item, row: "Message B"))
            let changedFocus = try XCTUnwrap(mailReview(item, focusID: "drafts"))
            for changed in [changedWindow, recycledRow, changedFocus] {
                let before = try reserve(review, original)
                let result = try XCTUnwrap(guardian.finishTab(before, live: changed, revision: 8, frame: 2, now: 1))
                XCTAssertFalse(result.approved)
                XCTAssertNil(guardian.claim(payload(bundle: "com.apple.mail", commands: [item]), now: 2))

                let valid = try reserve(review, original)
                XCTAssertTrue(try XCTUnwrap(guardian.finishTab(valid, live: original, revision: 8,
                                                             frame: 2, now: 1)).approved)
                let after = try XCTUnwrap(guardian.claim(payload(bundle: "com.apple.mail", commands: [item]), now: 2))
                XCTAssertFalse(guardian.isCurrent(after, live: changed, revision: 8, frame: 2, now: 3))
            }
        }
    }

    func testMailDefaultSendBindsBothTheButtonAndTheIndependentEditor() throws {
        let enter = ComputerCommand(line: "press return", verb: "press", args: [.string("return")])
        let original = try XCTUnwrap(mailReview(enter, label: "Send", focusRole: "AXTextArea", row: nil))
        XCTAssertEqual(original.mail?.focus.role, "AXTextArea")
        XCTAssertEqual(original.target.role, "AXButton")
        XCTAssertFalse(original.matches(try XCTUnwrap(mailReview(enter, label: "Send", focusRole: "AXTextArea",
                                                               focusID: "other-draft", row: nil))))
        XCTAssertFalse(original.matches(try XCTUnwrap(mailReview(enter, label: "Send", focusRole: "AXTextArea",
                                                               owner: AXUIElementCreateSystemWide(), row: nil))))
        XCTAssertFalse(original.matches(try XCTUnwrap(mailReview(enter, label: "Resend", focusRole: "AXTextArea", row: nil))))
        XCTAssertNil(mailReview(enter, label: "Delete", focusRole: "AXTextArea", row: nil))
        XCTAssertNil(NativeGuardian.Evidence.review(enter, target: original.target, destination: nil,
            bundle: "org.mozilla.thunderbird", focus: { original.mail?.focus },
            window: { _ in AXUIElementCreateSystemWide() }, selection: { _, _, _ in nil }))
    }

    func testMailRescanCorroboratesOnlyOneUnchangedOriginalHandle() {
        typealias Row = AXSnapshotBuilder.TableElement<Int>
        func row(_ handle: Int = 7, frame: UInt64 = 3, pid: pid_t = 42,
                 window: Int? = 20, focus: Int = 12, secure: Bool = false,
                 name: String = "Inbox", identifier: String = "inbox", role: String = "AXRow",
                 x: Double = 5, selectable: Bool = true) -> Row {
            let editor = AXSnapshotBuilder.FocusIdentity(pid: pid, element: focus, window: window,
                                                         role: "AXOutline", identifier: "mailboxes", secure: secure)
            return Row(element: handle, identifier: identifier, role: role, name: name, bounds: [x, 0, 50, 12],
                       mailFocus: selectable ? editor : nil, frameSeq: frame)
        }
        let original = row(frame: 2)
        let rescanned = [1: row(), 17: row(41, name: "Drafts")]
        typealias Table = AXSnapshotBuilder.ElementTable<Int>
        func table(_ rows: [Int: Row], chain: String = "chain", indices: [Int] = [1, 17],
                   pid: pid_t = 42, bundle: String = "com.apple.mail") -> Table {
            Table(pid: pid, bundleID: bundle, chainID: chain, indices: indices, elements: rows)
        }
        let source = table([1: original, 17: row(41, frame: 2, name: "Drafts")])
        XCTAssertTrue(table(rescanned).corroboratesMailRow(from: source, index: 1, original: 7,
                                                          frame: 2, equal: ==))
        for changed in [table(rescanned, chain: "new"), table(rescanned, indices: [17, 1]),
                        table(rescanned, indices: [1, 18]), table(rescanned, pid: 43),
                        table(rescanned, bundle: "com.microsoft.Outlook"),
                        table([1: row(41, name: "Drafts"), 17: row()]), table([1: row(), 17: row()])] {
            XCTAssertFalse(changed.corroboratesMailRow(from: source, index: 1, original: 7,
                                                       frame: 2, equal: ==))
        }
        let noChain = table(rescanned, chain: "")
        XCTAssertFalse(noChain.corroboratesMailRow(from: noChain, index: 1, original: 7,
                                                   frame: 3, equal: ==))
        XCTAssertTrue(original.matchesMailRow(in: rescanned.values, pid: 42, frame: 2, equal: ==))
        XCTAssertTrue(original.matchesMailRow(in: [original], pid: 42, frame: 2, equal: ==))
        XCTAssertFalse(original.matchesMailRow(in: rescanned.values, pid: 43, frame: 2, equal: ==))
        XCTAssertFalse(original.matchesMailRow(in: rescanned.values, pid: 42, frame: 3, equal: ==))
        for moved in [row(41), row(frame: 1), row(pid: 43), row(window: 11), row(window: nil),
                      row(focus: 20), row(secure: true), row(name: "Delete"), row(identifier: "drafts"),
                      row(role: "AXCell"), row(x: 6), row(selectable: false)] {
            XCTAssertFalse(original.matchesMailRow(in: [moved], pid: 42, frame: 2, equal: ==))
        }
        XCTAssertFalse(original.matchesMailRow(in: [row(), row()], pid: 42, frame: 2, equal: ==))
        XCTAssertFalse(original.matchesMailRow(in: [], pid: 42, frame: 2, equal: ==))
    }

    func testMailRowSelectionDoesNotReplayAnAmbiguousWrite() throws {
        var writes = 0
        var reads = 0
        func select(_ status: AXError, current: Bool = true, alreadySelected: Bool = false,
                    selected: Bool = true) throws {
            try AXSnapshotBuilder.selectMailRow(validate: { current ? alreadySelected : nil }, write: {
                writes += 1
                return status
            }, readSelected: {
                reads += 1
                return selected
            }).get()
        }
        XCTAssertThrowsError(try select(.success, current: false)) {
            XCTAssertEqual($0 as? AXExecutionError, .staleTarget("mail_row_changed"))
        }
        try select(.success, alreadySelected: true)
        XCTAssertEqual(writes, 0)
        XCTAssertThrowsError(try select(.cannotComplete)) {
            XCTAssertEqual($0 as? AXExecutionError, .effectUnknown)
        }
        XCTAssertEqual(writes, 1)
        XCTAssertThrowsError(try select(.attributeUnsupported))
        XCTAssertEqual(writes, 2)
        XCTAssertEqual(reads, 0)
        XCTAssertThrowsError(try select(.success, selected: false)) {
            XCTAssertEqual($0 as? AXExecutionError, .effectUnknown)
        }
        XCTAssertEqual(writes, 3)
        try select(.success)
        XCTAssertEqual(writes, 4)
        XCTAssertEqual(reads, 2)
    }

    func testMailObservationCarriesOnlyPositiveSelectionAndEditingHints() throws {
        let row = AXElementEntry(n: 1, role: "AXRow", name: "Inbox", bounds: [0, 0, 100, 20],
                                 actions: [], isSelectableRow: true)
        let editor = AXElementEntry(n: 2, role: "AXTextField", name: "Subject", bounds: [0, 20, 100, 20],
                                    actions: [], isFocusedEditable: true)
        let frame = AXSnapshotResult(tableId: "ax-mail", frameSeq: 7, targetBundleID: "com.apple.mail",
                                     targetPID: 42, truncated: false, elements: [row, editor])
        let json = try JSONEncoder().encode(frame.toJSONObject())
        let message = try JSONSerialization.jsonObject(with: json) as? [String: Any]
        let elements = try XCTUnwrap(message?["elements"] as? [[String: Any]])
        XCTAssertEqual(elements.count, 2)
        XCTAssertEqual(elements[0]["is_selectable_row"] as? Bool, true)
        XCTAssertNil(elements[0]["is_focused_editable"])
        XCTAssertEqual(elements[1]["is_focused_editable"] as? Bool, true)
        XCTAssertNil(elements[1]["is_selectable_row"])
        let raw = try JSONSerialization.data(withJSONObject: elements)
        XCTAssertEqual(try JSONDecoder().decode([AXElementEntry].self, from: raw), [row, editor])
        let builder = AXSnapshotBuilder(privacyPolicy: PrivacyPolicy())
        XCTAssertFalse(builder.isCurrentMailEditor(pid: 42, frameSeq: 7))
        XCTAssertFalse(builder.isSelectableMailRow(.init(tableId: "ax-mail", index: 1), pid: 42, frameSeq: 7))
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

    func testTraditionalChineseEquivalentsMatchSimplifiedAndEnglishSensitivity() {
        for label in ["\u{522a}\u{9664}", "\u{8f49}\u{5e33}", "\u{8cfc}\u{8cb7}", "\u{7d50}\u{5e33}",
                      "\u{767c}\u{9001}", "\u{7fa4}\u{767c}", "\u{767c}\u{4f48}", "\u{92b7}\u{6bc0}",
                      "\u{5378}\u{8f09}", "\u{8a3b}\u{92b7}\u{5e33}\u{865f}", "\u{63d0}\u{4ea4}\u{8a02}\u{55ae}",
                      "\u{78ba}\u{8a8d}\u{652f}\u{4ed8}", "\u{79fb}\u{5230}\u{5783}\u{573e}\u{6876}",
                      "\u{6e05}\u{7a7a}\u{5783}\u{573e}\u{6876}"] {
            XCTAssertTrue(NativeGuardian.isSensitive(label), label)
        }
    }
}
