import ApplicationServices
import Foundation
import XCTest
@testable import SkydiveKit

final class OpenArrivalTests: XCTestCase {
    private let page = URL(string: "https://example.test:8443/Path?q=Value#Anchor")!

    func testPowerPointAliasesNeverOpenWPSWhenPowerPointIsMissing() throws {
        let policy = PrivacyPolicy()
        let executor = CommandExecutor(privacyPolicy: policy, frameFence: DisplayFrameFence(),
            axBuilder: AXSnapshotBuilder(privacyPolicy: policy), modifierTracker: ModifierTracker(), inputTap: UserInputTap())
        let powerpoint = WorkspaceApplication(url: URL(fileURLWithPath: "/fixture/Microsoft PowerPoint.app"),
                                              bundleID: "com.microsoft.Powerpoint", pid: nil)
        let wps = WorkspaceApplication(url: URL(fileURLWithPath: "/fixture/wpsoffice.app"),
                                      bundleID: "fixture.wps", pid: nil)
        func resolve(_ name: String, installed: Bool = true) throws -> OpenTargetKind? {
            try executor.resolveUnambiguousOpenTarget(name) { query in
                switch query {
                case "Microsoft PowerPoint": return installed ? powerpoint : nil
                case "wpsoffice": return wps
                default: return nil
                }
            }.kind
        }
        for name in ["powerpoint", "PowerPoint.app", "ppt", " PPT ", "Microsoft PowerPoint"] {
            XCTAssertEqual(try resolve(name), .app(powerpoint.url))
            XCTAssertNil(try resolve(name, installed: false))
        }
        for name in ["WPS", "wps office", "wpsoffice.app"] {
            XCTAssertEqual(try resolve(name), .app(wps.url))
        }
    }

    func testOpenCannotUseAnUnboundStreamFrameOrAWindowOnAnotherDisplay() throws {
        let rect = CGRect(x: 0, y: 0, width: 800, height: 600)
        let snapshot = DisplayFrameFence().recordFrame(displayID: 7, displayRect: rect, frameWidth: 800,
                                                        frameHeight: 600, scale: 1).snapshot
        var baseline = ActionFrameBaseline(cmdID: "open", seq: 8, snapshot: snapshot, pid: 19, grid: [1], epoch: 1)
        baseline.requiredOpenWindow = 56
        var frames = PostActionFrames()
        XCTAssertTrue(frames.request(after: 100, owner: 42, verification: baseline))
        let still = try XCTUnwrap(frames.pending)
        XCTAssertFalse(frames.publish(at: 102, request: nil))
        XCTAssertTrue(frames.publish(at: 104, request: still))
        let current = ActionFrameBaseline(cmdID: "", seq: 9, snapshot: snapshot, pid: 42, grid: [1], epoch: 1)
        let window = AXUIElementCreateApplication(getpid())
        func observed(_ id: CGWindowID, x: CGFloat = 0) -> ObservedInputWindow {
            ObservedInputWindow(pid: 42, bundleID: "app", launched: Date(timeIntervalSince1970: 1), id: id,
                bounds: rect.offsetBy(dx: x, dy: 0), window: window, focus: nil)
        }
        XCTAssertFalse(baseline.verifiesOpen(on: current, before: nil, after: observed(56)))
        XCTAssertFalse(baseline.verifiesOpen(on: current, before: observed(55), after: observed(56)))
        XCTAssertFalse(baseline.verifiesOpen(on: current, before: observed(56, x: 800), after: observed(56, x: 800)))
        XCTAssertTrue(baseline.verifiesOpen(on: current, before: observed(56), after: observed(56)))
        XCTAssertNotNil(frames.takeVerification(seq: 9))
        XCTAssertTrue(frames.request(after: 110, owner: 42, continuationOf: 9))
        XCTAssertFalse(frames.publish(at: 111, request: nil))
        frames.finishOpen("other")
        XCTAssertFalse(frames.publish(at: 111, request: nil))
        frames.finishOpen("open")
        XCTAssertTrue(frames.publish(at: 112, request: nil))
    }

    func testOnlyExpectedForegroundActivationCanBridgeTheOpenBaseline() throws {
        let snapshot = DisplayFrameFence().recordFrame(displayID: 1, displayRect: CGRect(x: 0, y: 0, width: 800, height: 600),
            frameWidth: 800, frameHeight: 600, scale: 1).snapshot
        var baseline = ActionFrameBaseline(cmdID: "open", seq: 3, snapshot: snapshot, pid: 19, grid: [1], epoch: 2)
        XCTAssertNotNil(baseline.forRequest(epoch: 2, activatedPID: nil, owner: 19))
        XCTAssertNil(baseline.forRequest(epoch: 3, activatedPID: 10, owner: 10))
        baseline.requiredOpenWindow = 42
        XCTAssertNil(baseline.forRequest(epoch: 3, activatedPID: nil, owner: 10))
        XCTAssertNil(baseline.forRequest(epoch: 3, activatedPID: nil, owner: nil))
        XCTAssertNil(baseline.forRequest(epoch: 3, activatedPID: 11, owner: 10))
        XCTAssertNil(baseline.forRequest(epoch: 4, activatedPID: 10, owner: 10))
        let verified = try XCTUnwrap(baseline.forRequest(epoch: 3, activatedPID: 10, owner: 10))
        XCTAssertEqual(verified.epoch, 3)
        XCTAssertEqual(verified.cmdID, "open")
        XCTAssertEqual(verified.snapshot, snapshot)
        XCTAssertEqual(verified.requiredOpenWindow, 42)
        var frames = PostActionFrames()
        XCTAssertTrue(frames.request(after: 110, owner: 10, verification: verified))
        let old = try XCTUnwrap(frames.pending)
        XCTAssertTrue(frames.request(after: 130, interrupted: true))
        XCTAssertFalse(frames.awaitingOpen(old))
        frames.finishOpen("open")
        XCTAssertFalse(frames.publish(at: 140, request: old))
        XCTAssertTrue(frames.publish(at: 141, request: frames.pending))
        XCTAssertNil(frames.takeVerification(seq: 4))
    }

    func testRefreshCannotStealOpenEvidenceOrItsContinuation() throws {
        let snapshot = DisplayFrameFence().recordFrame(displayID: 1, displayRect: CGRect(x: 0, y: 0, width: 800, height: 600),
            frameWidth: 800, frameHeight: 600, scale: 1).snapshot
        var baseline = ActionFrameBaseline(cmdID: "open", seq: 3, snapshot: snapshot, pid: 19, grid: [1], epoch: 2)
        baseline.requiredOpenWindow = 42
        var frames = PostActionFrames()
        XCTAssertTrue(frames.request(after: 100, owner: 10, verification: baseline))
        let request = try XCTUnwrap(frames.pending)
        XCTAssertFalse(frames.request(after: 115))
        XCTAssertFalse(frames.requestAfterWake(at: 99))
        XCTAssertFalse(frames.publish(at: 120, request: nil))
        XCTAssertTrue(frames.publish(at: 121, request: request))
        XCTAssertEqual(frames.takeVerification(seq: 4)?.cmdID, "open")
        XCTAssertFalse(frames.request(after: 123))
        XCTAssertFalse(frames.request(after: 124, owner: 10, continuationOf: 3))
        XCTAssertTrue(frames.request(after: 125, owner: 10, continuationOf: 4))
        XCTAssertEqual(frames.verification?.requiredOpenWindow, 42)
        frames.finishOpen("open")
        XCTAssertFalse(frames.publish(at: 129, request: request))
        XCTAssertTrue(frames.request(after: 130))
    }

    func testOpenReceiptCannotSurviveAnActivationAfterTheFirstSample() throws {
        let snapshot = DisplayFrameFence().recordFrame(displayID: 1, displayRect: CGRect(x: 0, y: 0, width: 800, height: 600),
            frameWidth: 800, frameHeight: 600, scale: 1).snapshot
        let baseline = ActionFrameBaseline(cmdID: "open", seq: 3, snapshot: snapshot, pid: 19,
                                           grid: [1], epoch: 2, requiredOpenWindow: 42)
        for waitingForSecond in [false, true] {
            var frames = PostActionFrames()
            XCTAssertTrue(frames.request(after: 100, owner: 10, verification: baseline))
            let still = try XCTUnwrap(frames.pending)
            XCTAssertTrue(frames.publish(at: 110, request: still))
            XCTAssertNotNil(frames.takeVerification(seq: 4))
            if waitingForSecond {
                XCTAssertTrue(frames.request(after: 115, owner: 10, continuationOf: 4))
            }
            var uninterrupted = frames
            // Both foreground changes clear verification, even if focus is
            // already back on the original window before the waiter settles.
            frames.clearVerification()
            frames.clearVerification()
            XCTAssertFalse(frames.finishOpen("open"))
            XCTAssertFalse(uninterrupted.finishOpen("other"))
            XCTAssertTrue(uninterrupted.finishOpen("open"))
            XCTAssertFalse(uninterrupted.finishOpen("open"))
        }
    }

    func testDisplayWakeInvalidatesBothPendingAndPartiallyVerifiedOpens() throws {
        let snapshot = DisplayFrameFence().recordFrame(displayID: 1, displayRect: CGRect(x: 0, y: 0, width: 800, height: 600),
            frameWidth: 800, frameHeight: 600, scale: 1).snapshot
        var baseline = ActionFrameBaseline(cmdID: "open", seq: 3, snapshot: snapshot, pid: 19, grid: [1], epoch: 2)
        baseline.requiredOpenWindow = 42
        for hasFirstSample in [false, true] {
            var frames = PostActionFrames()
            XCTAssertTrue(frames.request(after: 100, owner: 10, verification: baseline))
            let still = try XCTUnwrap(frames.pending)
            if hasFirstSample {
                XCTAssertTrue(frames.publish(at: 110, request: still))
                XCTAssertNotNil(frames.takeVerification(seq: 4))
            }
            XCTAssertTrue(frames.requestAfterWake(at: 120))
            XCTAssertTrue(frames.awaitingWakeFrame)
            XCTAssertFalse(frames.awaitingOpen(still))
            XCTAssertNil(frames.verification)
            XCTAssertFalse(frames.publish(at: 125, request: still))
            XCTAssertFalse(frames.request(after: 130, owner: 10, continuationOf: 4))
            XCTAssertTrue(frames.publish(at: 135, request: nil))
            XCTAssertFalse(frames.awaitingWakeFrame)
        }
    }

    func testSwitchingFoldersInsideSameFinderWindowInvalidatesArrival() throws {
        let first = URL(fileURLWithPath: "/fixture/folder-A", isDirectory: true)
        let second = URL(fileURLWithPath: "/fixture/folder-B", isDirectory: true)
        let handler = WorkspaceOpenReceipt(application: 1, pid: 42, bundleID: "com.apple.finder")
        let proof = WorkspaceOpenVerification(target: .folder(first), expectedBundle: handler.bundleID,
            pid: handler.pid, bundleID: handler.bundleID, windowID: 56, applicationURL: nil, document: first)
        let outcome = handler.outcome(currentPID: 42, activate: true, previous: 1, foreground: 1, verification: proof)
        XCTAssertFalse(outcome.observed.values.contains(where: { $0.contains("folder-A") }))
        let payload = ComputerCommandsPayload(cmdId: "folder", mode: .drive, frameSeq: 2, frameGen: 1,
            cmds: [.init(line: "open", verb: "open", args: [.string(first.path)])])
        let target = try XCTUnwrap(WorkspaceOpenTarget(payload: payload, outcome: outcome))
        XCTAssertTrue(target.accepts(42, windowID: 56))
        XCTAssertTrue(target.verifyDocument { _ in first })
        XCTAssertFalse(target.verifyDocument { _ in second })
        XCTAssertFalse(target.verifyDocument { _ in nil })
    }

    func testRejectedClickDoesNotConsumePageBeforeRetry() {
        let click = ComputerCommandsPayload(cmdId: "click", mode: .drive, frameSeq: 10, frameGen: 1,
            cmds: [.init(line: "click", verb: "click", args: [])])
        for reason in ["stale_context", "stale_display_frame", "stale_lease_epoch", "unknown_element_ref"] {
            XCTAssertFalse(click.consumesPage(.init(ok: false, error: reason, status: .skipped)))
        }
        XCTAssertTrue(click.consumesPage(.init(ok: true)))
        XCTAssertTrue(click.consumesPage(.init(ok: false, code: .effectUnknown)))
        let move = ComputerCommandsPayload(cmdId: "move", mode: .drive, frameSeq: 10, frameGen: 1,
            cmds: [.init(line: "move", verb: "move", args: [])])
        XCTAssertFalse(move.consumesPage(.init(ok: true)))
    }

    func testURLRequiresTheSameHandlerAndExactActivePageWithoutEchoingIt() throws {
        let browser = WorkspaceOpenReceipt(application: "handler", pid: 42, bundleID: "browser")
        func verify(_ address: String?, bundle: String = "browser", window: UInt32? = 56) -> WorkspaceOpenVerification? {
            .init(target: .webURL(page), expectedBundle: browser.bundleID, pid: 42, bundleID: bundle, windowID: window,
                  applicationURL: nil, document: address.flatMap(URL.init(string:)))
        }
        let proof = try XCTUnwrap(verify("HTTPS://EXAMPLE.TEST:8443/Path?q=Value#Anchor"))
        let outcome = browser.outcome(currentPID: 42, activate: true, previous: "handler", foreground: "handler",
                                      verification: proof)
        XCTAssertEqual(outcome.observed, ["via": "workspace", "open": "browser", "open_pid": "42",
                                          "open_window_id": "56", "open_verified": "url"])
        XCTAssertNil(outcome.postState?.focusChanged)
        XCTAssertNil(verify(nil))
        XCTAssertNil(verify(page.absoluteString, bundle: "other"))
        XCTAssertNil(verify(page.absoluteString, window: nil))
        XCTAssertNil(verify(page.absoluteString, window: 0))
        for wrong in ["https://example.test/Path?q=Value#Anchor", "https://example.test:8443/path?q=Value#Anchor",
                      "https://example.test:8443/Path?q=value#Anchor", "https://example.test:8443/Path?q=Value#anchor",
                      "https://example.test:8443/Path/?q=Value#Anchor", "https://other.test:8443/Path?q=Value#Anchor",
                      "http://example.test:8443/Path?q=Value#Anchor", "https://example.test:8443/%50ath?q=Value#Anchor",
                      "chrome-error://chromewebdata/"] {
            XCTAssertNil(verify(wrong))
        }
        let request = ComputerCommandsPayload(cmdId: "open", mode: .drive, frameSeq: 9, frameGen: 1,
            cmds: [.init(line: "open", verb: "open", args: [.string(page.absoluteString)])])
        let target = try XCTUnwrap(WorkspaceOpenTarget(payload: request, outcome: outcome))
        let meta: [String: JSONValue] = ["capture_monotonic_ms": .double(outcome.completedMonotonicMs + 250),
            "capture_bundle_id": .string("browser"), "frontmost_bundle_id": .string("browser"),
            "capture_pid": .int(42), "capture_window_id": .int(56)]
        XCTAssertEqual(target.pageCommand, "open")
        XCTAssertTrue(target.confirmsPage(meta) { $0.verifyDocument { _ in self.page } })
        XCTAssertFalse(target.confirmsPage(meta) { $0.verifyDocument { _ in URL(string: "https://other.test/") } })
        XCTAssertFalse(target.confirmsPage(meta.merging(["capture_window_id": .int(57)]) { _, new in new }) { _ in true })
        XCTAssertTrue(target.accepts(42, windowID: 56))
        XCTAssertFalse(target.accepts(42, windowID: 57))
        let wrongKind = ComputerCommandsPayload(cmdId: "app", mode: .drive, frameSeq: 9, frameGen: 1,
            cmds: [.init(line: "open", verb: "open", args: [.string("Calculator")])])
        XCTAssertNil(WorkspaceOpenTarget(payload: wrongKind, outcome: outcome))
    }

    func testOnlyOneTopLevelPageCanVerifyNavigation() {
        typealias Proof = WorkspaceOpenVerification
        let outer = URL(string: "https://other.test/")!
        let nested = Proof.topLevelPage(in: 1) { node -> Proof.DocumentNode<Int>? in
            switch node {
            case 1: return .children([2])
            case 2: return .page(outer)
            default: return .page(self.page)
            }
        }
        XCTAssertEqual(nested, outer)
        XCTAssertNil(Proof.topLevelPage(in: 1) { $0 == 1 ? .children([2, 3]) : .page(self.page) })
        XCTAssertNil(Proof.topLevelPage(in: 1) { _ in .children([1]) })
        XCTAssertNil(Proof.topLevelPage(in: 1) { _ in nil })
    }

    func testSystemAppAliasCannotBeSatisfiedByAnotherApplication() {
        let notes = CommandExecutionOutcome(ok: true, observed: ["via": "workspace", "open_pid": "42",
            "open": "com.apple.Notes", "open_window_id": "94", "open_verified": "app"],
            postState: .init(appActivated: "com.apple.Notes"))
        func target(_ name: String, id: String = "open") -> WorkspaceOpenTarget? {
            .init(payload: .init(cmdId: id, mode: .drive, frameSeq: 7, frameGen: 1,
                cmds: [.init(line: "open", verb: "open", args: [.string(name)])]), outcome: notes)
        }
        for alias in ["Calculator", "计算器", "Calculator.app", "com.apple.calculator"] {
            XCTAssertNil(target(alias))
        }
        XCTAssertNotNil(target("备忘录"))
        XCTAssertNotNil(target("Notes.app"))
        XCTAssertNil(target("Notes", id: ""))
    }

    func testMultipleInstallationsAndRunningInstancesAreAmbiguousBeforeLaunch() throws {
        let expected = "com.apple.calculator"
        let application = URL(fileURLWithPath: "/fixture/Calculator.app")
        let installed = WorkspaceApplication(url: application, bundleID: expected, pid: nil)
        let live = WorkspaceApplication(url: application, bundleID: expected, pid: 42)
        let otherInstance = WorkspaceApplication(url: application, bundleID: expected, pid: 41)
        let otherCopy = WorkspaceApplication(url: URL(fileURLWithPath: "/fixture/other/Calculator.app"),
                                             bundleID: expected, pid: nil)
        let wrongBundle = WorkspaceApplication(url: otherCopy.url, bundleID: "app.unrelated", pid: 17)
        XCTAssertEqual(try WorkspaceApplication.choose([live, installed, wrongBundle], requiredBundle: expected)?.pid, 42)
        XCTAssertNil(try WorkspaceApplication.choose([wrongBundle], requiredBundle: expected))
        XCTAssertThrowsError(try WorkspaceApplication.choose([live, otherInstance], requiredBundle: expected))
        XCTAssertThrowsError(try WorkspaceApplication.choose([live, otherCopy], requiredBundle: expected))
        XCTAssertThrowsError(try WorkspaceApplication.choose([live, wrongBundle], requiredBundle: nil))
    }

    func testReusedAppWindowRequiresMatchingApplicationAndANewFrame() throws {
        let requested = URL(fileURLWithPath: "/fixture/Calculator.app")
        let handler = WorkspaceOpenReceipt(application: 7, pid: 42, bundleID: "com.apple.calculator")
        func proof(_ actual: URL) -> WorkspaceOpenVerification? {
            .init(target: .app(requested), expectedBundle: handler.bundleID, pid: 42,
                  bundleID: handler.bundleID, windowID: 94, applicationURL: actual, document: nil)
        }
        XCTAssertNil(proof(URL(fileURLWithPath: "/fixture/Other/Calculator.app")))
        let result = handler.outcome(currentPID: 42, activate: true, previous: 7, foreground: 7,
                                     verification: proof(requested))
        let request = ComputerCommandsPayload(cmdId: "app", mode: .drive, frameSeq: 9, frameGen: 1,
            cmds: [.init(line: "open", verb: "open", args: [.string("Calculator")])])
        let target = try XCTUnwrap(WorkspaceOpenTarget(payload: request, outcome: result))
        let snapshot = DisplayFrameFence().recordFrame(displayID: 1, displayRect: .zero, frameWidth: 8,
                                                       frameHeight: 8, scale: 1).snapshot
        let grid = [UInt8](repeating: 17, count: 64)
        let baseline = ActionFrameBaseline(cmdID: "app", seq: 9, snapshot: snapshot, pid: 42, grid: grid, epoch: 1)
        let waiter = try XCTUnwrap(target.waiter(baseline: baseline, generation: 1))
        let now = result.completedMonotonicMs
        XCTAssertFalse(waiter.publish(grid: grid, seq: 9, generation: 1, capturedAt: now + 1))
        XCTAssertFalse(waiter.publish(grid: grid, seq: 10, generation: 1, capturedAt: now - 1))
        XCTAssertTrue(waiter.publish(grid: grid, seq: 11, generation: 1, capturedAt: now + 2))
        XCTAssertFalse(waiter.publish(grid: grid, seq: 12, generation: 1, capturedAt: now + 3))
        let post = waiter.enrich(result.postState, decision: waiter.wait())
        XCTAssertEqual(post.settledFrameSeq, 12)
        XCTAssertNil(post.windowOpened)
    }

    func testLiveProcessAndUnverifiedWindowCannotCompleteOpen() {
        let app = WorkspaceOpenReceipt(application: 1, pid: 42, bundleID: "com.apple.calculator")
        XCTAssertTrue(SkydiveProtocolConstants.companionCapabilities.contains("open_verified_v1"))
        for front in [nil, 1, 2] {
            let result = app.outcome(currentPID: 42, activate: true, previous: 2, foreground: front)
            XCTAssertFalse(result.ok)
            XCTAssertEqual(result.code, .effectUnknown)
            XCTAssertTrue(result.observed.isEmpty)
        }
        let payload = ComputerCommandsPayload(cmdId: "c", mode: .drive, frameSeq: 1, frameGen: 1,
            cmds: [.init(line: "open Calculator", verb: "open", args: [.string("Calculator")])])
        let legacy = CommandExecutionOutcome(ok: true, observed: ["via": "workspace", "open_pid": "42",
            "open": "com.apple.calculator"], postState: .init(appActivated: "com.apple.calculator"))
        XCTAssertNil(WorkspaceOpenTarget(payload: payload, outcome: legacy))
    }
}
