import CoreGraphics
import XCTest
@testable import SkydiveKit

final class LocalVisualControllerTests: XCTestCase {
    private func makeTexturedGrid(width: Int = 320, height: Int = 180, shiftX: Int = 0, shiftY: Int = 0) -> [UInt8] {
        var grid = [UInt8](repeating: 0, count: width * height)
        for y in 0..<height {
            let sy = y - shiftY
            for x in 0..<width {
                let sx = x - shiftX
                // Non-periodic multi-frequency pattern so block matching has a crisp unique peak.
                let pattern = ((sx * 13 + sy * 29) ^ ((sx / 7) * 53 + (sy / 5) * 41)) & 0xFF
                grid[y * width + x] = UInt8(pattern)
            }
        }
        return grid
    }

    func testPinnedReferenceSurvivesRingEvictionAndSupportsBacktrack() {
        let buffer = LocalVisualRingBuffer(capacity: 6)
        let rect = CGRect(x: 0, y: 0, width: 1280, height: 720)
        let baseGrid = makeTexturedGrid()

        // Append F0 as published seq 10 and pin it.
        _ = buffer.append(
            gray: baseGrid,
            displayID: 1,
            displayRect: rect,
            scale: 2.0,
            frameGen: 1,
            captureMonotonicMs: 1_000,
            publishedSeq: 10
        )
        buffer.pinReference(publishedSeq: 10)

        // Roll the ring past capacity with 10 local-only frames.
        for i in 1...10 {
            _ = buffer.append(
                gray: baseGrid,
                displayID: 1,
                displayRect: rect,
                scale: 2.0,
                frameGen: 1,
                captureMonotonicMs: 1_000 + Double(i) * 50.0,
                publishedSeq: nil
            )
        }

        XCTAssertEqual(buffer.count(), 6)
        let pinned = buffer.pinnedReference(publishedSeq: 10)
        XCTAssertNotNil(pinned)
        XCTAssertEqual(pinned?.publishedSeq, 10)

        let chain = buffer.framesForBacktrack(fromPublishedSeq: 10)
        XCTAssertEqual(chain.count, 7) // pinned F0 + 6 ring frames
        XCTAssertEqual(chain.first?.publishedSeq, 10)
        XCTAssertEqual(chain.last?.captureMonotonicMs, 1_500)
    }

    func testFrameGenBumpClearsRingAndPinnedFrames() {
        let buffer = LocalVisualRingBuffer(capacity: 8)
        let rect = CGRect(x: 0, y: 0, width: 1280, height: 720)
        let grid = makeTexturedGrid()
        _ = buffer.append(gray: grid, displayID: 1, displayRect: rect, scale: 2.0, frameGen: 1, captureMonotonicMs: 100, publishedSeq: 5)
        buffer.pinReference(publishedSeq: 5)
        XCTAssertNotNil(buffer.pinnedReference(publishedSeq: 5))

        // Frame generation change resets scope cleanly.
        _ = buffer.append(gray: grid, displayID: 1, displayRect: rect, scale: 2.0, frameGen: 2, captureMonotonicMs: 150, publishedSeq: 6)
        XCTAssertNil(buffer.pinnedReference(publishedSeq: 5))
        XCTAssertEqual(buffer.count(), 1)
    }

    func testSparseGlobalMotionEstimatesKnownShift() {
        let prev = makeTexturedGrid(shiftX: 0, shiftY: 0)
        let curr = makeTexturedGrid(shiftX: 6, shiftY: -4)
        let motion = LocalVisualRingBuffer.estimateSparseGlobalMotion(
            prev: prev,
            curr: curr,
            width: 320,
            height: 180
        )
        XCTAssertEqual(motion.dx, 6, accuracy: 1.0)
        XCTAssertEqual(motion.dy, -4, accuracy: 1.0)
        XCTAssertGreaterThan(motion.confidence, 0.7)
    }

    func testSparseGlobalMotionEstimatesFastLargeScrollShift() {
        let prev = makeTexturedGrid(shiftX: 0, shiftY: 0)
        let curr = makeTexturedGrid(shiftX: -20, shiftY: 12)
        let motion = LocalVisualRingBuffer.estimateSparseGlobalMotion(
            prev: prev,
            curr: curr,
            width: 320,
            height: 180
        )
        XCTAssertEqual(motion.dx, -20, accuracy: 1.5)
        XCTAssertEqual(motion.dy, 12, accuracy: 1.5)
        XCTAssertGreaterThan(motion.confidence, 0.65)
    }

    func testCompactBGRAAndGrayRedactionMasksBeforeExtraction() {
        let w = 640, h = 360
        var pixels = [UInt8](repeating: 220, count: w * h * 4)
        let bitmapInfo = CGImageAlphaInfo.premultipliedFirst.rawValue | CGBitmapInfo.byteOrder32Little.rawValue
        let image: CGImage = pixels.withUnsafeMutableBytes { buf in
            let ctx = CGContext(
                data: buf.baseAddress,
                width: w,
                height: h,
                bitsPerComponent: 8,
                bytesPerRow: w * 4,
                space: CGColorSpaceCreateDeviceRGB(),
                bitmapInfo: bitmapInfo
            )!
            return ctx.makeImage()!
        }
        let displayRect = CGRect(x: 0, y: 0, width: 1280, height: 720)
        let secretRect = CGRect(x: 320, y: 180, width: 200, height: 100)
        guard let compact = LocalVisualRingBuffer.downsampleCompactBGRAAndGray(
            from: image,
            displayRect: displayRect,
            redactionFields: [secretRect]
        ) else {
            return XCTFail("Expected compact BGRA and gray extraction to succeed")
        }
        // Center of redacted box: global (420, 230) -> grid (105, 57)
        let idx = 57 * 320 + 105
        XCTAssertEqual(compact.gray[idx], 0)
        XCTAssertEqual(compact.bgra[idx * 4], 0)
        XCTAssertEqual(compact.bgra[idx * 4 + 1], 0)
        XCTAssertEqual(compact.bgra[idx * 4 + 2], 0)
        // Outside redacted box stays bright.
        XCTAssertGreaterThan(compact.gray[10 * 320 + 10], 180)
    }

    func testRatesSeparateNativeCaptureAndLocalControlFps() {
        let buffer = LocalVisualRingBuffer(capacity: 32)
        let rect = CGRect(x: 0, y: 0, width: 1280, height: 720)
        let grid = makeTexturedGrid()
        for i in 0..<21 {
            let t = 10_000.0 + Double(i) * 50.0 // 20 FPS over 1000ms
            buffer.recordNativeSample(monotonicMs: t)
            if i % 2 == 0 {
                _ = buffer.append(gray: grid, displayID: 1, displayRect: rect, scale: 2.0, frameGen: 1, captureMonotonicMs: t, publishedSeq: nil)
            }
        }
        let rates = buffer.rates()
        XCTAssertEqual(rates.nativeCaptureFps ?? 0, 20.0, accuracy: 0.5)
        XCTAssertEqual(rates.localControlFps ?? 0, 10.0, accuracy: 0.5)
        // Stale idle window prunes expired timestamps cleanly.
        let staleRates = buffer.rates(nowMs: 20_000.0)
        XCTAssertNil(staleRates.nativeCaptureFps)
        XCTAssertNil(staleRates.localControlFps)
    }

    func testClearEpochBlocksStaleWritebackAndFpsClampsBurstSpikes() {
        let buffer = LocalVisualRingBuffer(capacity: 8)
        let rect = CGRect(x: 0, y: 0, width: 1280, height: 720)
        let grid = makeTexturedGrid()

        // Closely spaced 2ms frames must not report unphysical >240 FPS spikes.
        buffer.recordNativeSample(monotonicMs: 1_000.0)
        buffer.recordNativeSample(monotonicMs: 1_002.0)
        XCTAssertNil(buffer.rates().nativeCaptureFps)

        // Privacy clear invalidates an earlier clearEpoch token so in-flight frames cannot write back.
        let epochBeforeClear = buffer.currentClearEpoch()
        buffer.clear()
        let stale = buffer.append(
            gray: grid,
            displayID: 1,
            displayRect: rect,
            scale: 2.0,
            frameGen: 1,
            captureMonotonicMs: 2_000.0,
            publishedSeq: 1,
            expectedClearEpoch: epochBeforeClear
        )
        XCTAssertNil(stale)
        XCTAssertEqual(buffer.count(), 0)
    }
}
