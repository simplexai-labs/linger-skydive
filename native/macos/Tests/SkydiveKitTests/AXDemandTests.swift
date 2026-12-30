import Foundation
import XCTest
@testable import SkydiveKit

final class AXDemandTests: XCTestCase {
    private let target = AXObservationQueue.Target(bundleID: "test.app", pid: 42, background: false)

    func testMutedRecoveryRequiresANewOrdinaryFrameAndNeverUnlocksOnDiscovery() {
        var privacy = VoicePrivacy()
        privacy.suppress(at: 20)
        XCTAssertFalse(privacy.allowsRedaction(.secondary))
        XCTAssertFalse(privacy.allowsRedaction(.auxiliary))
        XCTAssertFalse(privacy.allowsRedaction(.frame(at: 21, request: .inspect(id: "same", tier: .standard))))
        XCTAssertFalse(privacy.allowsRedaction(.frame(at: nil, request: nil)))
        XCTAssertFalse(privacy.allowsRedaction(.frame(at: 20, request: nil)))
        XCTAssertTrue(privacy.allowsRedaction(.frame(at: 21, request: .postAction(afterMs: 20))))
        XCTAssertTrue(privacy.blocked)
        privacy.enter(.locked)
        XCTAssertFalse(privacy.allowsRedaction(.ordinary(sampledAt: 24)))
        privacy.leave(.locked, at: 25)
        XCTAssertFalse(privacy.allowsRedaction(.ordinary(sampledAt: 24)))
        XCTAssertTrue(privacy.allowsRedaction(.frame(at: 26, request: nil)))
        privacy.observe(["capture_monotonic_ms": .double(26), "secure_input": .bool(true)])
        XCTAssertTrue(privacy.blocked)
        privacy.observe(["capture_monotonic_ms": .double(27), "tile_budget_tier": .string("standard")])
        XCTAssertFalse(privacy.blocked)
        XCTAssertTrue(privacy.allowsRedaction(.auxiliary))
        XCTAssertFalse(privacy.allowsRedaction(.secondary))
    }

    func testLegacyMaskCannotLiftPrivacyWithDelayedOrAuxiliaryPixels() throws {
        let client = SkydiveCoordinator(socketPath: "/tmp/offline", authToken: "fixture", shouldExitOnStop: false)
        func prepare(_ use: ScreenCaptureManager.RedactionUse) -> ScreenCaptureManager.Redaction? {
            client.captureRedaction(pid: 42, access: .unrestricted, use: use)
        }
        let queued = try XCTUnwrap(prepare(.frame(at: nil, request: nil)))
        XCTAssertTrue(queued.valid())
        XCTAssertNotNil(prepare(.secondary))
        client.suppressMicForPrivacyForTesting()
        XCTAssertFalse(queued.valid())
        XCTAssertNil(prepare(.frame(at: nil, request: nil)))
        XCTAssertNil(prepare(.frame(at: 0, request: nil)))
        XCTAssertNil(prepare(.auxiliary))
        XCTAssertNil(prepare(.secondary))
        let fresh = SkydiveProtocolConstants.monotonicNowMs() + 1
        XCTAssertNil(prepare(.frame(at: fresh, request: .inspect(id: "test", tier: .standard))))
        let next = try XCTUnwrap(prepare(.ordinary(sampledAt: fresh)))
        XCTAssertTrue(next.valid())
        client.suppressMicForPrivacyForTesting()
        XCTAssertFalse(next.valid())
    }

    func testOnlyNegotiatedDriveCanSuppressAutomaticTables() {
        for negotiated in [true, false] {
            for drive in [true, false] {
                let policy = AXDemand(negotiated: negotiated, drive: drive)
                for reason: AXDemand.Reason in [.frame, .inspect, .event, .coverage] {
                    XCTAssertEqual(policy.allows(reason, background: false), !negotiated || !drive)
                    XCTAssertTrue(policy.allows(reason, background: true))
                }
                XCTAssertTrue(policy.allows(.explicit, background: false))
            }
        }
    }

    func testDelayedRequestCannotFollowANewFrameOrAnInvalidatedGeneration() throws {
        let policy = AXDemand(negotiated: true, drive: true)
        var queue = AXObservationQueue()
        let request = try XCTUnwrap(queue.enqueue(frameSeq: 5, captureMs: 10, target: target))
        XCTAssertTrue(policy.accepts(request, requested: request))
        let invalid = try XCTUnwrap(queue.invalidate(pid: 42))
        XCTAssertFalse(policy.accepts(invalid, requested: request))
        let next = try XCTUnwrap(queue.enqueue(frameSeq: 6, captureMs: 12, target: target))
        XCTAssertFalse(policy.accepts(next, requested: invalid))
        XCTAssertNil(queue.rescan(frameSeq: 5))
        XCTAssertEqual(queue.rescan(frameSeq: 6), next)
        queue.didAct(at: 13)
        XCTAssertNil(queue.rescan(frameSeq: 6))
    }

    func testEachNewAnchorNotifiesEvenIfPreviousFrameNeverPublished() throws {
        var queue = AXObservationQueue()
        _ = try XCTUnwrap(queue.enqueue(frameSeq: 1, captureMs: 10, target: target))
        XCTAssertNotNil(queue.invalidate(pid: 42))
        XCTAssertNil(queue.invalidate(pid: 42))
        _ = try XCTUnwrap(queue.enqueue(frameSeq: 2, captureMs: 12, target: target))
        XCTAssertTrue(queue.dirty)
        XCTAssertNotNil(queue.invalidate(pid: 42))
        let explicit = try XCTUnwrap(queue.rescan(frameSeq: 2))
        XCTAssertNotNil(queue.invalidate(pid: 42))
        XCTAssertNotEqual(queue.latest, explicit)
    }

    private let access = AXWindowAccess.unrestricted
    private let rect = CGRect(x: 3, y: 8, width: 150, height: 30)

    func testWindowSwitchAndResetRetireEveryOldMaskAndOutstandingTicket() {
        let state = AXPrivacyCoverage()
        guard case .start(let a) = state.lookup(pid: 42, access: access, complete: true) else { return XCTFail() }
        XCTAssertTrue(state.finish(a, rectangles: [rect], complete: true))
        guard case .ready(let old) = state.lookup(pid: 42, access: access, complete: true),
              case .start(let b) = state.lookup(pid: 99, access: access, complete: true) else { return XCTFail() }
        XCTAssertFalse(state.valid(old, access: access))
        XCTAssertTrue(state.finish(b, rectangles: [], complete: true))
        guard case .ready(let fresh) = state.lookup(pid: 99, access: access, complete: true) else { return XCTFail() }
        XCTAssertTrue(fresh.rectangles.isEmpty)
        XCTAssertFalse(state.valid(fresh, access: AXWindowAccess()))
        state.reset()
        XCTAssertFalse(state.valid(fresh, access: access))
        guard case .start(let next) = state.lookup(pid: 42, access: access, complete: true) else { return XCTFail() }
        state.reset()
        XCTAssertFalse(state.finish(next, rectangles: [rect], complete: true))
    }

    func testPartialAndFullRegistrationExpireFromDiscoveryNotLastUse() {
        for complete in [true, false] {
            let state = AXPrivacyCoverage()
            let deadline = complete ? 2.0 : 0.5
            guard case .start(let t) = state.lookup(pid: 42, access: access, complete: complete, now: 0)
            else { return XCTFail() }
            XCTAssertTrue(state.finish(t, rectangles: [], complete: complete, now: 0))
            guard case .ready(let snapshot) = state.lookup(pid: 42, access: access, complete: complete, now: deadline - 0.01),
                  case .start = state.lookup(pid: 42, access: access, complete: complete, now: deadline)
            else { return XCTFail() }
            XCTAssertFalse(state.valid(snapshot, access: access, now: deadline))
        }
    }

    func testResizeDuringDiscoveryCoalescesAndRevocationRejectsLateResults() {
        let state = AXPrivacyCoverage()
        guard case .start(let ticket) = state.lookup(pid: 42, access: access, complete: true) else { return XCTFail() }
        for _ in 0..<100 {
            state.invalidate(pid: 42)
            guard case .pending = state.lookup(pid: 42, access: access, complete: true) else { return XCTFail() }
        }
        XCTAssertFalse(state.isCurrent(ticket))
        XCTAssertTrue(state.finish(ticket, rectangles: [], complete: true))
        guard case .start(let replacement) = state.lookup(pid: 42, access: access, complete: true) else { return XCTFail() }
        XCTAssertTrue(state.permissionChanged(trusted: false))
        XCTAssertFalse(state.permissionChanged(trusted: false))
        XCTAssertFalse(state.finish(replacement, rectangles: [], complete: true))
        guard case .pending = state.lookup(pid: 42, access: access, complete: true) else { return XCTFail() }
        XCTAssertTrue(state.permissionChanged(trusted: true))
        guard case .start = state.lookup(pid: 42, access: access, complete: true) else { return XCTFail() }
    }

    func testFailedDiscoveryNeverYieldsAnEmptyProof() {
        let state = AXPrivacyCoverage()
        guard case .start(let t) = state.lookup(pid: 42, access: access, complete: true, now: 0) else { return XCTFail() }
        XCTAssertFalse(state.finish(t, rectangles: nil, complete: true, now: 0))
        guard case .pending = state.lookup(pid: 42, access: access, complete: true, now: 0.1),
              case .start = state.lookup(pid: 42, access: access, complete: true, now: 0.3) else { return XCTFail() }
    }

    func testSheetLinksAndEmptyDialogFallback() {
        let window = AXChildLinks.expand(role: "AXWindow", children: [1], sheets: { [1, 2] },
                                         contents: { [] }, visible: { [] }, focused: { nil })
        XCTAssertEqual(window, [1, 2])
        for role in ["AXSheet", "AXDialog"] {
            for source in 0...2 {
                let found = AXChildLinks.expand(role: role, children: [], sheets: { [] },
                    contents: { source == 0 ? [0] : [] }, visible: { source == 1 ? [1] : [] }, focused: { 2 })
                XCTAssertEqual(found, [source])
            }
        }
    }

    func testDeepWideTreesDoNotInheritActionTableTruncation() {
        let result = AXPrivacyWalk.collect(roots: [0], current: { true }, bounds: { $0 == 1500 ? rect : .zero }) { i in
            if i == 0 { return .children(Array(1...1400), clips: true) }
            if i < 1400 { return .children([], clips: false) }
            if i == 1500 { return .sensitive }
            return .children([i + 1], clips: false)
        }
        XCTAssertEqual(result, [rect])
    }

    func testTransientFailureRetriesOnlyTheUnreadableNode() {
        var visits: [Int] = []
        let result = AXPrivacyWalk.collect(roots: [0], current: { true }, bounds: { _ in rect }) { i in
            visits.append(i)
            if i == 0 { return .children([1], clips: false) }
            return visits.count == 2 ? .unknown : .sensitive
        }
        XCTAssertEqual(visits, [0, 1, 1])
        XCTAssertEqual(result, [rect])
    }

    func testUncertainSubtreeCoversOnlyItsViewportOrRejectsFrame() {
        let result = AXPrivacyWalk.collect(roots: [0], current: { true }, bounds: { $0 == 1 ? rect : .zero }) { i in
            i == 2 ? .unknown : .children([i + 1], clips: true)
        }
        XCTAssertEqual(result, [rect])
        XCTAssertNil(AXPrivacyWalk.collect(roots: [0], current: { true }, bounds: { _ in rect }, read: { _ in .unknown }))
        XCTAssertNil(AXPrivacyWalk.collect(roots: [0], current: { false }, bounds: { _ in rect }, read: { _ in .sensitive }))
    }
}
