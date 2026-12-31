import CoreGraphics
import Foundation

/// Compact, privacy-redacted local frame stored in the native visual control ring.
/// Produced strictly AFTER `CaptureRedaction.masking` + `masks.valid()` and BEFORE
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
        self.globalMotionDx = globalMotionDx
        self.globalMotionDy = globalMotionDy
        self.globalMotionConfidence = globalMotionConfidence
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

    /// Estimates camera/scroll global translation between two equal-sized grayscale frames
    /// using a 3x3 grid of sparse textured blocks (median consensus ignores individual sprites).
    public static func estimateSparseGlobalMotion(
        prev: [UInt8],
        curr: [UInt8],
        width: Int,
        height: Int,
        maxShift: Int = 12
    ) -> (dx: Double, dy: Double, confidence: Double) {
        let count = width * height
        guard count > 0, prev.count == count, curr.count == count,
              maxShift >= 0, width >= 64, height >= 48 else {
            return (0, 0, 0)
        }
        let block = 16
        let half = block / 2
        let marginX = maxShift + half + 2
        let topSkip = max(marginX, Int(Double(height) * 0.08))
        let marginY = maxShift + half + 2
        guard width > marginX * 2 + 4, height > topSkip + marginY + 4 else {
            return (0, 0, 0)
        }

        let xs = [0.25, 0.5, 0.75].map { frac in
            Int(Double(marginX) + frac * Double(width - 2 * marginX))
        }
        let ys = [0.25, 0.5, 0.75].map { frac in
            Int(Double(topSkip) + frac * Double(height - topSkip - marginY))
        }

        var dxs: [Double] = []
        var dys: [Double] = []
        var scores: [Double] = []
        dxs.reserveCapacity(9)
        dys.reserveCapacity(9)
        scores.reserveCapacity(9)

        for cy in ys {
            for cx in xs {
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

                var bestDx = 0
                var bestDy = 0
                var bestSad = Int.max
                var zeroSad = 0

                func blockSad(dx: Int, dy: Int) -> Int {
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

                zeroSad = blockSad(dx: 0, dy: 0)
                bestSad = zeroSad

                // Coarse 2px step search.
                var sy = -maxShift
                while sy <= maxShift {
                    var sx = -maxShift
                    while sx <= maxShift {
                        if sx != 0 || sy != 0 {
                            let s = blockSad(dx: sx, dy: sy)
                            if s < bestSad {
                                bestSad = s
                                bestDx = sx
                                bestDy = sy
                            }
                        }
                        sx += 2
                    }
                    sy += 2
                }

                // 1px refinement around coarse minimum.
                let coarseDx = bestDx
                let coarseDy = bestDy
                for dy in max(-maxShift, coarseDy - 1)...min(maxShift, coarseDy + 1) {
                    for dx in max(-maxShift, coarseDx - 1)...min(maxShift, coarseDx + 1) {
                        let s = blockSad(dx: dx, dy: dy)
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
        let inliers = zip(dxs, dys).filter { abs($0.0 - medDx) <= 2.0 && abs($0.1 - medDy) <= 2.0 }.count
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
