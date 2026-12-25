import CoreGraphics
import CoreMedia
import XCTest
@testable import SkydiveKit

final class MultiDisplayCompositionTests: XCTestCase {
    func testSingleDisplayTileBudgetPreservesOneToOneAspectWithoutStripPadding() {
        let displays: [(CGSize, Int)] = [
            (CGSize(width: 3024, height: 1964), TileBudgetScaler.cruiseCap),
            (CGSize(width: 5120, height: 3328), TileBudgetScaler.cruiseCap),
            (CGSize(width: 1920, height: 1080), TileBudgetScaler.cruiseCap),
            (CGSize(width: 1080, height: 1920), TileBudgetScaler.inspectCap),
        ]
        for (source, cap) in displays {
            let tier: TileBudgetTier = cap == TileBudgetScaler.inspectCap ? .inspect : .standard
            let out = TileBudgetScaler.captureSize(source: source, tier: tier)
            XCTAssertTrue(TileBudgetScaler.isValidFrameSize(width: Int(out.width), height: Int(out.height), hardCap: cap))
            let srcRatio = source.width / source.height
            let outRatio = out.width / out.height
            XCTAssertEqual(outRatio, srcRatio, accuracy: 0.015, "Active display capture must stay 1:1 aspect without strip padding")
        }
    }

    func testCaptureRedactionMasksSecureRectsInNegativeMultiDisplayCoordinates() throws {
        let context = try XCTUnwrap(CaptureRedaction.context(width: 600, height: 800))
        context.setFillColor(gray: 1, alpha: 1)
        context.fill(CGRect(x: 0, y: 0, width: 600, height: 800))
        let raw = try XCTUnwrap(context.makeImage())
        let masked = try XCTUnwrap(CaptureRedaction.masking(
            raw,
            in: CGRect(x: -600, y: -50, width: 600, height: 800),
            fields: [CGRect(x: -340, y: 310, width: 80, height: 80)]
        ))
        let data = try XCTUnwrap(masked.dataProvider?.data)
        let bytes = try XCTUnwrap(CFDataGetBytePtr(data))
        func rgb(_ x: Int, _ y: Int) -> [UInt8] {
            let offset = y * masked.bytesPerRow + x * 4
            return [bytes[offset], bytes[offset + 1], bytes[offset + 2]]
        }
        XCTAssertEqual(rgb(300, 400), [0, 0, 0])
        XCTAssertEqual(rgb(20, 20), [255, 255, 255])
    }

    func testCursorDisplayFollowRespectsMovedOnlyPolicy() {
        XCTAssertFalse(ScreenCaptureManager.shouldFollowCursorDisplay(
            previousCursorDisplayID: 0,
            currentCursorDisplayID: 1,
            activeDisplayID: 2,
            movedOnly: true
        ))
        XCTAssertFalse(ScreenCaptureManager.shouldFollowCursorDisplay(
            previousCursorDisplayID: 1,
            currentCursorDisplayID: 1,
            activeDisplayID: 2,
            movedOnly: true
        ))
        XCTAssertTrue(ScreenCaptureManager.shouldFollowCursorDisplay(
            previousCursorDisplayID: 2,
            currentCursorDisplayID: 1,
            activeDisplayID: 2,
            movedOnly: true
        ))
    }

    func testCaptureIntervalsRespectTheDisplayRateFlag() {
        XCTAssertEqual(ScreenCaptureManager.minimumFrameInterval(fps: 4, useDisplayFrameRate: true), .zero)
        for fps: Int32 in [1, 4, 7, 20] {
            let interval = ScreenCaptureManager.minimumFrameInterval(fps: fps, useDisplayFrameRate: false)
            XCTAssertEqual(interval.timescale, 1_000_000)
            XCTAssertEqual(interval.seconds, 0.5 / Double(fps), accuracy: 0.000001)
        }
    }
}
