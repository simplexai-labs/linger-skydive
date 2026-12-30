import ApplicationServices
import XCTest
@testable import SkydiveKit

final class BackgroundTargetTests: XCTestCase {
    private let command = ComputerCommand(line: "press right", verb: "press", args: [.string("right")])

    func testBufferReceivedBeforeTheFirstWindowSampleCannotAuthorizeBackgroundInput() {
        let fence = DisplayFrameFence()
        let rect = CGRect(x: 0, y: 0, width: 800, height: 600)
        let token = AXUIElementCreateApplication(getpid())
        let late = ObservedInputWindow(pid: 42, bundleID: "app.captured", launched: Date(timeIntervalSince1970: 1),
                                       id: 52, bounds: rect, window: token, focus: token)
        let frame = fence.recordFrame(displayID: 7, displayRect: rect, frameWidth: 800, frameHeight: 600, scale: 1)
        let binding = BackgroundInputBinding(frameSeq: 9, frameGen: frame.snapshot.frameGen, displayID: 7, pid: 42,
                                             bundleID: "app.captured", windowID: 52, leaseEpoch: 4)!
        // The image was already queued when the first AX read saw window B.
        XCTAssertNil(fence.recordBackground(late, seq: 9))
        XCTAssertNil(fence.backgroundTarget(binding))
        let original = ObservedInputWindow(pid: 42, bundleID: late.bundleID, launched: late.launched,
                                           id: 51, bounds: rect, window: token, focus: token)
        XCTAssertNil(fence.recordBackground(late, seq: 9, beforeCapture: original))
        XCTAssertNil(fence.backgroundTarget(binding))
        XCTAssertEqual(fence.recordBackground(late, seq: 9, beforeCapture: late), 52)
        XCTAssertEqual(fence.backgroundTarget(binding), late)
        XCTAssertNil(fence.recordBackground(original, seq: 10, beforeCapture: late))
        XCTAssertNil(fence.backgroundTarget(binding))
    }

    func testBackgroundStreamChangesOnlyRequestCoalescedFreshStills() {
        var frames = PostActionFrames()
        XCTAssertNil(frames.backgroundRefresh(at: 9, owner: 0))
        let first = frames.backgroundRefresh(at: 10, owner: 42)
        XCTAssertEqual(first, .postAction(afterMs: 10, owner: 42))
        XCTAssertNil(frames.backgroundRefresh(at: 11, owner: 42))
        XCTAssertTrue(frames.publish(at: 12, request: first))
        XCTAssertTrue(frames.request(after: 15, owner: 42))
        XCTAssertNil(frames.backgroundRefresh(at: 16, owner: 42))
        XCTAssertEqual(frames.pending, .postAction(afterMs: 15, owner: 42))
        XCTAssertFalse(frames.publish(at: 17, request: first))
        XCTAssertTrue(frames.publish(at: 18, request: frames.pending))
        XCTAssertNotNil(frames.backgroundRefresh(at: 19, owner: 42))
    }

    func testArrowsMoveWithinTheBoundTextEditorWithoutSplittingCharacters() {
        func offset(_ key: String, _ start: Int, _ length: Int = 0) -> Int? {
            AXSnapshotBuilder.arrowDestination(key, text: "a💡d", selected: .init(location: start, length: length))
        }
        XCTAssertEqual(offset("left", 3), 1)
        XCTAssertEqual(offset("right", 1), 3)
        XCTAssertEqual(offset("right", 1, 2), 3)
        XCTAssertEqual(offset("left", 1, 2), 1)
        XCTAssertNil(offset("right", 1, Int.max))
        XCTAssertNil(offset("cmd+v", 0))
        XCTAssertNil(offset("up", 1))
        let first = CFRange(location: 0, length: 4), second = CFRange(location: 4, length: 2)
        XCTAssertEqual(AXSnapshotBuilder.arrowDestination("down", text: "abcdx\n", selected: .init(location: 3, length: 0)) {
            XCTAssertEqual($0, 3)
            XCTAssertEqual($1, 1)
            return (first, second)
        }, 5)
        XCTAssertEqual(AXSnapshotBuilder.arrowDestination("up", text: "abcdx\n", selected: .init(location: 5, length: 0)) {
            XCTAssertEqual($0, 5)
            XCTAssertEqual($1, -1)
            return (second, first)
        }, 1)
    }

    func testMissingCaptureNeverReplacesBoundApplicationEvenInABatch() {
        // A final privacy gate makes this safe to run even against the old executor.
        let policy = PrivacyPolicy(sessionBlocked: { true })
        let executor = CommandExecutor(privacyPolicy: policy, frameFence: DisplayFrameFence(),
            axBuilder: AXSnapshotBuilder(privacyPolicy: policy), modifierTracker: ModifierTracker(),
            inputTap: UserInputTap(), frontmostBundleIDProvider: { "app.foreground" }, frontmostPIDProvider: { 33 })
        executor.eventDeliveryOverride = { _, _, _, _ in XCTFail("unexpected input") }
        for commands in [[command], [ComputerCommand(line: "type demo", verb: "type", args: [.string("demo")]), command]] {
            executor.setBoundTarget(bundleID: "app.captured", pid: 42)
            let result = executor.execute(payload: .init(cmdId: "command", mode: .background, frameSeq: 9, frameGen: 2,
                leaseEpoch: 4, targetBundleId: "app.foreground", cmds: commands))
            XCTAssertEqual(result.code, .staleContext)
            XCTAssertEqual(executor.currentBackgroundTarget().pid, 42)
            XCTAssertEqual(executor.currentBackgroundTarget().bundleID, "app.captured")
        }
    }

    private func wire<T: Codable>(_ payload: T, _ fields: [String: Int]) throws -> T {
        let bytes = try JSONEncoder().encode(payload)
        var raw = try XCTUnwrap(JSONSerialization.jsonObject(with: bytes) as? [String: Any])
        for (key, value) in fields { raw[key] = value }
        return try JSONDecoder().decode(T.self, from: JSONSerialization.data(withJSONObject: raw))
    }

    func testBackgroundApprovalIsSingleUseAndBoundToWindowDisplayAndLease() throws {
        let request = ConfirmRequestPayload(checkId: "check", frameGen: 2, command: command, mode: .background,
            inputCapturePID: 42, targetBundleId: "app.captured", confirmId: "confirm", cmdId: "c",
            summary: "Confirm", countdownS: 5, frameSeq: 9)
        let payload = ComputerCommandsPayload(cmdId: "c", checkId: "check", mode: .background, frameSeq: 9,
            frameGen: 2, inputCapturePID: 42, targetBundleId: "app.captured", cmds: [command])
        let fields = ["input_capture_window_id": 51, "display_id": 7, "lease_epoch": 4]
        let guardian = NativeGuardian()
        let evidence = NativeGuardian.Evidence(.init(frontPID: 33, pid: 42, role: "AXTextArea", label: "",
            element: AXUIElementCreateApplication(getpid()), selected: [], secure: false))
        XCTAssertTrue(SkydiveProtocolConstants.companionCapabilities.contains("background_target_v1"))
        for key in fields.keys {
            var invalid = fields
            invalid.removeValue(forKey: key)
            XCTAssertFalse(guardian.stage(try wire(request, invalid), evidence: evidence, revision: 1, now: 0))
            _ = guardian.cancel()
            XCTAssertTrue(guardian.stage(try wire(request, fields), evidence: evidence, revision: 1, now: 0))
            XCTAssertTrue(guardian.didShow("confirm"))
            let permit = try XCTUnwrap(guardian.beginTab())
            XCTAssertTrue(guardian.finishTab(permit, live: evidence, revision: 1, frame: 2, now: 5)?.approved == true)
            invalid[key] = 999
            XCTAssertNil(guardian.claim(try wire(payload, invalid), now: 10))
            XCTAssertNil(guardian.claim(try wire(payload, fields), now: 11))
        }
        XCTAssertTrue(guardian.stage(try wire(request, fields), evidence: evidence, revision: 1, now: 0))
        XCTAssertTrue(guardian.didShow("confirm"))
        let permit = try XCTUnwrap(guardian.beginTab())
        XCTAssertTrue(guardian.finishTab(permit, live: evidence, revision: 1, frame: 2, now: 5)?.approved == true)
        XCTAssertNotNil(guardian.claim(try wire(payload, fields), now: 10))
    }

    func testExactlyOneCapturedRecipientSurvivesForegroundOcclusionButNotTargetDrift() throws {
        final class Fixture: @unchecked Sendable {
            var live: ObservedInputWindow?
            var windows: [SharedPointer.Window] = []
            var events: [(pid_t?, CGWindowID?)] = []
            var beforeRead: (() -> Void)?
            var screenAllowed = true
        }
        let fixture = Fixture()
        PermissionsManager.setScreenCaptureAccessProbeForTesting { fixture.screenAllowed }
        defer { PermissionsManager.setScreenCaptureAccessProbeForTesting(nil) }
        let rect = CGRect(x: 0, y: 0, width: 800, height: 600)
        let token = AXUIElementCreateApplication(getpid())
        func observed(_ id: CGWindowID = 51, launch: Double = 100, focused: Bool = true) -> ObservedInputWindow {
            .init(pid: 42, bundleID: "app.captured", launched: Date(timeIntervalSince1970: launch),
                  id: id, bounds: rect, window: token, focus: focused ? token : nil)
        }
        let fence = DisplayFrameFence()
        let (frame, _) = fence.recordFrame(displayID: 7, displayRect: rect, frameWidth: 800, frameHeight: 600, scale: 1)
        XCTAssertEqual(fence.recordBackground(observed(), seq: 9, beforeCapture: observed()), 51)
        let policy = PrivacyPolicy()
        let executor = CommandExecutor(privacyPolicy: policy, frameFence: fence, axBuilder: AXSnapshotBuilder(privacyPolicy: policy),
            modifierTracker: ModifierTracker(), inputTap: UserInputTap(), frontmostBundleIDProvider: { "app.foreground" },
            frontmostPIDProvider: { 33 }, secureInputChecker: { false }, backgroundSecureFieldChecker: { _ in false })
        executor.setBoundTarget(bundleID: "app.captured", pid: 42)
        executor.axTrustedOverride = { true }
        executor.pidBundleIDOverride = { $0 == 42 ? "app.captured" : "app.foreground" }
        executor.pidProtectedOverride = { _ in false }
        executor.backgroundWindows = { fixture.windows }
        executor.readBackgroundWindow = { _, _, _ in
            fixture.beforeRead?()
            return fixture.live
        }
        executor.eventDeliveryOverride = { _, pid, _, id in fixture.events.append((pid, id)) }
        let move = ComputerCommand(line: "move 401 400", verb: "move",
            target: .init(x: 401, y: 400, display: 7, space: "points"))
        func payload(_ commands: [ComputerCommand] = [], seq: UInt64 = 9, id: String = "c") -> ComputerCommandsPayload {
            .init(cmdId: id, mode: .background, frameSeq: seq, frameGen: frame.frameGen, leaseEpoch: 4,
                  inputCapturePID: 42, inputCaptureWindowID: 51, displayID: 7, targetBundleId: "app.captured",
                  cmds: commands.isEmpty ? [move] : commands)
        }
        fixture.windows = [.init(id: 17, owner: 33, layer: 0, bounds: rect),
                           .init(id: 51, owner: 42, layer: 0, bounds: rect)]
        fixture.live = observed()
        executor.focusedControlOverride = { _ in
            .init(target: .init(pid: 42, element: token, window: token, role: "AXButton", identifier: nil, secure: false),
                  current: { true })
        }
        for unsupported in [ComputerCommand(line: "press cmd+v", verb: "press", args: [.string("cmd+v")]),
                            ComputerCommand(line: "type demo", verb: "type", args: [.string("demo")]),
                            ComputerCommand(line: "hold a", verb: "hold", args: [.string("a")])] {
            XCTAssertEqual(executor.execute(payload: payload([unsupported])).error, "background_input_unsupported")
        }
        XCTAssertFalse(executor.execute(payload: payload(id: "")).ok)
        for field in ["display_id", "frame_gen", "frame_seq", "input_capture_pid", "input_capture_window_id"] {
            XCTAssertFalse(executor.execute(payload: try wire(payload(), [field: 999])).ok)
        }
        var seq: UInt64 = 9
        for changed in [nil, observed(52), observed(launch: 101), observed(focused: false)] {
            fixture.live = changed
            XCTAssertEqual(executor.execute(payload: payload(seq: seq)).code, .staleContext)
            fixture.live = observed()
            // Returning to the same window cannot resurrect a discarded decision frame.
            XCTAssertEqual(executor.execute(payload: payload(seq: seq)).code, .staleContext)
            seq += 1
            XCTAssertEqual(fence.recordBackground(observed(), seq: seq, beforeCapture: observed()), 51)
        }
        fixture.live = observed()
        fixture.windows.insert(.init(id: 52, owner: 42, layer: 0, bounds: rect), at: 1)
        XCTAssertEqual(executor.execute(payload: payload(seq: seq)).code, .staleContext)
        fixture.windows.remove(at: 1)
        seq += 1
        XCTAssertEqual(fence.recordBackground(observed(), seq: seq, beforeCapture: observed()), 51)
        var reads = 0
        fixture.beforeRead = {
            reads += 1
            if reads == 3 { fixture.live = observed(52) }
        }
        XCTAssertEqual(executor.execute(payload: payload(seq: seq)).code, .staleContext)
        fixture.beforeRead = nil
        fixture.live = observed()
        XCTAssertTrue(fixture.events.isEmpty)
        XCTAssertEqual(executor.execute(payload: payload(seq: seq)).code, .staleContext)
        XCTAssertEqual(fence.recordBackground(observed(), seq: 20, beforeCapture: observed()), 51)
        XCTAssertTrue(executor.execute(payload: payload(seq: 20)).ok)
        XCTAssertEqual(fixture.events.count, 1)
        XCTAssertEqual(fixture.events.first?.0, 42)
        XCTAssertEqual(fixture.events.first?.1, 51)
        XCTAssertEqual(fence.recordBackground(observed(52), seq: 21, beforeCapture: observed(52)), 52)
        XCTAssertEqual(fence.recordBackground(observed(), seq: 22, beforeCapture: observed()), 51)
        XCTAssertEqual(executor.execute(payload: payload(seq: 20)).code, .staleContext)
        XCTAssertTrue(executor.execute(payload: payload(seq: 22)).ok)
        XCTAssertEqual(fixture.events.count, 2)
        XCTAssertNil(fence.recordBackground(nil, seq: 23))
        XCTAssertFalse(executor.execute(payload: payload(seq: 22)).ok)
        XCTAssertEqual(fixture.events.count, 2)
        XCTAssertEqual(fence.recordBackground(observed(), seq: 24, beforeCapture: observed()), 51)
        XCTAssertTrue(PermissionsManager.cachedScreenCaptureAccess(forceRefresh: true))
        reads = 0
        fixture.beforeRead = {
            reads += 1
            if reads == 3 { fixture.screenAllowed = false }
        }
        XCTAssertEqual(executor.execute(payload: payload(seq: 24)).code, .staleContext)
        fixture.beforeRead = nil
        fixture.screenAllowed = true
        XCTAssertEqual(executor.execute(payload: payload(seq: 24)).code, .staleContext)
        XCTAssertEqual(fixture.events.count, 2)
        XCTAssertEqual(fence.recordBackground(observed(), seq: 25, beforeCapture: observed()), 51)
        XCTAssertTrue(executor.execute(payload: payload(seq: 25)).ok)
    }
}
