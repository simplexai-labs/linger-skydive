import ApplicationServices
import XCTest
@testable import SkydiveKit

final class WebObservationTests: XCTestCase {
    func testDuplicateIdentityKeysRemainStableAcrossObservations() {
        var mapper = AXStableIDMapper()
        let first = mapper.assignIDs(pid: 10, identityKeys: ["same", "same"])
        let second = mapper.assignIDs(pid: 10, identityKeys: ["same", "same"])
        XCTAssertEqual(first.ids, [1, 2])
        XCTAssertEqual(second.ids, first.ids)
    }

    func testSameHashKeepsItsOwnHandleWhenOrderChangesAndNeverReusesRemovedId() {
        var mapper = AXStableIDMapper()
        // Inert AX references only. No property reads or desktop events.
        let a = AXUIElementCreateApplication(90_001)
        let b = AXUIElementCreateApplication(90_002)
        func ids(_ elements: [AXUIElement]) -> [Int] {
            mapper.assignIDs(pid: 10, identityKeys: elements.map { _ in "same-bucket" }, elements: elements).ids
        }
        XCTAssertEqual(ids([a, b]), [1, 2])
        XCTAssertEqual(ids([b, a]), [2, 1])
        XCTAssertEqual(ids([b]), [2])
        XCTAssertEqual(ids([a, b]), [3, 2])
        XCTAssertTrue(mapper.assignIDs(pid: 11, identityKeys: ["same-bucket"], elements: [a]).isKeyframe)
    }

    func testWideWebTreeFindsVisibleBranchesWithoutBypassingParents() {
        let children = Array(1...120)
        var reads: [Int: Int] = [:]
        let branch = AXTraversal.children(of: 0, nodes: children, depth: 2, query: { [201, 202] }) { node in
            reads[node, default: 0] += 1
            return node > 200 ? 97 : 0
        }
        XCTAssertEqual(branch.nodes.first, 97)
        XCTAssertFalse(branch.nodes.contains(201))
        XCTAssertEqual(reads[97], 1)
        XCTAssertTrue(branch.truncated)
        XCTAssertTrue(Set(1...96).isSubset(of: branch.nodes))
    }

    func testUnsafeOrUnsupportedSearchFallsBackToTheCheckedWalk() {
        let original = Array(1...96)
        let children = Array(1...99)
        let results: [[Int]?] = [nil, [], [97, 97], [97, 400], [97, 401], [97, 402]]
        for hits in results {
            let branch = AXTraversal.children(of: 0, nodes: children, depth: 2, query: { hits }) { node in
                switch node {
                case 400: return nil   // hidden, excluded or secure
                case 401: return 401   // cycle
                case 402: return 403   // different subtree
                default: return 0
                }
            }
            XCTAssertTrue(branch.truncated)
            XCTAssertEqual(branch.nodes, original)
        }
    }

    func testExpandedTraversalIncludesTheTailAndRetainsTruncationGuards() {
        func walk(_ count: Int, expanded: Bool, depth: Int = 2) -> (nodes: [Int], truncated: Bool) {
            AXTraversal.children(of: 0, nodes: Array(1...count), depth: depth, expanded: expanded,
                                 query: { nil }, checkedParent: { _ in nil })
        }
        XCTAssertTrue(walk(301, expanded: false).truncated)
        XCTAssertEqual(walk(301, expanded: false).nodes.count, 96)
        XCTAssertEqual(walk(301, expanded: true).nodes.last, 301)
        XCTAssertFalse(walk(512, expanded: true).truncated)
        XCTAssertTrue(walk(513, expanded: true).truncated)
        XCTAssertTrue(walk(301, expanded: true, depth: 18).truncated)
    }

    func testDepthBudgetReportsTruncationAndDoesNotProbeBeyondBoundary() {
        for depth in [17, 18] {
            let branch = AXTraversal.children(of: 0, nodes: [1], depth: depth, query: {
                XCTFail("No wide branch"); return nil
            }, checkedParent: { _ in XCTFail("No parent query"); return nil })
            XCTAssertEqual(branch.truncated, depth == 18)
            XCTAssertEqual(branch.nodes, depth == 18 ? [] : [1])
        }
        let empty = AXTraversal.children(of: 0, nodes: [], depth: 18, query: { nil }, checkedParent: { _ in nil })
        XCTAssertFalse(empty.truncated)
    }

    func testOnlyExplicitPressTargetsCanArmTheWebWaiter() {
        func candidate(_ verb: String, ref: ElementRef? = nil, labels: Bool = false) -> ComputerCommand? {
            let command = ComputerCommand(line: verb, verb: verb, element: ref, readLabelsAfter: labels)
            return ComputerCommandsPayload(cmdId: "test", mode: .drive, frameSeq: 3, frameGen: 4,
                                           cmds: [command]).settlingCommand
        }
        let ref = ElementRef(tableId: "pinned", index: 1)
        XCTAssertEqual(candidate("press", ref: ref)?.element, ref)
        XCTAssertNil(candidate("press"))
        XCTAssertNil(candidate("hold"))
        XCTAssertNil(candidate("steer"))
        XCTAssertNil(candidate("click", ref: ref, labels: true))
        XCTAssertNil(candidate("click", ref: ElementRef(tableId: "pinned", index: 1, cueIndex: 2)))
        XCTAssertEqual(ActionSettlerStateMachine.recommendedTimeoutMs(verb: "press", isWebArea: true), 380)
        XCTAssertEqual(ActionSettlerStateMachine.recommendedTimeoutMs(verb: "click"), 180)
    }

    func testPageEvidenceIgnoresQueryFragmentAndMissingProperties() {
        let before = WebActionState(document: URL(string: "https://example.org/start?q=one#top"), selected: true)
        let transient = WebActionState(document: URL(string: "https://example.org/start?q=two#bottom"))
        XCTAssertFalse(transient.changed(from: before))
        XCTAssertFalse(WebActionState(document: URL(string: "file:///other")).changed(from: before))
        XCTAssertTrue(WebActionState(document: URL(string: "https://example.org/end")).changed(from: before))
        XCTAssertTrue(WebActionState(selected: false).changed(from: before))
        XCTAssertFalse(WebActionState(expanded: true).changed(from: before))
    }

    private func makeWaiter(read: @escaping () -> WebActionState?) -> ActionReceiptWaiter {
        let arm = PreArmedActionSettler(cmdId: "web", cancelGeneration: 3, preActionFrameSeq: 9,
            baselineGrid: [1], targetPID: 42, armedAtMs: 900, timeoutMs: 380)
        return ActionReceiptWaiter(frameGen: 5, settler: arm,
            web: WebActionProbe(initial: WebActionState(selected: false), read: read))
    }

    func testPopupAndAnimationsDoNotSettleWebActionBeforeItsTargetChanges() {
        var selected = false
        var reads = 0
        let waiter = makeWaiter {
            reads += 1
            return WebActionState(selected: selected)
        }
        waiter.observe(.init(pid: 42, kind: .focusChanged, timestampMs: 911))
        waiter.observe(.init(pid: 41, kind: .valueChanged, timestampMs: 912))
        waiter.observe(.init(pid: 42, kind: .valueChanged, timestampMs: 913, matchesActionTarget: false))
        XCTAssertFalse(waiter.publish(grid: [100], seq: 10, generation: 5, capturedAt: 980))
        waiter.completed(at: 1_000)
        XCTAssertFalse(waiter.publish(grid: [100], seq: 11, generation: 5, capturedAt: 999))
        XCTAssertFalse(waiter.publish(grid: [100], seq: 9, generation: 5, capturedAt: 1_010))
        XCTAssertEqual(reads, 0)
        XCTAssertFalse(waiter.publish(grid: [100], seq: 12, generation: 5, capturedAt: 1_040))
        XCTAssertFalse(waiter.publish(grid: [100], seq: 13, generation: 5, capturedAt: 1_080))
        selected = true
        XCTAssertTrue(waiter.publish(grid: [100], seq: 14, generation: 5, capturedAt: 1_220))
        XCTAssertFalse(waiter.publish(grid: [100], seq: 14, generation: 5, capturedAt: 1_230))
        XCTAssertFalse(waiter.publish(grid: [100], seq: 15, generation: 5, capturedAt: 1_260))
        XCTAssertEqual(waiter.wait(), .settled(reason: .axAndFrames, settledFrameSeq: 15, settleMs: 260))
    }

    func testWebEvidenceMustMatchBothFramesAndCannotSurviveCancellation() {
        var sample: WebActionState? = .init(selected: true)
        let waiter = makeWaiter { sample }
        waiter.completed(at: 1_000)
        XCTAssertTrue(waiter.publish(grid: [1], seq: 11, generation: 5, capturedAt: 1_050))
        sample = nil
        XCTAssertFalse(waiter.publish(grid: [1], seq: 12, generation: 5, capturedAt: 1_090))
        sample = .init(selected: true)
        XCTAssertTrue(waiter.publish(grid: [1], seq: 13, generation: 5, capturedAt: 1_130))
        waiter.cancel()
        XCTAssertFalse(waiter.publish(grid: [1], seq: 14, generation: 5, capturedAt: 1_170))
        XCTAssertEqual(waiter.wait(), .pending)
    }

    func testValueEventRequiresBoundElementAndFreshPostActionPair() {
        let observer = AXObserverMonitor()
        let target = AXUIElementCreateApplication(90_003)
        let other = AXUIElementCreateApplication(90_004)
        observer.setActionTargetElement(target)
        XCTAssertTrue(observer.matchesActionTarget(target))
        XCTAssertFalse(observer.matchesActionTarget(other))
        observer.setActionTargetElement(nil)
        XCTAssertFalse(observer.matchesActionTarget(target))

        let waiter = makeWaiter { WebActionState(selected: false) }
        waiter.observe(.init(pid: 42, kind: .valueChanged, timestampMs: 922))
        waiter.completed(at: 1_000)
        XCTAssertTrue(waiter.publish(grid: [1], seq: 10, generation: 5, capturedAt: 1_050))
        XCTAssertFalse(waiter.publish(grid: [1], seq: 11, generation: 5, capturedAt: 1_090))
        let decision = waiter.wait()
        XCTAssertEqual(decision, .settled(reason: .axAndFrames, settledFrameSeq: 11, settleMs: 90))
        XCTAssertTrue(waiter.enrich(nil, decision: decision).valueChanged == true)
    }
}
