import CoreGraphics
import CoreVideo
import Foundation

/// Compact, privacy-redacted local frame stored in the native visual control ring.
/// Produced strictly AFTER `CaptureRedaction` + `masks.valid()` and BEFORE
/// JPEG encoding, keeping local 15-20 FPS tracking decoupled from model frame cadence.
public struct LocalVisualFrame: Sendable, Equatable {
    public let localSeq: UInt64
    public let publishedSeq: UInt64?
    public let frameGen: UInt64
    public let displayID: CGDirectDisplayID
    public let displayRect: CGRect
    public let scale: Double
    public let captureMonotonicMs: Double
    public let width: Int
    public let height: Int
    public let gray: [UInt8]
    /// Optional post-redaction top-down 32-bit BGRA buffer (`width * height * 4`)
    /// used by color-aware NCC verification and Apple Vision tracking.
    public let bgra: [UInt8]?
    /// Sparse global translation from the preceding local frame (in local grid pixels).
    public let globalMotionDx: Double
    public let globalMotionDy: Double
    /// Confidence in [0, 1] of the sparse global motion estimate.
    public let globalMotionConfidence: Double

    public init(
        localSeq: UInt64,
        publishedSeq: UInt64?,
        frameGen: UInt64,
        displayID: CGDirectDisplayID,
        displayRect: CGRect,
        scale: Double,
        captureMonotonicMs: Double,
        width: Int,
        height: Int,
        gray: [UInt8],
        bgra: [UInt8]? = nil,
        globalMotionDx: Double = 0,
        globalMotionDy: Double = 0,
        globalMotionConfidence: Double = 0
    ) {
        self.localSeq = localSeq
        self.publishedSeq = publishedSeq
        self.frameGen = frameGen
        self.displayID = displayID
        self.displayRect = displayRect
        self.scale = scale
        self.captureMonotonicMs = captureMonotonicMs
        self.width = width
        self.height = height
        self.gray = gray
        self.bgra = (bgra != nil && bgra!.count == width * height * 4) ? bgra : nil
        self.globalMotionDx = globalMotionDx
        self.globalMotionDy = globalMotionDy
        self.globalMotionConfidence = globalMotionConfidence
    }

    /// Creates a compact `kCVPixelFormatType_32BGRA` pixel buffer from the redacted
    /// `bgra` plane for Apple Vision tracking (returns `nil` when grayscale-only).
    public func makeBGRAPixelBuffer() -> CVPixelBuffer? {
        guard let bgra, width > 0, height > 0, bgra.count == width * height * 4 else { return nil }
        var pb: CVPixelBuffer?
        let status = CVPixelBufferCreate(
            kCFAllocatorDefault,
            width,
            height,
            kCVPixelFormatType_32BGRA,
            nil,
            &pb
        )
        guard status == kCVReturnSuccess, let pixelBuffer = pb else { return nil }
        CVPixelBufferLockBaseAddress(pixelBuffer, [])
        defer { CVPixelBufferUnlockBaseAddress(pixelBuffer, []) }
        guard let base = CVPixelBufferGetBaseAddress(pixelBuffer) else { return nil }
        let dstBytesPerRow = CVPixelBufferGetBytesPerRow(pixelBuffer)
        let srcBytesPerRow = width * 4
        bgra.withUnsafeBytes { rawBuf in
            guard let srcBase = rawBuf.baseAddress else { return }
            if dstBytesPerRow == srcBytesPerRow {
                memcpy(base, srcBase, srcBytesPerRow * height)
            } else {
                for y in 0..<height {
                    memcpy(base.advanced(by: y * dstBytesPerRow),
                           srcBase.advanced(by: y * srcBytesPerRow),
                           srcBytesPerRow)
                }
            }
        }
        return pixelBuffer
    }
}

/// Bounded ring buffer (~5s @ 20 FPS = 100 frames at 320x180 gray ≈ 5.76 MiB) plus
/// pinned planning reference frames (`F0`) and rolling FPS telemetry.
public final class LocalVisualRingBuffer: @unchecked Sendable {
    public static let defaultWidth: Int = 320
    public static let defaultHeight: Int = 180
    public static let defaultCapacity: Int = 100
    public static let maxPinnedReferences: Int = 2

    private let lock = NSLock()
    private let capacity: Int
    private var nextLocalSeq: UInt64 = 0
    private var frames: [LocalVisualFrame] = []
    private var pinnedOrder: [UInt64] = []
    private var pinnedByPublishedSeq: [UInt64: LocalVisualFrame] = [:]
    private var requestedPinSeq: UInt64?
    private var activeFrameGen: UInt64?
    private var activeDisplayID: CGDirectDisplayID?
    private var clearEpoch: UInt64 = 0
    private var nativeCaptureTimestamps: [Double] = []
    private var localControlTimestamps: [Double] = []

    public init(capacity: Int = LocalVisualRingBuffer.defaultCapacity) {
        self.capacity = max(4, capacity)
    }

    /// Downsamples a post-redaction `CGImage` into a compact top-down 8-bit grayscale grid.
    public static func downsampleGrayscale(
        from image: CGImage,
        width: Int = LocalVisualRingBuffer.defaultWidth,
        height: Int = LocalVisualRingBuffer.defaultHeight
    ) -> [UInt8]? {
        guard image.width > 0, image.height > 0, width >= 8, height >= 8 else { return nil }
        var bytes = [UInt8](repeating: 0, count: width * height)
        let rendered = bytes.withUnsafeMutableBytes { rawBuf -> Bool in
            guard let base = rawBuf.baseAddress else { return false }
            guard let ctx = CGContext(
                data: base,
                width: width,
                height: height,
                bitsPerComponent: 8,
                bytesPerRow: width,
                space: CGColorSpaceCreateDeviceGray(),
                bitmapInfo: CGImageAlphaInfo.none.rawValue
            ) else { return false }
            ctx.interpolationQuality = .low
            ctx.draw(image, in: CGRect(x: 0, y: 0, width: width, height: height))
            return true
        }
        return rendered ? bytes : nil
    }

    /// Downsamples a `CGImage` into a compact top-down 32-bit BGRA plane + derived
    /// 8-bit grayscale grid, optionally applying conservative opaque black privacy
    /// redaction rects directly in compact space before extracting grayscale.
    public static func downsampleCompactBGRAAndGray(
        from image: CGImage,
        displayRect: CGRect? = nil,
        redactionFields: [CGRect] = [],
        width: Int = LocalVisualRingBuffer.defaultWidth,
        height: Int = LocalVisualRingBuffer.defaultHeight
    ) -> (gray: [UInt8], bgra: [UInt8])? {
        guard image.width > 0, image.height > 0, width >= 8, height >= 8 else { return nil }
        let pixelCount = width * height
        var bgra = [UInt8](repeating: 0, count: pixelCount * 4)
        let rendered = bgra.withUnsafeMutableBytes { rawBuf -> Bool in
            guard let base = rawBuf.baseAddress else { return false }
            let bitmapInfo = CGImageAlphaInfo.premultipliedFirst.rawValue | CGBitmapInfo.byteOrder32Little.rawValue
            guard let ctx = CGContext(
                data: base,
                width: width,
                height: height,
                bitsPerComponent: 8,
                bytesPerRow: width * 4,
                space: CGColorSpaceCreateDeviceRGB(),
                bitmapInfo: bitmapInfo
            ) else { return false }
            ctx.interpolationQuality = .low
            ctx.draw(image, in: CGRect(x: 0, y: 0, width: width, height: height))
            if !redactionFields.isEmpty, let source = displayRect, source.width > 0, source.height > 0 {
                let hidden = redactionFields
                    .map { $0.insetBy(dx: -4, dy: -4).intersection(source) }
                    .filter { !$0.isEmpty }
                if !hidden.isEmpty {
                    let sx = CGFloat(width) / source.width
                    let sy = CGFloat(height) / source.height
                    ctx.setFillColor(red: 0, green: 0, blue: 0, alpha: 1)
                    for field in hidden {
                        let rect = CGRect(
                            x: (field.minX - source.minX) * sx,
                            y: (source.maxY - field.maxY) * sy,
                            width: field.width * sx,
                            height: field.height * sy
                        ).integral
                        ctx.fill(rect)
                    }
                }
            }
            return true
        }
        guard rendered else { return nil }
        var gray = [UInt8](repeating: 0, count: pixelCount)
        bgra.withUnsafeBufferPointer { src in
            for i in 0..<pixelCount {
                let off = i * 4
                let b = Int(src[off])
                let g = Int(src[off + 1])
                let r = Int(src[off + 2])
                gray[i] = UInt8(max(0, min(255, (77 * r + 150 * g + 29 * b) >> 8)))
            }
        }
        return (gray, bgra)
    }

    /// Estimates camera/scroll global translation between two equal-sized grayscale frames
    /// using a 2-level coarse-to-fine pyramid over a 4x3 grid of textured blocks
    /// (skipping top/bottom HUD strips and using median + MAD consensus to reject sprites).
    public static func estimateSparseGlobalMotion(
        prev: [UInt8],
        curr: [UInt8],
        width: Int,
        height: Int,
        maxShift: Int = 28
    ) -> (dx: Double, dy: Double, confidence: Double) {
        let count = width * height
        guard count > 0, prev.count == count, curr.count == count,
              maxShift >= 0, width >= 64, height >= 48 else {
            return (0, 0, 0)
        }

        let hw = width / 2
        let hh = height / 2
        let coarseShift = max(4, min(maxShift / 2, min(hw / 5, hh / 5)))
        let effMaxShift = coarseShift * 2

        var prevHalf = [UInt8](repeating: 0, count: hw * hh)
        var currHalf = [UInt8](repeating: 0, count: hw * hh)
        for y in 0..<hh {
            let srcRow = (y * 2) * width
            let dstRow = y * hw
            for x in 0..<hw {
                let sx = x * 2
                prevHalf[dstRow + x] = prev[srcRow + sx]
                currHalf[dstRow + x] = curr[srcRow + sx]
            }
        }

        let block = 16
        let half = block / 2
        let cHalf = 4
        let marginX = effMaxShift + half + 2
        let hudMarginY = max(effMaxShift + half + 2, Int(Double(height) * 0.10))
        guard width > marginX * 2 + 8, height > hudMarginY * 2 + 8 else {
            return (0, 0, 0)
        }

        let xs = [0.18, 0.40, 0.60, 0.82].map { frac in
            Int(Double(marginX) + frac * Double(width - 2 * marginX))
        }
        let ys = [0.18, 0.50, 0.82].map { frac in
            Int(Double(hudMarginY) + frac * Double(height - 2 * hudMarginY))
        }

        var dxs: [Double] = []
        var dys: [Double] = []
        var scores: [Double] = []
        dxs.reserveCapacity(12)
        dys.reserveCapacity(12)
        scores.reserveCapacity(12)

        for cy in ys {
            let hcy = cy / 2
            for cx in xs {
                let hcx = cx / 2
                // Skip flat/textureless sky or solid background patches.
                var sum = 0
                var sumSq = 0
                var samples = 0
                var by = -half
                while by < half {
                    let rowOff = (cy + by) * width
                    var bx = -half
                    while bx < half {
                        let v = Int(prev[rowOff + cx + bx])
                        sum += v
                        sumSq += v * v
                        samples += 1
                        bx += 2
                    }
                    by += 2
                }
                let mean = Double(sum) / Double(max(1, samples))
                let variance = Double(sumSq) / Double(max(1, samples)) - mean * mean
                if variance < 36.0 { continue }

                func coarseSad(dx: Int, dy: Int) -> Int {
                    var sad = 0
                    for y in -cHalf..<cHalf {
                        let pRow = (hcy + y) * hw
                        let cRow = (hcy + y + dy) * hw
                        for x in -cHalf..<cHalf {
                            sad += abs(Int(prevHalf[pRow + hcx + x]) - Int(currHalf[cRow + hcx + x + dx]))
                        }
                    }
                    return sad
                }

                // Level 1: coarse search on 160x90 (stride 2, then 1px refine).
                var bestCDx = 0
                var bestCDy = 0
                var bestCSad = coarseSad(dx: 0, dy: 0)
                var sy = -coarseShift
                while sy <= coarseShift {
                    var sx = -coarseShift
                    while sx <= coarseShift {
                        if sx != 0 || sy != 0 {
                            let s = coarseSad(dx: sx, dy: sy)
                            if s < bestCSad {
                                bestCSad = s
                                bestCDx = sx
                                bestCDy = sy
                            }
                        }
                        sx += 2
                    }
                    sy += 2
                }
                let seedCDx = bestCDx
                let seedCDy = bestCDy
                for dy in max(-coarseShift, seedCDy - 1)...min(coarseShift, seedCDy + 1) {
                    for dx in max(-coarseShift, seedCDx - 1)...min(coarseShift, seedCDx + 1) {
                        let s = coarseSad(dx: dx, dy: dy)
                        if s < bestCSad {
                            bestCSad = s
                            bestCDx = dx
                            bestCDy = dy
                        }
                    }
                }

                // Level 2: fine refinement on full 320x180 within +/-2px of 2*coarse.
                func fineSad(dx: Int, dy: Int) -> Int {
                    var sad = 0
                    var y = -half
                    while y < half {
                        let pRow = (cy + y) * width
                        let cRow = (cy + y + dy) * width
                        var x = -half
                        while x < half {
                            sad += abs(Int(prev[pRow + cx + x]) - Int(curr[cRow + cx + x + dx]))
                            x += 2
                        }
                        y += 2
                    }
                    return sad
                }

                let initDx = bestCDx * 2
                let initDy = bestCDy * 2
                var bestDx = initDx
                var bestDy = initDy
                var bestSad = fineSad(dx: initDx, dy: initDy)
                for dy in max(-effMaxShift, initDy - 2)...min(effMaxShift, initDy + 2) {
                    for dx in max(-effMaxShift, initDx - 2)...min(effMaxShift, initDx + 2) {
                        let s = fineSad(dx: dx, dy: dy)
                        if s < bestSad {
                            bestSad = s
                            bestDx = dx
                            bestDy = dy
                        }
                    }
                }

                let normSad = Double(bestSad) / Double(max(1, samples) * 255)
                let quality = max(0.0, min(1.0, 1.0 - normSad * 4.0))
                if quality >= 0.45 {
                    dxs.append(Double(bestDx))
                    dys.append(Double(bestDy))
                    scores.append(quality)
                }
            }
        }

        guard dxs.count >= 3 else { return (0, 0, 0) }
        let sortedDx = dxs.sorted()
        let sortedDy = dys.sorted()
        let medDx = sortedDx[sortedDx.count / 2]
        let medDy = sortedDy[sortedDy.count / 2]
        let inliers = zip(dxs, dys).filter { abs($0.0 - medDx) <= 2.5 && abs($0.1 - medDy) <= 2.5 }.count
        let consensus = Double(inliers) / Double(dxs.count)
        let avgScore = scores.reduce(0, +) / Double(scores.count)
        let confidence = max(0.0, min(1.0, consensus * avgScore))
        if confidence < 0.35 {
            return (0, 0, confidence)
        }
        return (medDx, medDy, confidence)
    }

    public func recordNativeSample(monotonicMs: Double) {
        guard monotonicMs.isFinite, monotonicMs >= 0 else { return }
        lock.withLock {
            Self.pushTimestamp(&nativeCaptureTimestamps, nowMs: monotonicMs)
        }
    }

    public func currentClearEpoch() -> UInt64 {
        lock.withLock { clearEpoch }
    }

    @discardableResult
    public func append(
        gray: [UInt8],
        bgra: [UInt8]? = nil,
        width: Int = LocalVisualRingBuffer.defaultWidth,
        height: Int = LocalVisualRingBuffer.defaultHeight,
        displayID: CGDirectDisplayID,
        displayRect: CGRect,
        scale: Double,
        frameGen: UInt64,
        captureMonotonicMs: Double,
        publishedSeq: UInt64?,
        expectedClearEpoch: UInt64? = nil
    ) -> LocalVisualFrame? {
        guard width > 0, height > 0, gray.count == width * height,
              captureMonotonicMs.isFinite, captureMonotonicMs >= 0 else {
            return nil
        }

        return lock.withLock { () -> LocalVisualFrame? in
            if let expectedClearEpoch, expectedClearEpoch != clearEpoch {
                return nil
            }
            if activeFrameGen != frameGen || activeDisplayID != displayID {
                frames.removeAll(keepingCapacity: true)
                pinnedOrder.removeAll(keepingCapacity: true)
                pinnedByPublishedSeq.removeAll(keepingCapacity: true)
                activeFrameGen = frameGen
                activeDisplayID = displayID
            }

            let motion: (dx: Double, dy: Double, confidence: Double)
            if let prev = frames.last, prev.width == width, prev.height == height {
                motion = Self.estimateSparseGlobalMotion(
                    prev: prev.gray,
                    curr: gray,
                    width: width,
                    height: height
                )
            } else {
                motion = (0, 0, 0)
            }

            nextLocalSeq &+= 1
            let created = LocalVisualFrame(
                localSeq: nextLocalSeq,
                publishedSeq: publishedSeq,
                frameGen: frameGen,
                displayID: displayID,
                displayRect: displayRect,
                scale: scale,
                captureMonotonicMs: captureMonotonicMs,
                width: width,
                height: height,
                gray: gray,
                bgra: bgra,
                globalMotionDx: motion.dx,
                globalMotionDy: motion.dy,
                globalMotionConfidence: motion.confidence
            )
            frames.append(created)
            if frames.count > capacity {
                frames.removeFirst(frames.count - capacity)
            }
            if let publishedSeq, requestedPinSeq == publishedSeq {
                pinFrameLocked(created, publishedSeq: publishedSeq)
            }
            Self.pushTimestamp(&localControlTimestamps, nowMs: captureMonotonicMs)
            return created
        }
    }

    /// Pins the local frame matching `publishedSeq` so `F0` survives eviction during
    /// multi-second model tail latency. Pass `nil` to clear the active planning request.
    public func pinReference(publishedSeq: UInt64?) {
        lock.withLock {
            requestedPinSeq = publishedSeq
            guard let publishedSeq else { return }
            if pinnedByPublishedSeq[publishedSeq] != nil { return }
            if let hit = frames.last(where: { $0.publishedSeq == publishedSeq }) {
                pinFrameLocked(hit, publishedSeq: publishedSeq)
            }
        }
    }

    private func pinFrameLocked(_ frame: LocalVisualFrame, publishedSeq: UInt64) {
        pinnedByPublishedSeq[publishedSeq] = frame
        pinnedOrder.removeAll(where: { $0 == publishedSeq })
        pinnedOrder.append(publishedSeq)
        while pinnedOrder.count > Self.maxPinnedReferences {
            let evicted = pinnedOrder.removeFirst()
            pinnedByPublishedSeq.removeValue(forKey: evicted)
        }
    }

    public func pinnedReference(publishedSeq: UInt64) -> LocalVisualFrame? {
        lock.withLock {
            pinnedByPublishedSeq[publishedSeq] ?? frames.last(where: { $0.publishedSeq == publishedSeq })
        }
    }

    /// Returns `[F0, F1, ..., F_now]` starting at `publishedSeq` for hybrid local-window backtracking.
    public func framesForBacktrack(fromPublishedSeq publishedSeq: UInt64) -> [LocalVisualFrame] {
        lock.withLock {
            guard let anchor = pinnedByPublishedSeq[publishedSeq] ?? frames.last(where: { $0.publishedSeq == publishedSeq }) else {
                return []
            }
            var result: [LocalVisualFrame] = [anchor]
            for frame in frames where frame.localSeq > anchor.localSeq && frame.frameGen == anchor.frameGen && frame.displayID == anchor.displayID {
                result.append(frame)
            }
            return result
        }
    }

    public func latest() -> LocalVisualFrame? {
        lock.withLock { frames.last }
    }

    public func count() -> Int {
        lock.withLock { frames.count }
    }

    public func rates(nowMs: Double? = nil) -> (nativeCaptureFps: Double?, localControlFps: Double?) {
        lock.withLock {
            if let nowMs, nowMs.isFinite, nowMs >= 0 {
                let cutoff = nowMs - 2_000.0
                while let first = nativeCaptureTimestamps.first, first < cutoff {
                    nativeCaptureTimestamps.removeFirst()
                }
                while let first = localControlTimestamps.first, first < cutoff {
                    localControlTimestamps.removeFirst()
                }
            }
            return (
                Self.computeFps(nativeCaptureTimestamps),
                Self.computeFps(localControlTimestamps)
            )
        }
    }

    public func clear() {
        lock.withLock {
            clearEpoch &+= 1
            frames.removeAll(keepingCapacity: false)
            pinnedOrder.removeAll(keepingCapacity: false)
            pinnedByPublishedSeq.removeAll(keepingCapacity: false)
            requestedPinSeq = nil
            activeFrameGen = nil
            activeDisplayID = nil
            nativeCaptureTimestamps.removeAll(keepingCapacity: false)
            localControlTimestamps.removeAll(keepingCapacity: false)
        }
    }

    private static func pushTimestamp(_ list: inout [Double], nowMs: Double) {
        if let last = list.last, nowMs < last {
            list.removeAll(keepingCapacity: true)
        }
        list.append(nowMs)
        let cutoff = nowMs - 2_000.0
        while let first = list.first, first < cutoff {
            list.removeFirst()
        }
        if list.count > 128 {
            list.removeFirst(list.count - 128)
        }
    }

    private static func computeFps(_ list: [Double]) -> Double? {
        guard list.count >= 2, let first = list.first, let last = list.last else { return nil }
        let spanMs = last - first
        // Require a minimum 50ms measurement window and clamp to [0, 240] so two closely spaced
        // frames during wake/backfill never emit an unphysical FPS spike that trips codec validation.
        guard spanMs >= 50.0 else { return nil }
        let raw = (((Double(list.count - 1) * 1000.0) / spanMs) * 10.0).rounded() / 10.0
        return max(0.0, min(240.0, raw))
    }
}
