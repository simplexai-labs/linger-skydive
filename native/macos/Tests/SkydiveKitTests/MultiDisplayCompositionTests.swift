import CoreGraphics
import CoreMedia
import XCTest
@testable import SkydiveKit

final class MultiDisplayCompositionTests: XCTestCase {
    private let displays = [
        DisplayDescriptor(displayId: 8, rect: [-600, -50, 600, 800], scale: 2, isActive: true),
        DisplayDescriptor(displayId: 3, rect: [0, 0, 800, 600], scale: 1, isActive: false),
        DisplayDescriptor(displayId: 4, rect: [800, 50, 640, 640], scale: 1, isActive: false),
    ]

    func testOrientationAndSlotCentersFollowTheActiveDisplay() throws {
        let portrait = try XCTUnwrap(DisplayMosaic.layout(activeID: 8, source: CGSize(width: 600, height: 800),
            displays: displays, budget: 768))
        XCTAssertEqual(portrait.size, CGSize(width: 600, height: 912))
        XCTAssertEqual(portrait.slots.map(\.rect), [
            CGRect(x: 19, y: 806, width: 75, height: 100),
            CGRect(x: 118, y: 819, width: 100, height: 75),
            CGRect(x: 230, y: 806, width: 100, height: 100),
        ])
        XCTAssertEqual(portrait.targets.map(\.id), [8, 3, 4])
        XCTAssertEqual(portrait.projectedDiff([0, 0, 1, 1]), [0, 0, 1, 800.0 / 912.0])
        let square = try XCTUnwrap(DisplayMosaic.layout(activeID: 4, source: CGSize(width: 640, height: 640),
            displays: displays, budget: 768, strip: 56))
        XCTAssertEqual(square.size, CGSize(width: 696, height: 640))
        XCTAssertEqual(square.slots[2].rect, CGRect(x: 643, y: 115, width: 50, height: 50))
        XCTAssertEqual(square.targets.map(\.id), [4, 8, 3])
        XCTAssertEqual(square.projectedDiff([0, 0, 1, 1]), [0, 0, 640.0 / 696.0, 1])
        XCTAssertEqual(square.projectedMarker(CGPoint(x: 4095, y: 4095), source: CGSize(width: 4096, height: 4096)),
                       [639, 639])
    }

    func testBudgetIncludesAllSlotsAndRejectsInvalidGeometry() throws {
        let many = (1...32).map { id in
            DisplayDescriptor(displayId: UInt32(id), rect: [0, 0, 3840, 2160], scale: 2, isActive: id == 32)
        }
        let source = CGSize(width: 7680, height: 4320)
        for budget in [TileBudgetScaler.cruiseCap, TileBudgetScaler.inspectCap] {
            let layout = try XCTUnwrap(DisplayMosaic.layout(activeID: 32, source: source, displays: many, budget: budget))
            XCTAssertEqual(layout.slots.count, many.count)
            XCTAssertEqual(layout.targets.count, many.count)
            XCTAssertTrue(TileBudgetScaler.isValidFrameSize(width: Int(layout.size.width),
                height: Int(layout.size.height), hardCap: budget))
            var previous: CGFloat = 0
            for slot in layout.slots {
                XCTAssertTrue(CGRect(origin: .zero, size: layout.size).contains(slot.rect))
                XCTAssertGreaterThanOrEqual(slot.rect.minX, layout.active.rect.maxX)
                XCTAssertGreaterThanOrEqual(slot.rect.minY, previous)
                previous = slot.rect.maxY
            }
        }
        XCTAssertNil(DisplayMosaic.layout(activeID: 8, source: source, displays: [displays[0]], budget: 768))
        XCTAssertNil(DisplayMosaic.layout(activeID: 8, source: source, displays: displays, budget: 1))
        XCTAssertNil(DisplayMosaic.layout(activeID: 1, source: source, displays: displays, budget: 768))
        XCTAssertNil(DisplayMosaic.layout(activeID: 8, source: source, displays: displays + [displays[0]], budget: 768))
    }

    func testRedOutlineAroundMaskedActivePreviewAndOpaqueGrayFallback() throws {
        let context = try XCTUnwrap(CaptureRedaction.context(width: 600, height: 800))
        context.setFillColor(gray: 1, alpha: 1)
        context.fill(CGRect(x: 0, y: 0, width: 600, height: 800))
        let raw = try XCTUnwrap(context.makeImage())
        let masked = try XCTUnwrap(CaptureRedaction.masking(raw,
            in: CGRect(x: -600, y: -50, width: 600, height: 800),
            fields: [CGRect(x: -340, y: 310, width: 80, height: 80)]))
        let mosaic = try XCTUnwrap(DisplayMosaic.compose(activeID: 8, primary: masked,
            displays: displays, thumbnails: [8: raw], budget: 768))
        let image = mosaic.image
        let data = try XCTUnwrap(image.dataProvider?.data)
        let bytes = try XCTUnwrap(CFDataGetBytePtr(data))
        func rgb(_ x: Int, _ y: Int) -> [UInt8] {
            let offset = y * image.bytesPerRow + x * 4
            return [bytes[offset], bytes[offset + 1], bytes[offset + 2]]
        }
        XCTAssertEqual(rgb(300, 400), [0, 0, 0])
        XCTAssertEqual(rgb(56, 856), [0, 0, 0])
        XCTAssertEqual(rgb(20, 856), [255, 255, 255])
        XCTAssertEqual(rgb(16, 856), [255, 0, 0])
        XCTAssertEqual(rgb(15, 856), [0, 0, 0])
        XCTAssertEqual(rgb(168, 856), [115, 115, 115])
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
