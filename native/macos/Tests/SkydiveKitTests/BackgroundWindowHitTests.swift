import CoreGraphics
import XCTest
@testable import SkydiveKit

final class BackgroundWindowHitTests: XCTestCase {
    private let point = CGPoint(x: 120, y: 110)

    func testCoveredButtonDoesNotWinByBeingSmallerOrAppearingFirst() throws {
        let frame = CGRect(x: 0, y: 0, width: 400, height: 300)
        let top = SharedPointer.Window(id: 11, owner: 51, layer: 0, bounds: frame)
        let covered = SharedPointer.Window(id: 12, owner: 51, layer: 0, bounds: frame)
        let window = try XCTUnwrap(SharedPointer.backgroundTarget(at: point, pid: 51, windows: [top, covered]))
        var visited: [String] = []
        let hit = AXSnapshotBuilder.deepestWindowHit(
            in: ["covered", "top"], windowID: window.windowID, at: point,
            number: { $0 == "top" ? top.id : covered.id },
            bounds: { item in
                visited.append(item)
                switch item {
                case "delete": return [116, 106, 8, 8]
                case "preview": return [80, 80, 160, 60]
                default: return [0, 0, 400, 300]
                }
            },
            children: { ["top": ["preview"], "covered": ["delete"]][$0] ?? [] },
            isCancelled: { false }
        )
        XCTAssertEqual(hit, "preview")
        XCTAssertEqual(visited, ["top", "preview"])
        XCTAssertFalse(window.matchesBackground(at: point, windows: [covered, top]))
    }

    func testNoFallbackToMainWindowWhenBoundWindowIsMissingOrUnidentified() {
        for id: CGWindowID? in [nil, 12, 0] {
            let hit = AXSnapshotBuilder.deepestWindowHit(
                in: ["main"], windowID: 11, at: point, number: { _ in id },
                bounds: { _ in XCTFail("Unbound window was inspected"); return [] },
                children: { _ in [] }, isCancelled: { false }
            )
            XCTAssertNil(hit)
        }
    }

    func testCancellationAndPartialTraversalCannotSelectAnAncestor() {
        for cancelAfter in [1, 15, 2001] {
            var visited = 0
            let hit = AXSnapshotBuilder.deepestWindowHit(
                in: [0], windowID: 11, at: point, number: { _ in 11 },
                bounds: { _ in
                    visited += 1
                    return [0, 0, 400, 300]
                },
                children: { [$0 + 1] }, isCancelled: { visited >= cancelAfter }
            )
            XCTAssertNil(hit)
            XCTAssertEqual(visited, min(2000, cancelAfter))
        }
    }
}
