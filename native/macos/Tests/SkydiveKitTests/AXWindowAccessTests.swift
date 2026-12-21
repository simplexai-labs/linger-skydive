import CoreGraphics
import XCTest
@testable import SkydiveKit

final class AXWindowAccessTests: XCTestCase {
    private let pid: pid_t = 42
    private let access = AXWindowAccess(epoch: 7, excludedIDs: [102], excludedPIDs: [55],
                                        owners: [101: 42, 102: 42, 103: 99])

    func testExcludedFocusedAndMainWindowDoesNotContributeTitleButtonOrActionHandle() throws {
        let ids: [String: CGWindowID] = ["A": 101, "B": 102]
        func window(_ name: String, button: Int) -> AXRawNode {
            AXRawNode(role: "AXWindow", name: "Title \(name)", bounds: [0, 0, 320, 240], children: [
                AXRawNode(role: "AXButton", name: "Unique button \(name)", bounds: [30, 40, 60, 28],
                          actions: ["AXPress"], sourceIndex: button),
            ])
        }
        let windows = ["A": window("A", button: 11), "B": window("B", button: 22)]
        let roots = access.roots(pid: pid, application: "app", focused: "B", main: "B",
                                 windows: ["B", "A", "A"], windowID: { ids[$0] })
        XCTAssertEqual(roots, ["A"])
        let windowNodes = roots.compactMap { windows[$0] }
        let tree = try XCTUnwrap(AXTreeCompactor.compact(root: .init(role: "AXApplication", name: "",
                                                                     children: windowNodes)))
        let entries = AXSecurityFilter.flatten(root: tree).entries
        XCTAssertEqual(entries.filter { $0.role == "AXWindow" }.map(\.name), ["Title A"])
        XCTAssertEqual(entries.filter { $0.role == "AXButton" }.map(\.name), ["Unique button A"])
        XCTAssertEqual(tree.children.flatMap(\.children).compactMap(\.sourceIndex), [11])
        XCTAssertTrue(access.permits(pid: pid, windowID: 101))
        XCTAssertFalse(access.permits(pid: pid, windowID: 102))
        XCTAssertFalse(access.permits(pid: pid, windowID: 103))
        XCTAssertFalse(access.permits(pid: pid, windowID: nil))
    }

    func testUnknownIdentityAndMissingRootCannotFallBackToApplicationOrAnotherProcess() {
        let candidates: [[CGWindowID]] = [[], [102], [103], [101, 0], [101, 999]]
        for windows in candidates {
            let roots = access.roots(pid: pid, application: 100, focused: nil, main: nil, windows: windows,
                                     windowID: { $0 == 999 ? nil : $0 })
            XCTAssertTrue(roots.isEmpty)
        }
        XCTAssertTrue(access.roots(pid: 55, application: 1, focused: 2, main: 3, windows: [4],
                                   windowID: { _ in XCTFail("Excluded app traversed"); return nil }).isEmpty)
        XCTAssertFalse(access.requiresWindow(for: 99))
        XCTAssertEqual(access.roots(pid: 99, application: 1, focused: nil, main: nil, windows: [],
                                    windowID: { _ in XCTFail("Unrelated PID needs no SPI"); return nil }), [1])
        XCTAssertEqual(access.roots(pid: 99, application: 1, focused: 2, main: 2, windows: [3],
                                    windowID: { _ in XCTFail("Unrelated PID needs no SPI"); return nil }), [2, 3])
    }

    func testSelectionRequiresScannedFieldAndCurrentWindowIdentity() {
        XCTAssertTrue(access.permitsSelection(pid: pid, focused: 11, scanned: [11], windowID: { _ in 101 }))
        XCTAssertFalse(access.permitsSelection(pid: pid, focused: 22, scanned: [11],
            windowID: { _ in XCTFail("Unscanned focus inspected"); return nil }))
        // Recycled handle 11 now belongs to B or cannot report its window.
        XCTAssertFalse(access.permitsSelection(pid: pid, focused: 11, scanned: [11], windowID: { _ in 102 }))
        XCTAssertFalse(access.permitsSelection(pid: pid, focused: 11, scanned: [11], windowID: { _ in nil }))
    }

    func testUnknownExcludedOwnerAndStreamGapFailClosed() {
        let ambiguous = AXWindowAccess(epoch: 8, excludedIDs: [102], owners: [101: pid])
        XCTAssertTrue(ambiguous.requiresWindow(for: pid))
        XCTAssertFalse(ambiguous.permits(pid: pid, windowID: nil))
        XCTAssertFalse(ambiguous.permits(pid: pid, windowID: 102))
        XCTAssertTrue(ambiguous.permits(pid: pid, windowID: 101))
        XCTAssertFalse(AXWindowAccess.unavailable.permits(pid: pid, windowID: 101))
        XCTAssertFalse(AXWindowAccess.unavailable.permits(pid: 99, windowID: nil))
    }

    func testBackgroundSearchSkipsExcludedSiblingEvenIfReturnedUnderAllowedRoot() {
        let ids: [String: CGWindowID] = ["A": 101, "B": 102, "button A": 101, "button B": 102]
        var inspected: [String] = []
        let hit = AXSnapshotBuilder.deepestWindowHit(
            in: ["B", "A"], windowID: 101, at: CGPoint(x: 16, y: 12), number: { ids[$0] },
            bounds: { node in
                inspected.append(node)
                return node == "button B" ? [15, 11, 2, 2] : [0, 0, 40, 30]
            },
            children: { $0 == "A" ? ["button A", "button B"] : [] },
            allowsNode: { self.access.permits(pid: self.pid, windowID: ids[$0]) }, isCancelled: { false })
        XCTAssertEqual(hit, "button A")
        XCTAssertEqual(inspected, ["A", "button A"])
    }

    func testFilterReplacementInvalidatesAXPublicationEvenAtSameEpoch() throws {
        var queue = AXObservationQueue()
        let before = AXObservationQueue.Target(bundleID: "app", pid: pid, background: true, windowAccess: access)
        let request = try XCTUnwrap(queue.enqueue(frameSeq: 3, captureMs: 20, target: before))
        let stale = AXSnapshotResult(tableId: "old", frameSeq: 3, targetBundleID: "app", targetPID: pid,
                                     truncated: false, elements: [], selectedText: "selection A")
        XCTAssertTrue(queue.accept(stale, for: request))
        XCTAssertTrue(queue.canPublish(stale, for: request))
        let after = AXWindowAccess(epoch: 7, excludedIDs: [101], owners: [101: pid, 102: pid])
        let next = AXObservationQueue.Target(bundleID: "app", pid: pid, background: true, windowAccess: after)
        let fresh = try XCTUnwrap(queue.enqueue(frameSeq: 4, captureMs: 21, target: next))
        XCTAssertFalse(queue.canPublish(stale, for: request))
        XCTAssertFalse(queue.accept(stale, for: request, force: true))
        XCTAssertFalse(fresh.target.windowAccess.permits(pid: pid, windowID: 101))
        XCTAssertTrue(fresh.target.windowAccess.permits(pid: pid, windowID: 102))
    }

    func testInputUsesOnlyLiveExcludedWindowGeometryAndRejectsMissingBounds() {
        let key = kCGWindowNumber as String
        let bounds = kCGWindowBounds as String
        let point = CGPoint(x: -18, y: 5)
        let covering: [String: CGFloat] = ["X": -30, "Y": 0, "Width": 50, "Height": 40]
        let moved: [String: CGFloat] = ["X": 40, "Y": 0, "Width": 50, "Height": 40]
        XCTAssertTrue(access.containsExcludedPoint(point, windows: [[key: 102, bounds: covering]]))
        XCTAssertFalse(access.containsExcludedPoint(point, windows: [[key: 101, bounds: covering],
                                                                     [key: 102, bounds: moved]]))
        XCTAssertTrue(access.containsExcludedPoint(point, windows: [[key: 102]]))
        XCTAssertFalse(access.containsExcludedPoint(point, windows: []))
    }
}
