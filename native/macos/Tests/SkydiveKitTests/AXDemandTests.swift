import Foundation
import XCTest
@testable import SkydiveKit

final class AXDemandTests: XCTestCase {
    private let target = AXObservationQueue.Target(bundleID: "test.app", pid: 42, background: false)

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

    func testProactiveRefreshPreservesConcurrentCapturesOnlyUntilTheirOriginalExpiry() {
        for complete in [false, true] {
            let state = AXPrivacyCoverage()
            let expiry = complete ? 2.0 : 0.5
            guard case .start(let first) = state.lookup(pid: 42, access: access, complete: complete, now: 0),
                  state.finish(first, rectangles: [rect], complete: complete, now: 0),
                  case .ready(let old) = state.lookup(pid: 42, access: access, complete: complete,
                                                     minRemainingLifetime: 0.26, now: expiry - 0.27),
                  case .start(let next) = state.lookup(pid: 42, access: access, complete: complete,
                                                       minRemainingLifetime: 0.26, now: expiry - 0.25)
            else { return XCTFail() }

            XCTAssertTrue(state.valid(old, access: access, now: expiry - 0.24))
            guard case .ready = state.lookup(pid: 42, access: access, complete: complete, now: expiry - 0.23),
                  case .pending(next) = state.lookup(pid: 42, access: access, complete: complete,
                                                     minRemainingLifetime: 0.26, now: expiry - 0.22)
            else { return XCTFail() }
            XCTAssertTrue(state.finish(next, rectangles: [rect], complete: complete, now: expiry - 0.2))
            XCTAssertTrue(state.valid(old, access: access, now: expiry - 0.1))
            XCTAssertFalse(state.valid(old, access: access, now: expiry))
            guard case .ready = state.lookup(pid: 42, access: access, complete: complete, now: expiry)
            else { return XCTFail() }
        }
    }

    func testProactiveRefreshCannotReviveRevokedOrChangedMasks() {
        enum Change: CaseIterable { case masks, failure, invalidation, permission, pid, filter }
        for change in Change.allCases {
            let state = AXPrivacyCoverage()
            guard case .start(let first) = state.lookup(pid: 42, access: access, complete: false, now: 0),
                  state.finish(first, rectangles: [rect], complete: false, now: 0),
                  case .ready(let old) = state.lookup(pid: 42, access: access, complete: false, now: 0.1),
                  case .start(let next) = state.lookup(pid: 42, access: access, complete: false,
                                                       minRemainingLifetime: 0.26, now: 0.25)
            else { return XCTFail() }
            switch change {
            case .masks, .failure: break
            case .invalidation: state.invalidate(pid: 42)
            case .permission: _ = state.permissionChanged(trusted: false)
            case .pid: _ = state.lookup(pid: 43, access: access, complete: false, now: 0.26)
            case .filter: _ = state.lookup(pid: 42, access: AXWindowAccess(), complete: false, now: 0.26)
            }
            let fields: [CGRect]? = change == .failure ? nil : (change == .masks ? [] : [rect])
            _ = state.finish(next, rectangles: fields, complete: false, now: 0.27)
            XCTAssertFalse(state.valid(old, access: access, now: 0.28))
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

    func testWaitUntilIdleHandlesPreSettledTicketAsyncFinishAndBackoff() {
        let state = AXPrivacyCoverage()

        // Fast completion before waitUntilIdle is entered must not lose a wakeup.
        guard case .start(let fast) = state.lookup(pid: 42, access: access, complete: true, now: 0) else { return XCTFail() }
        XCTAssertTrue(state.finish(fast, rectangles: [rect], complete: true, now: 0.001))
        XCTAssertTrue(state.waitUntilIdle(for: fast, deadline: .now() + .milliseconds(50)))
        guard case .ready(let fastSnap) = state.lookup(pid: 42, access: access, complete: true, now: 0.002) else {
            return XCTFail("Expected ready snapshot after pre-settled ticket")
        }
        XCTAssertEqual(fastSnap.rectangles, [rect])

        // Async completion wakes waiters (including a second caller that saw .pending(ticket)).
        state.invalidate(pid: 42)
        guard case .start(let t) = state.lookup(pid: 42, access: access, complete: true, now: 0.01),
              case .pending(let seen) = state.lookup(pid: 42, access: access, complete: true, now: 0.01),
              seen == t else { return XCTFail() }
        DispatchQueue.global(qos: .userInitiated).asyncAfter(deadline: .now() + .milliseconds(15)) {
            _ = state.finish(t, rectangles: [self.rect], complete: true, now: 0.02)
        }
        XCTAssertTrue(state.waitUntilIdle(for: t, deadline: .now() + .milliseconds(250)))
        guard case .ready(let snapshot) = state.lookup(pid: 42, access: access, complete: true, now: 0.03) else {
            return XCTFail("Expected ready snapshot after waitUntilIdle")
        }
        XCTAssertEqual(snapshot.rectangles, [rect])

        // A nearly-expired snapshot refreshes proactively when minRemainingLifetime exceeds remaining TTL.
        guard case .start(let refresh) = state.lookup(pid: 42, access: access, complete: false,
                                                      minRemainingLifetime: 0.26, now: 0.30) else {
            return XCTFail("Expected proactive refresh when remaining TTL is below minRemainingLifetime")
        }
        XCTAssertTrue(state.finish(refresh, rectangles: [rect], complete: false, now: 0.31))
        guard case .ready = state.lookup(pid: 42, access: access, complete: false,
                                         minRemainingLifetime: 0.26, now: 0.32) else {
            return XCTFail("Expected fresh snapshot to satisfy minRemainingLifetime")
        }

        // After a failed discovery sets retryAfter backoff, lookup returns .pending(nil) so callers fail closed immediately.
        state.invalidate(pid: 42)
        guard case .start(let failed) = state.lookup(pid: 42, access: access, complete: true, now: 0.35) else { return XCTFail() }
        XCTAssertFalse(state.finish(failed, rectangles: nil, complete: true, now: 0.36))
        guard case .pending(nil) = state.lookup(pid: 42, access: access, complete: true, now: 0.40) else {
            return XCTFail("Expected .pending(nil) during retryAfter backoff")
        }
    }

    func testOnlyLateSuccessfulDiscoveryResumesATimedOutStillOnce() {
        let state = AXPrivacyCoverage()
        let retry = DispatchSemaphore(value: 0)
        guard case .start(let ticket) = state.lookup(pid: 42, access: access, complete: false)
        else { return XCTFail() }
        XCTAssertFalse(state.waitUntilIdle(for: ticket, deadline: .now()) { retry.signal() })
        XCTAssertEqual(retry.wait(timeout: .now()), .timedOut)
        // A targeted retry replaces the generic warmup and runs outside the AX lock.
        XCTAssertFalse(state.finish(ticket, rectangles: [rect], complete: false))
        XCTAssertEqual(retry.wait(timeout: .now()), .success)
        XCTAssertFalse(state.finish(ticket, rectangles: [rect], complete: false))
        XCTAssertTrue(state.waitUntilIdle(for: ticket, deadline: .now() + .seconds(1)) { retry.signal() })
        XCTAssertEqual(retry.wait(timeout: .now()), .timedOut)
    }

    func testAlreadyCommittedDiscoveryResumesAStillThatMissedItsDeadline() {
        let state = AXPrivacyCoverage()
        let retry = DispatchSemaphore(value: 0)
        guard case .start(let ticket) = state.lookup(pid: 42, access: access, complete: false)
        else { return XCTFail() }
        XCTAssertTrue(state.finish(ticket, rectangles: [rect], complete: false))
        XCTAssertFalse(state.waitUntilIdle(for: ticket, deadline: .now()) { retry.signal() })
        XCTAssertEqual(retry.wait(timeout: .now()), .success)
    }

    func testLateStillRetryDoesNotSurviveFailureInvalidationOrReset() {
        for reason in ["failure", "invalidate", "reset"] {
            let state = AXPrivacyCoverage()
            let retry = DispatchSemaphore(value: 0)
            guard case .start(let ticket) = state.lookup(pid: 42, access: access, complete: false)
            else { return XCTFail() }
            XCTAssertFalse(state.waitUntilIdle(for: ticket, deadline: .now()) { retry.signal() })
            if reason == "invalidate" { state.invalidate(pid: 42) }
            if reason == "reset" { state.reset() }
            _ = state.finish(ticket, rectangles: reason == "failure" ? nil : [rect], complete: false)
            state.reset()
            guard case .start(let next) = state.lookup(pid: 42, access: access, complete: false)
            else { return XCTFail() }
            XCTAssertTrue(state.finish(next, rectangles: [rect], complete: false))
            XCTAssertEqual(retry.wait(timeout: .now()), .timedOut)
        }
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
