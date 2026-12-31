import CoreGraphics
import CoreVideo
import Foundation
import Vision

/// Tracking health state for P2 native local visual closed-loop primitives.
public enum VisualTrackerState: String, Sendable, Equatable {
    case tracking
    case uncertain
    case lost
}

/// Single tracker observation produced from one `LocalVisualFrame`.
public struct VisualTrackSample: Sendable, Equatable {
    public let localSeq: UInt64
    public let monotonicMs: Double
    /// Estimated target center in global logical display coordinates (`displayRect` space).
    public let globalPoint: CGPoint
    /// Estimated target center in local 320x180 grid coordinates.
    public let gridPoint: CGPoint
    /// Estimated target velocity in global logical points per second.
    public let velocityGlobalPerSec: CGVector
    public let confidence: Double
    public let secondPeakConfidence: Double
    public let state: VisualTrackerState

    public init(
        localSeq: UInt64,
        monotonicMs: Double,
        globalPoint: CGPoint,
        gridPoint: CGPoint,
        velocityGlobalPerSec: CGVector,
        confidence: Double,
        secondPeakConfidence: Double,
        state: VisualTrackerState
    ) {
        self.localSeq = localSeq
        self.monotonicMs = monotonicMs
        self.globalPoint = globalPoint
        self.gridPoint = gridPoint
        self.velocityGlobalPerSec = velocityGlobalPerSec
        self.confidence = confidence
        self.secondPeakConfidence = secondPeakConfidence
        self.state = state
    }
}

/// Pluggable local tracker seam so NCC, Apple Vision, Hybrid, or CoreML trackers can
/// swap cleanly behind the same protocol and execution loop.
public protocol LocalTargetTracker: AnyObject {
    var backendName: String { get }
    var state: VisualTrackerState { get }
    var lastSample: VisualTrackSample? { get }
    @discardableResult
    func initialize(on referenceFrame: LocalVisualFrame, globalAnchor: CGPoint, globalBbox: CGRect?) -> Bool
    func update(with frame: LocalVisualFrame) -> VisualTrackSample
}

public extension LocalTargetTracker {
    var backendName: String { String(describing: type(of: self)) }
}

/// Color-aware multi-scale keyframe-bank NCC template tracker with dual-hypothesis
/// motion prediction (handles both camera-followed and world-scrolling targets).
public final class TemplateLocalTargetTracker: LocalTargetTracker {
    public static let minTrackingConfidence: Double = 0.72
    public static let highTrackingConfidence: Double = 0.88
    public static let minUncertainConfidence: Double = 0.55
    public static let minPeakMargin: Double = 0.05
    public static let maxConsecutiveUncertain: Int = 3
    public static let maxSpeedGlobalPerSec: Double = 4000.0
    public static let maxKeyframeBankSize: Int = 4

    private struct PatchTemplate {
        let zeroMean: [Float]
        let norm: Float
        /// 2x-strided subsampled patch for 4x faster coarse search.
        let coarseZeroMean: [Float]
        let coarseNorm: Float
    }

    private static func makePatchTemplate(zeroMean: [Float], norm: Float, pw: Int, ph: Int, channels: Int) -> PatchTemplate {
        var coarse: [Float] = []
        coarse.reserveCapacity(((pw + 1) / 2) * ((ph + 1) / 2) * channels)
        var y = 0
        while y < ph {
            var x = 0
            while x < pw {
                let base = (y * pw + x) * channels
                for c in 0..<channels {
                    coarse.append(zeroMean[base + c])
                }
                x += 2
            }
            y += 2
        }
        // Re-center coarse patch per channel so coarse dot product is exact zero-mean NCC.
        let samplePixels = coarse.count / max(1, channels)
        var sq: Float = 0
        if samplePixels > 0 {
            for c in 0..<channels {
                var sum: Float = 0
                var i = c
                while i < coarse.count { sum += coarse[i]; i += channels }
                let mean = sum / Float(samplePixels)
                i = c
                while i < coarse.count {
                    let d = coarse[i] - mean
                    coarse[i] = d
                    sq += d * d
                    i += channels
                }
            }
        }
        return PatchTemplate(zeroMean: zeroMean, norm: norm, coarseZeroMean: coarse, coarseNorm: sqrt(sq))
    }

    public var backendName: String {
        useColor ? "color_keyframe_ncc" : "gray_keyframe_ncc"
    }

    public private(set) var state: VisualTrackerState = .lost
    public private(set) var lastSample: VisualTrackSample?

    private var grayBank: [PatchTemplate] = []
    private var colorBank: [PatchTemplate] = []
    private var useColor: Bool = false
    public private(set) var patchRadiusX: Int = 6
    public private(set) var patchRadiusY: Int = 6
    private var gridWidth: Int = 0
    private var gridHeight: Int = 0
    private var frameGen: UInt64 = 0
    private var uncertainStreak: Int = 0
    private var smoothVelX: Double = 0
    private var smoothVelY: Double = 0
    private var hasVelocity: Bool = false
    private var nextKeyframeReplaceSlot: Int = 1

    public init() {}

    public static func globalToGrid(point: CGPoint, in frame: LocalVisualFrame) -> CGPoint? {
        let rect = frame.displayRect
        guard rect.width > 0, rect.height > 0, frame.width > 0, frame.height > 0 else { return nil }
        let nx = (point.x - rect.minX) / rect.width
        let ny = (point.y - rect.minY) / rect.height
        // Fail closed on out-of-display coordinates rather than clamping to the screen edge.
        guard nx.isFinite, ny.isFinite, nx >= 0.0, nx <= 1.0, ny >= 0.0, ny <= 1.0 else { return nil }
        let gx = min(Double(frame.width - 1), nx * Double(frame.width))
        let gy = min(Double(frame.height - 1), ny * Double(frame.height))
        return CGPoint(x: gx, y: gy)
    }

    public static func gridToGlobal(point: CGPoint, in frame: LocalVisualFrame) -> CGPoint {
        let rect = frame.displayRect
        let gx = rect.minX + (point.x / Double(max(1, frame.width))) * rect.width
        let gy = rect.minY + (point.y / Double(max(1, frame.height))) * rect.height
        return CGPoint(x: gx, y: gy)
    }

    @discardableResult
    public func initialize(
        on referenceFrame: LocalVisualFrame,
        globalAnchor: CGPoint,
        globalBbox: CGRect?
    ) -> Bool {
        guard referenceFrame.width >= 32,
              referenceFrame.height >= 24,
              referenceFrame.gray.count == referenceFrame.width * referenceFrame.height,
              let gridPt = Self.globalToGrid(point: globalAnchor, in: referenceFrame) else {
            state = .lost
            lastSample = nil
            return false
        }

        let cx = Int(gridPt.x.rounded())
        let cy = Int(gridPt.y.rounded())

        let candidateRadii: [(rx: Int, ry: Int)]
        if let bbox = globalBbox, bbox.width > 0, bbox.height > 0,
           referenceFrame.displayRect.width > 0, referenceFrame.displayRect.height > 0 {
            let rx = max(4, min(18, Int(((bbox.width / referenceFrame.displayRect.width) * Double(referenceFrame.width) * 0.5).rounded())))
            let ry = max(4, min(18, Int(((bbox.height / referenceFrame.displayRect.height) * Double(referenceFrame.height) * 0.5).rounded())))
            candidateRadii = [(rx, ry), (max(rx, 8), max(ry, 8))]
        } else {
            candidateRadii = [(6, 6), (10, 10), (14, 14)]
        }

        let hasColor = referenceFrame.bgra != nil
        var chosen: (rx: Int, ry: Int, grayTpl: PatchTemplate, colorTpl: PatchTemplate?, std: Float)?
        for (rawRx, rawRy) in candidateRadii {
            let rx = min(rawRx, max(3, min(cx, referenceFrame.width - 1 - cx)))
            let ry = min(rawRy, max(3, min(cy, referenceFrame.height - 1 - cy)))
            guard rx >= 3, ry >= 3 else { continue }
            let (gZm, gNorm, gStd) = Self.extractZeroMeanGrayPatch(
                gray: referenceFrame.gray,
                width: referenceFrame.width,
                height: referenceFrame.height,
                cx: cx,
                cy: cy,
                rx: rx,
                ry: ry
            )
            var cTpl: PatchTemplate?
            var effectiveStd = gStd
            let pw = rx * 2 + 1
            let ph = ry * 2 + 1
            if hasColor, let bgra = referenceFrame.bgra {
                let (cZm, cNorm, cStd) = Self.extractZeroMeanColorPatch(
                    bgra: bgra,
                    width: referenceFrame.width,
                    height: referenceFrame.height,
                    cx: cx,
                    cy: cy,
                    rx: rx,
                    ry: ry
                )
                if cNorm > 1e-3 {
                    cTpl = Self.makePatchTemplate(zeroMean: cZm, norm: cNorm, pw: pw, ph: ph, channels: 3)
                    effectiveStd = max(gStd, cStd)
                }
            }
            let gTpl = Self.makePatchTemplate(zeroMean: gZm, norm: gNorm, pw: pw, ph: ph, channels: 1)
            if chosen == nil || effectiveStd > chosen!.std {
                chosen = (rx, ry, gTpl, cTpl, effectiveStd)
            }
            if effectiveStd >= 10.0 {
                chosen = (rx, ry, gTpl, cTpl, effectiveStd)
                break
            }
        }

        guard let best = chosen, best.std >= 3.0, (best.grayTpl.norm > 1e-3 || (best.colorTpl?.norm ?? 0) > 1e-3) else {
            state = .lost
            lastSample = nil
            return false
        }

        patchRadiusX = best.rx
        patchRadiusY = best.ry
        grayBank = [best.grayTpl]
        if let cTpl = best.colorTpl {
            colorBank = [cTpl]
            useColor = true
        } else {
            colorBank = []
            useColor = false
        }
        nextKeyframeReplaceSlot = 1
        gridWidth = referenceFrame.width
        gridHeight = referenceFrame.height
        frameGen = referenceFrame.frameGen
        uncertainStreak = 0
        smoothVelX = 0
        smoothVelY = 0
        hasVelocity = false
        state = .tracking
        lastSample = VisualTrackSample(
            localSeq: referenceFrame.localSeq,
            monotonicMs: referenceFrame.captureMonotonicMs,
            globalPoint: globalAnchor,
            gridPoint: gridPt,
            velocityGlobalPerSec: .zero,
            confidence: 1.0,
            secondPeakConfidence: 0.0,
            state: .tracking
        )
        return true
    }

    /// Evaluates appearance consistency in a tight local neighborhood around an external
    /// proposal (e.g. Apple Vision) against the `F0` + keyframe bank.
    func verifyProposal(
        in frame: LocalVisualFrame,
        proposedGrid: CGPoint,
        localRadius: Int = 3
    ) -> (gridPoint: CGPoint, confidence: Double, secondPeakConfidence: Double)? {
        guard !grayBank.isEmpty,
              frame.width == gridWidth,
              frame.height == gridHeight,
              frame.frameGen == frameGen,
              frame.gray.count == gridWidth * gridHeight else {
            return nil
        }
        let clampedX = max(patchRadiusX, min(frame.width - 1 - patchRadiusX, Int(proposedGrid.x.rounded())))
        let clampedY = max(patchRadiusY, min(frame.height - 1 - patchRadiusY, Int(proposedGrid.y.rounded())))
        let minX = max(patchRadiusX, clampedX - localRadius)
        let maxX = min(frame.width - 1 - patchRadiusX, clampedX + localRadius)
        let minY = max(patchRadiusY, clampedY - localRadius)
        let maxY = min(frame.height - 1 - patchRadiusY, clampedY + localRadius)

        let useCoarseSubsample = patchRadiusX >= 10 && patchRadiusY >= 10
        // Fast exact check right at proposed center first; skip full neighborhood if already high confidence.
        let exactCenterNcc = bestBankNcc(frame: frame, cx: clampedX, cy: clampedY, coarse: false)
        var bestX = clampedX
        var bestY = clampedY
        var bestNcc = exactCenterNcc
        if bestNcc < 0.88 {
            // Coarse stride-2 check around localRadius, then 1px refine around coarse best
            // while guaranteeing we never score below exactCenterNcc.
            var coarseBestX = clampedX
            var coarseBestY = clampedY
            var coarseBestNcc: Double = -1.0
            var sy = minY
            while sy <= maxY {
                var sx = minX
                while sx <= maxX {
                    let ncc = bestBankNcc(frame: frame, cx: sx, cy: sy, coarse: useCoarseSubsample)
                    if ncc > coarseBestNcc {
                        coarseBestNcc = ncc
                        coarseBestX = sx
                        coarseBestY = sy
                    }
                    sx += 2
                }
                sy += 2
            }
            let rMinX = max(minX, coarseBestX - 1)
            let rMaxX = min(maxX, coarseBestX + 1)
            let rMinY = max(minY, coarseBestY - 1)
            let rMaxY = min(maxY, coarseBestY + 1)
            for fy in rMinY...rMaxY {
                for fx in rMinX...rMaxX {
                    let ncc = bestBankNcc(frame: frame, cx: fx, cy: fy, coarse: false)
                    if ncc > bestNcc {
                        bestNcc = ncc
                        bestX = fx
                        bestY = fy
                    }
                }
            }
        }
        // Check mild scale shift (+/-15%) when appearance dips slightly.
        if bestNcc < 0.78 && bestNcc >= 0.45 {
            let scaled = bestScaledBankNcc(frame: frame, cx: bestX, cy: bestY)
            if scaled > bestNcc {
                bestNcc = scaled
            }
        }
        return (CGPoint(x: Double(bestX), y: Double(bestY)), bestNcc, 0.0)
    }

    /// Commits an externally verified tracking point (e.g. from Hybrid Vision+NCC),
    /// keeping velocity estimates and anti-drift keyframe bank synchronized.
    @discardableResult
    func commitVerifiedObservation(
        frame: LocalVisualFrame,
        gridPoint: CGPoint,
        confidence: Double,
        secondPeakConfidence: Double = 0.0,
        externalConfidence: Double? = nil
    ) -> VisualTrackSample {
        let prev = lastSample
        let dtSec = prev.map { max(0.0, (frame.captureMonotonicMs - $0.monotonicMs) / 1000.0) } ?? 0
        uncertainStreak = 0
        state = .tracking
        let globalPoint = Self.gridToGlobal(point: gridPoint, in: frame)
        if let prev, dtSec > 0.005 && dtSec <= 0.5 {
            let instVx = max(-Self.maxSpeedGlobalPerSec, min(Self.maxSpeedGlobalPerSec, (globalPoint.x - prev.globalPoint.x) / dtSec))
            let instVy = max(-Self.maxSpeedGlobalPerSec, min(Self.maxSpeedGlobalPerSec, (globalPoint.y - prev.globalPoint.y) / dtSec))
            if hasVelocity {
                smoothVelX = smoothVelX * 0.55 + instVx * 0.45
                smoothVelY = smoothVelY * 0.55 + instVy * 0.45
            } else {
                smoothVelX = instVx
                smoothVelY = instVy
                hasVelocity = true
            }
        }
        maybeAddKeyframe(
            frame: frame,
            cx: Int(gridPoint.x.rounded()),
            cy: Int(gridPoint.y.rounded()),
            confidence: confidence,
            secondPeak: secondPeakConfidence,
            externalConfidence: externalConfidence
        )
        let sample = VisualTrackSample(
            localSeq: frame.localSeq,
            monotonicMs: frame.captureMonotonicMs,
            globalPoint: globalPoint,
            gridPoint: gridPoint,
            velocityGlobalPerSec: CGVector(dx: smoothVelX, dy: smoothVelY),
            confidence: max(0.0, min(1.0, confidence)),
            secondPeakConfidence: max(0.0, min(1.0, secondPeakConfidence)),
            state: .tracking
        )
        lastSample = sample
        return sample
    }

    public func update(with frame: LocalVisualFrame) -> VisualTrackSample {
        guard let prev = lastSample,
              !grayBank.isEmpty,
              frame.width == gridWidth,
              frame.height == gridHeight,
              frame.frameGen == frameGen,
              frame.gray.count == gridWidth * gridHeight else {
            state = .lost
            let fallbackPt = lastSample?.globalPoint ?? .zero
            let sample = VisualTrackSample(
                localSeq: frame.localSeq,
                monotonicMs: frame.captureMonotonicMs,
                globalPoint: fallbackPt,
                gridPoint: lastSample?.gridPoint ?? .zero,
                velocityGlobalPerSec: .zero,
                confidence: 0,
                secondPeakConfidence: 0,
                state: .lost
            )
            lastSample = sample
            return sample
        }

        let dtSec = max(0.0, (frame.captureMonotonicMs - prev.monotonicMs) / 1000.0)

        // Hypothesis 1: screen-space velocity prediction (camera-followed or static-view targets).
        var h1X = prev.gridPoint.x
        var h1Y = prev.gridPoint.y
        if hasVelocity && dtSec > 0 && dtSec <= 0.35 && frame.displayRect.width > 0 && frame.displayRect.height > 0 {
            let velGridX = (smoothVelX / frame.displayRect.width) * Double(frame.width)
            let velGridY = (smoothVelY / frame.displayRect.height) * Double(frame.height)
            h1X += max(-32.0, min(32.0, velGridX * dtSec))
            h1Y += max(-32.0, min(32.0, velGridY * dtSec))
        }
        h1X = max(Double(patchRadiusX), min(Double(frame.width - 1 - patchRadiusX), h1X))
        h1Y = max(Double(patchRadiusY), min(Double(frame.height - 1 - patchRadiusY), h1Y))

        var searchCenters: [(x: Int, y: Int)] = [(Int(h1X.rounded()), Int(h1Y.rounded()))]

        // Hypothesis 2: background-scroll-compensated prediction (world-attached targets).
        if frame.globalMotionConfidence >= 0.35 {
            let h2X = max(Double(patchRadiusX), min(Double(frame.width - 1 - patchRadiusX), prev.gridPoint.x + frame.globalMotionDx))
            let h2Y = max(Double(patchRadiusY), min(Double(frame.height - 1 - patchRadiusY), prev.gridPoint.y + frame.globalMotionDy))
            if hypot(h2X - h1X, h2Y - h1Y) >= 3.0 {
                searchCenters.append((Int(h2X.rounded()), Int(h2Y.rounded())))
            }
        }

        let searchRadius = (state == .uncertain || dtSec > 0.12) ? 26 : 18
        let useCoarseSubsample = patchRadiusX >= 10 && patchRadiusY >= 10
        var bestX = searchCenters[0].x
        var bestY = searchCenters[0].y
        var bestNcc: Double = -1.0

        var coarseCandidates: [(x: Int, y: Int, ncc: Double)] = []
        coarseCandidates.reserveCapacity(512)
        var visitedCoarse = Set<Int>()
        visitedCoarse.reserveCapacity(512)

        for center in searchCenters {
            let minX = max(patchRadiusX, center.x - searchRadius)
            let maxX = min(frame.width - 1 - patchRadiusX, center.x + searchRadius)
            let minY = max(patchRadiusY, center.y - searchRadius)
            let maxY = min(frame.height - 1 - patchRadiusY, center.y + searchRadius)

            var sy = minY
            while sy <= maxY {
                var sx = minX
                while sx <= maxX {
                    let key = sy * frame.width + sx
                    if visitedCoarse.insert(key).inserted {
                        let ncc = bestBankNcc(frame: frame, cx: sx, cy: sy, coarse: useCoarseSubsample)
                        coarseCandidates.append((sx, sy, ncc))
                        if ncc > bestNcc {
                            bestNcc = ncc
                            bestX = sx
                            bestY = sy
                        }
                    }
                    sx += 2
                }
                sy += 2
            }

            // Dense 1px neighborhood around each hypothesis center (+/-3px) catches thin sprites.
            let fineMinX = max(minX, center.x - 3)
            let fineMaxX = min(maxX, center.x + 3)
            let fineMinY = max(minY, center.y - 3)
            let fineMaxY = min(maxY, center.y + 3)
            if fineMinY <= fineMaxY && fineMinX <= fineMaxX {
                for fy in fineMinY...fineMaxY {
                    for fx in fineMinX...fineMaxX {
                        let key = fy * frame.width + fx
                        if visitedCoarse.insert(key).inserted {
                            let ncc = bestBankNcc(frame: frame, cx: fx, cy: fy, coarse: useCoarseSubsample)
                            coarseCandidates.append((fx, fy, ncc))
                            if ncc > bestNcc {
                                bestNcc = ncc
                                bestX = fx
                                bestY = fy
                            }
                        }
                    }
                }
            }
        }

        // Refine 1px neighborhood around top-6 distinct coarse peaks using full-resolution patch.
        coarseCandidates.sort { $0.ncc > $1.ncc }
        var refinedCenters: [(x: Int, y: Int)] = []
        bestNcc = -1.0
        for cand in coarseCandidates {
            if refinedCenters.count >= 6 { break }
            let distinct = refinedCenters.allSatisfy { hypot(Double($0.x - cand.x), Double($0.y - cand.y)) >= 4.0 }
            if !distinct { continue }
            refinedCenters.append((cand.x, cand.y))
            let minX = max(patchRadiusX, cand.x - 1)
            let maxX = min(frame.width - 1 - patchRadiusX, cand.x + 1)
            let minY = max(patchRadiusY, cand.y - 1)
            let maxY = min(frame.height - 1 - patchRadiusY, cand.y + 1)
            for fy in minY...maxY {
                for fx in minX...maxX {
                    let ncc = bestBankNcc(frame: frame, cx: fx, cy: fy, coarse: false)
                    if ncc > bestNcc {
                        bestNcc = ncc
                        bestX = fx
                        bestY = fy
                    }
                }
            }
        }

        // Odd-parity dense 1px rescue: only runs if stride-2 search failed to reach tracking
        // confidence, preventing false-lost on sharp-bordered small sprites shifting by odd pixels.
        if bestNcc < Self.minTrackingConfidence {
            let rescueRadius = min(searchRadius, 16)
            for center in searchCenters {
                let minX = max(patchRadiusX, center.x - rescueRadius)
                let maxX = min(frame.width - 1 - patchRadiusX, center.x + rescueRadius)
                let minY = max(patchRadiusY, center.y - rescueRadius)
                let maxY = min(frame.height - 1 - patchRadiusY, center.y + rescueRadius)
                for fy in minY...maxY {
                    for fx in minX...maxX {
                        let key = fy * frame.width + fx
                        if visitedCoarse.insert(key).inserted {
                            let ncc = bestBankNcc(frame: frame, cx: fx, cy: fy, coarse: false)
                            if ncc > bestNcc {
                                bestNcc = ncc
                                bestX = fx
                                bestY = fy
                            }
                        }
                    }
                }
            }
        }

        // Multi-scale rescue (+/-15%) when base-scale match dips.
        if bestNcc < 0.78 && bestNcc >= 0.45 {
            var scaleBest = bestNcc
            var scaleX = bestX
            var scaleY = bestY
            for rc in [(bestX, bestY)] + refinedCenters.prefix(2) {
                let sNcc = bestScaledBankNcc(frame: frame, cx: rc.0, cy: rc.1)
                if sNcc > scaleBest {
                    scaleBest = sNcc
                    scaleX = rc.0
                    scaleY = rc.1
                }
            }
            bestNcc = scaleBest
            bestX = scaleX
            bestY = scaleY
        }

        // Competing distant peak check (distance >= 5 grid px).
        var secondPeakNcc: Double = -1.0
        for cand in coarseCandidates {
            if hypot(Double(cand.x - bestX), Double(cand.y - bestY)) >= 5.0 {
                secondPeakNcc = max(secondPeakNcc, cand.ncc)
                break
            }
        }

        let nextState: VisualTrackerState
        if bestNcc >= Self.minTrackingConfidence &&
            secondPeakNcc < bestNcc - Self.minPeakMargin {
            uncertainStreak = 0
            nextState = .tracking
        } else if bestNcc >= Self.minUncertainConfidence {
            uncertainStreak += 1
            nextState = uncertainStreak >= Self.maxConsecutiveUncertain ? .lost : .uncertain
        } else {
            uncertainStreak = Self.maxConsecutiveUncertain
            nextState = .lost
        }
        state = nextState

        let gridPoint = nextState == .lost
            ? prev.gridPoint
            : CGPoint(x: Double(bestX), y: Double(bestY))
        let globalPoint = nextState == .lost
            ? prev.globalPoint
            : Self.gridToGlobal(point: gridPoint, in: frame)

        if nextState == .tracking {
            if dtSec > 0.005 && dtSec <= 0.5 {
                let instVx = max(-Self.maxSpeedGlobalPerSec, min(Self.maxSpeedGlobalPerSec, (globalPoint.x - prev.globalPoint.x) / dtSec))
                let instVy = max(-Self.maxSpeedGlobalPerSec, min(Self.maxSpeedGlobalPerSec, (globalPoint.y - prev.globalPoint.y) / dtSec))
                if hasVelocity {
                    smoothVelX = smoothVelX * 0.55 + instVx * 0.45
                    smoothVelY = smoothVelY * 0.55 + instVy * 0.45
                } else {
                    smoothVelX = instVx
                    smoothVelY = instVy
                    hasVelocity = true
                }
            }
            maybeAddKeyframe(frame: frame, cx: bestX, cy: bestY, confidence: bestNcc, secondPeak: secondPeakNcc)
        } else if nextState == .lost || dtSec > 0.5 {
            smoothVelX = 0
            smoothVelY = 0
            hasVelocity = false
        }

        let sample = VisualTrackSample(
            localSeq: frame.localSeq,
            monotonicMs: frame.captureMonotonicMs,
            globalPoint: globalPoint,
            gridPoint: gridPoint,
            velocityGlobalPerSec: CGVector(dx: smoothVelX, dy: smoothVelY),
            confidence: max(0.0, min(1.0, bestNcc)),
            secondPeakConfidence: max(0.0, min(1.0, secondPeakNcc)),
            state: nextState
        )
        lastSample = sample
        return sample
    }

    private func maybeAddKeyframe(
        frame: LocalVisualFrame,
        cx: Int,
        cy: Int,
        confidence: Double,
        secondPeak: Double,
        externalConfidence: Double? = nil
    ) {
        let dualVerified = (externalConfidence ?? 0) >= 0.80 && confidence >= 0.58
        let selfVerified = confidence >= 0.72 && secondPeak < confidence - 0.08
        guard dualVerified || selfVerified else { return }
        guard cx >= patchRadiusX, cx < frame.width - patchRadiusX,
              cy >= patchRadiusY, cy < frame.height - patchRadiusY else { return }
        let minF0Anchor: Double = dualVerified ? 0.55 : 0.58

        if useColor, let bgra = frame.bgra, !colorBank.isEmpty {
            let (zm, norm, std) = Self.extractZeroMeanColorPatch(
                bgra: bgra, width: frame.width, height: frame.height,
                cx: cx, cy: cy, rx: patchRadiusX, ry: patchRadiusY
            )
            guard std >= 4.0, norm > 1e-3 else { return }
            let nccF0 = Self.templateDot(zm, norm, colorBank[0])
            guard nccF0 >= minF0Anchor else { return } // Anchor to F0 to prevent gradual drift.
            let maxExisting = colorBank.map { Self.templateDot(zm, norm, $0) }.max() ?? 1.0
            guard maxExisting <= 0.90 else { return }
            let pw = patchRadiusX * 2 + 1
            let ph = patchRadiusY * 2 + 1
            let newTpl = Self.makePatchTemplate(zeroMean: zm, norm: norm, pw: pw, ph: ph, channels: 3)
            if colorBank.count < Self.maxKeyframeBankSize {
                colorBank.append(newTpl)
            } else {
                colorBank[nextKeyframeReplaceSlot] = newTpl
                nextKeyframeReplaceSlot = 1 + (nextKeyframeReplaceSlot % (Self.maxKeyframeBankSize - 1))
            }
            // Keep gray bank aligned for fallback.
            let (gzm, gnorm, _) = Self.extractZeroMeanGrayPatch(
                gray: frame.gray, width: frame.width, height: frame.height,
                cx: cx, cy: cy, rx: patchRadiusX, ry: patchRadiusY
            )
            if gnorm > 1e-3 {
                let gTpl = Self.makePatchTemplate(zeroMean: gzm, norm: gnorm, pw: pw, ph: ph, channels: 1)
                if grayBank.count < Self.maxKeyframeBankSize {
                    grayBank.append(gTpl)
                } else {
                    grayBank[min(grayBank.count - 1, nextKeyframeReplaceSlot)] = gTpl
                }
            }
            return
        }

        guard !grayBank.isEmpty else { return }
        let (zm, norm, std) = Self.extractZeroMeanGrayPatch(
            gray: frame.gray, width: frame.width, height: frame.height,
            cx: cx, cy: cy, rx: patchRadiusX, ry: patchRadiusY
        )
        guard std >= 4.0, norm > 1e-3 else { return }
        let nccF0 = Self.templateDot(zm, norm, grayBank[0])
        guard nccF0 >= minF0Anchor else { return }
        let maxExisting = grayBank.map { Self.templateDot(zm, norm, $0) }.max() ?? 1.0
        guard maxExisting <= 0.90 else { return }
        let newTpl = Self.makePatchTemplate(zeroMean: zm, norm: norm, pw: patchRadiusX * 2 + 1, ph: patchRadiusY * 2 + 1, channels: 1)
        if grayBank.count < Self.maxKeyframeBankSize {
            grayBank.append(newTpl)
        } else {
            grayBank[nextKeyframeReplaceSlot] = newTpl
            nextKeyframeReplaceSlot = 1 + (nextKeyframeReplaceSlot % (Self.maxKeyframeBankSize - 1))
        }
    }

    private static func templateDot(_ a: [Float], _ aNorm: Float, _ b: PatchTemplate) -> Double {
        guard a.count == b.zeroMean.count, aNorm > 1e-3, b.norm > 1e-3 else { return 0 }
        var dot: Float = 0
        for i in 0..<a.count { dot += a[i] * b.zeroMean[i] }
        return Double(dot / (aNorm * b.norm))
    }

    private static func extractZeroMeanGrayPatch(
        gray: [UInt8],
        width: Int,
        height: Int,
        cx: Int,
        cy: Int,
        rx: Int,
        ry: Int
    ) -> (zeroMean: [Float], norm: Float, std: Float) {
        let pw = rx * 2 + 1
        let ph = ry * 2 + 1
        let count = pw * ph
        var raw = [Float](repeating: 0, count: count)
        var sum: Float = 0
        var idx = 0
        for dy in -ry...ry {
            let py = max(0, min(height - 1, cy + dy))
            let rowOff = py * width
            for dx in -rx...rx {
                let px = max(0, min(width - 1, cx + dx))
                let v = Float(gray[rowOff + px])
                raw[idx] = v
                sum += v
                idx += 1
            }
        }
        let mean = sum / Float(count)
        var sq: Float = 0
        for i in 0..<count {
            let d = raw[i] - mean
            raw[i] = d
            sq += d * d
        }
        let norm = sqrt(sq)
        let std = sqrt(sq / Float(count))
        return (raw, norm, std)
    }

    private static func extractZeroMeanColorPatch(
        bgra: [UInt8],
        width: Int,
        height: Int,
        cx: Int,
        cy: Int,
        rx: Int,
        ry: Int
    ) -> (zeroMean: [Float], norm: Float, std: Float) {
        let pw = rx * 2 + 1
        let ph = ry * 2 + 1
        let pixels = pw * ph
        let count = pixels * 3
        var raw = [Float](repeating: 0, count: count)
        var sumB: Float = 0
        var sumG: Float = 0
        var sumR: Float = 0
        var idx = 0
        for dy in -ry...ry {
            let py = max(0, min(height - 1, cy + dy))
            let rowOff = py * width
            for dx in -rx...rx {
                let px = max(0, min(width - 1, cx + dx))
                let pOff = (rowOff + px) * 4
                let b = Float(bgra[pOff])
                let g = Float(bgra[pOff + 1])
                let r = Float(bgra[pOff + 2])
                raw[idx] = b
                raw[idx + 1] = g
                raw[idx + 2] = r
                sumB += b
                sumG += g
                sumR += r
                idx += 3
            }
        }
        let meanB = sumB / Float(pixels)
        let meanG = sumG / Float(pixels)
        let meanR = sumR / Float(pixels)
        var sq: Float = 0
        var i = 0
        while i < count {
            let db = raw[i] - meanB
            let dg = raw[i + 1] - meanG
            let dr = raw[i + 2] - meanR
            raw[i] = db
            raw[i + 1] = dg
            raw[i + 2] = dr
            sq += db * db + dg * dg + dr * dr
            i += 3
        }
        let norm = sqrt(sq)
        let std = sqrt(sq / Float(count))
        return (raw, norm, std)
    }

    private func bestBankNcc(frame: LocalVisualFrame, cx: Int, cy: Int, coarse: Bool = false) -> Double {
        if useColor, let bgra = frame.bgra, !colorBank.isEmpty {
            return computeColorBankNcc(bgra: bgra, width: frame.width, cx: cx, cy: cy, coarse: coarse)
        }
        return computeGrayBankNcc(gray: frame.gray, width: frame.width, cx: cx, cy: cy, coarse: coarse)
    }

    private func computeGrayBankNcc(gray: [UInt8], width: Int, cx: Int, cy: Int, coarse: Bool) -> Double {
        let bankCount = grayBank.count
        let step = coarse ? 2 : 1
        let startY = cy - patchRadiusY
        let endY = cy + patchRadiusY
        let startX = cx - patchRadiusX
        let endX = cx + patchRadiusX

        let t0 = coarse ? grayBank[0].coarseZeroMean : grayBank[0].zeroMean
        let n0 = coarse ? grayBank[0].coarseNorm : grayBank[0].norm
        let t1 = bankCount > 1 ? (coarse ? grayBank[1].coarseZeroMean : grayBank[1].zeroMean) : []
        let n1 = bankCount > 1 ? (coarse ? grayBank[1].coarseNorm : grayBank[1].norm) : 0
        let t2 = bankCount > 2 ? (coarse ? grayBank[2].coarseZeroMean : grayBank[2].zeroMean) : []
        let n2 = bankCount > 2 ? (coarse ? grayBank[2].coarseNorm : grayBank[2].norm) : 0
        let t3 = bankCount > 3 ? (coarse ? grayBank[3].coarseZeroMean : grayBank[3].zeroMean) : []
        let n3 = bankCount > 3 ? (coarse ? grayBank[3].coarseNorm : grayBank[3].norm) : 0

        var d0: Float = 0, d1: Float = 0, d2: Float = 0, d3: Float = 0
        var sum: Float = 0
        var sumSq: Float = 0
        var count: Float = 0
        var k = 0

        gray.withUnsafeBufferPointer { gBuf in
            var py = startY
            while py <= endY {
                var gIdx = py * width + startX
                var px = startX
                while px <= endX {
                    let v = Float(gBuf[gIdx])
                    sum += v
                    sumSq += v * v
                    d0 += t0[k] * v
                    if bankCount > 1 { d1 += t1[k] * v }
                    if bankCount > 2 { d2 += t2[k] * v }
                    if bankCount > 3 { d3 += t3[k] * v }
                    gIdx += step
                    px += step
                    k += 1
                    count += 1
                }
                py += step
            }
        }
        guard count > 0 else { return 0 }
        let mean = sum / count
        let candNorm = sqrt(max(Float(0), sumSq - count * mean * mean))
        guard candNorm > 1e-3 else { return 0 }
        var best: Double = n0 > 1e-3 ? Double(d0 / (n0 * candNorm)) : -1.0
        if bankCount > 1 && n1 > 1e-3 { best = max(best, Double(d1 / (n1 * candNorm))) }
        if bankCount > 2 && n2 > 1e-3 { best = max(best, Double(d2 / (n2 * candNorm))) }
        if bankCount > 3 && n3 > 1e-3 { best = max(best, Double(d3 / (n3 * candNorm))) }
        return best
    }

    private func computeColorBankNcc(bgra: [UInt8], width: Int, cx: Int, cy: Int, coarse: Bool) -> Double {
        let bankCount = colorBank.count
        let step = coarse ? 2 : 1
        let startY = cy - patchRadiusY
        let endY = cy + patchRadiusY
        let startX = cx - patchRadiusX
        let endX = cx + patchRadiusX

        let t0 = coarse ? colorBank[0].coarseZeroMean : colorBank[0].zeroMean
        let n0 = coarse ? colorBank[0].coarseNorm : colorBank[0].norm
        let t1 = bankCount > 1 ? (coarse ? colorBank[1].coarseZeroMean : colorBank[1].zeroMean) : []
        let n1 = bankCount > 1 ? (coarse ? colorBank[1].coarseNorm : colorBank[1].norm) : 0
        let t2 = bankCount > 2 ? (coarse ? colorBank[2].coarseZeroMean : colorBank[2].zeroMean) : []
        let n2 = bankCount > 2 ? (coarse ? colorBank[2].coarseNorm : colorBank[2].norm) : 0
        let t3 = bankCount > 3 ? (coarse ? colorBank[3].coarseZeroMean : colorBank[3].zeroMean) : []
        let n3 = bankCount > 3 ? (coarse ? colorBank[3].coarseNorm : colorBank[3].norm) : 0

        var d0: Float = 0, d1: Float = 0, d2: Float = 0, d3: Float = 0
        var sumB: Float = 0, sumG: Float = 0, sumR: Float = 0
        var sumSqB: Float = 0, sumSqG: Float = 0, sumSqR: Float = 0
        var pixels: Float = 0
        var k = 0

        bgra.withUnsafeBufferPointer { pBuf in
            var py = startY
            while py <= endY {
                var pOff = (py * width + startX) * 4
                var px = startX
                while px <= endX {
                    let b = Float(pBuf[pOff])
                    let g = Float(pBuf[pOff + 1])
                    let r = Float(pBuf[pOff + 2])
                    sumB += b; sumG += g; sumR += r
                    sumSqB += b * b; sumSqG += g * g; sumSqR += r * r
                    d0 += t0[k] * b + t0[k + 1] * g + t0[k + 2] * r
                    if bankCount > 1 { d1 += t1[k] * b + t1[k + 1] * g + t1[k + 2] * r }
                    if bankCount > 2 { d2 += t2[k] * b + t2[k + 1] * g + t2[k + 2] * r }
                    if bankCount > 3 { d3 += t3[k] * b + t3[k + 1] * g + t3[k + 2] * r }
                    pOff += step * 4
                    px += step
                    k += 3
                    pixels += 1
                }
                py += step
            }
        }
        guard pixels > 0 else { return 0 }
        let meanB = sumB / pixels
        let meanG = sumG / pixels
        let meanR = sumR / pixels
        let variance =
            max(Float(0), sumSqB - pixels * meanB * meanB) +
            max(Float(0), sumSqG - pixels * meanG * meanG) +
            max(Float(0), sumSqR - pixels * meanR * meanR)
        let candNorm = sqrt(variance)
        guard candNorm > 1e-3 else { return 0 }
        var best: Double = n0 > 1e-3 ? Double(d0 / (n0 * candNorm)) : -1.0
        if bankCount > 1 && n1 > 1e-3 { best = max(best, Double(d1 / (n1 * candNorm))) }
        if bankCount > 2 && n2 > 1e-3 { best = max(best, Double(d2 / (n2 * candNorm))) }
        if bankCount > 3 && n3 > 1e-3 { best = max(best, Double(d3 / (n3 * candNorm))) }
        return best
    }

    /// Evaluates scaled candidate patches (`0.85x` and `1.15x`) against the `F0` + keyframe bank.
    private func bestScaledBankNcc(frame: LocalVisualFrame, cx: Int, cy: Int) -> Double {
        let scales: [Double] = [0.85, 1.15]
        var best: Double = -1.0
        for s in scales {
            if useColor, let bgra = frame.bgra, !colorBank.isEmpty {
                let pixels = Float((patchRadiusX * 2 + 1) * (patchRadiusY * 2 + 1))
                let bankCount = colorBank.count
                var dots = [Float](repeating: 0, count: bankCount)
                var sumB: Float = 0, sumG: Float = 0, sumR: Float = 0
                var sumSqB: Float = 0, sumSqG: Float = 0, sumSqR: Float = 0
                var k = 0
                for dy in -patchRadiusY...patchRadiusY {
                    let py = max(0, min(frame.height - 1, Int((Double(cy) + Double(dy) * s).rounded())))
                    let rowOff = py * frame.width
                    for dx in -patchRadiusX...patchRadiusX {
                        let px = max(0, min(frame.width - 1, Int((Double(cx) + Double(dx) * s).rounded())))
                        let pOff = (rowOff + px) * 4
                        let b = Float(bgra[pOff])
                        let g = Float(bgra[pOff + 1])
                        let r = Float(bgra[pOff + 2])
                        sumB += b; sumG += g; sumR += r
                        sumSqB += b * b; sumSqG += g * g; sumSqR += r * r
                        for idx in 0..<bankCount {
                            let tpl = colorBank[idx].zeroMean
                            dots[idx] += tpl[k] * b + tpl[k + 1] * g + tpl[k + 2] * r
                        }
                        k += 3
                    }
                }
                let meanB = sumB / pixels
                let meanG = sumG / pixels
                let meanR = sumR / pixels
                let variance =
                    max(Float(0), sumSqB - pixels * meanB * meanB) +
                    max(Float(0), sumSqG - pixels * meanG * meanG) +
                    max(Float(0), sumSqR - pixels * meanR * meanR)
                let candNorm = sqrt(variance)
                if candNorm > 1e-3 {
                    for idx in 0..<bankCount {
                        let tn = colorBank[idx].norm
                        if tn > 1e-3 {
                            best = max(best, Double(dots[idx] / (tn * candNorm)))
                        }
                    }
                }
            } else {
                let count = Float((patchRadiusX * 2 + 1) * (patchRadiusY * 2 + 1))
                let bankCount = grayBank.count
                var dots = [Float](repeating: 0, count: bankCount)
                var sum: Float = 0, sumSq: Float = 0
                var k = 0
                for dy in -patchRadiusY...patchRadiusY {
                    let py = max(0, min(frame.height - 1, Int((Double(cy) + Double(dy) * s).rounded())))
                    let rowOff = py * frame.width
                    for dx in -patchRadiusX...patchRadiusX {
                        let px = max(0, min(frame.width - 1, Int((Double(cx) + Double(dx) * s).rounded())))
                        let v = Float(frame.gray[rowOff + px])
                        sum += v
                        sumSq += v * v
                        for idx in 0..<bankCount {
                            dots[idx] += grayBank[idx].zeroMean[k] * v
                        }
                        k += 1
                    }
                }
                let mean = sum / count
                let variance = max(Float(0), sumSq - count * mean * mean)
                let candNorm = sqrt(variance)
                if candNorm > 1e-3 {
                    for idx in 0..<bankCount {
                        let tn = grayBank[idx].norm
                        if tn > 1e-3 {
                            best = max(best, Double(dots[idx] / (tn * candNorm)))
                        }
                    }
                }
            }
        }
        return best
    }
}

/// Pure Apple Vision `VNTrackObjectRequest` tracker (useful as an isolated benchmark
/// baseline and internal tracking engine for `HybridLocalTargetTracker`).
public final class VisionLocalTargetTracker: LocalTargetTracker {
    public var backendName: String { "apple_vision_fast" }
    public private(set) var state: VisualTrackerState = .lost
    public private(set) var lastSample: VisualTrackSample?

    private var sequenceHandler = VNSequenceRequestHandler()
    private var lastObservation: VNDetectedObjectObservation?
    private var gridWidth: Int = 0
    private var gridHeight: Int = 0
    private var frameGen: UInt64 = 0
    private var roiHalfW: Double = 12
    private var roiHalfH: Double = 12
    private var uncertainStreak: Int = 0
    private var smoothVelX: Double = 0
    private var smoothVelY: Double = 0
    private var hasVelocity: Bool = false

    public init() {}

    static func makeVisionNormalizedRect(
        gridCenter: CGPoint,
        halfW: Double,
        halfH: Double,
        width: Int,
        height: Int
    ) -> CGRect {
        let w = Double(max(1, width))
        let h = Double(max(1, height))
        let x0 = max(0.0, min(w - 4.0, gridCenter.x - halfW))
        let y0 = max(0.0, min(h - 4.0, gridCenter.y - halfH))
        let x1 = max(x0 + 4.0, min(w, gridCenter.x + halfW))
        let y1 = max(y0 + 4.0, min(h, gridCenter.y + halfH))
        // Vision uses bottom-left normalized coordinates in [0, 1].
        return CGRect(
            x: x0 / w,
            y: max(0.0, min(1.0, 1.0 - (y1 / h))),
            width: max(0.01, (x1 - x0) / w),
            height: max(0.01, (y1 - y0) / h)
        )
    }

    @discardableResult
    public func initialize(
        on referenceFrame: LocalVisualFrame,
        globalAnchor: CGPoint,
        globalBbox: CGRect?
    ) -> Bool {
        guard referenceFrame.bgra != nil,
              referenceFrame.width >= 32,
              referenceFrame.height >= 24,
              let gridPt = TemplateLocalTargetTracker.globalToGrid(point: globalAnchor, in: referenceFrame) else {
            state = .lost
            lastSample = nil
            return false
        }
        if let bbox = globalBbox, bbox.width > 0, bbox.height > 0,
           referenceFrame.displayRect.width > 0, referenceFrame.displayRect.height > 0 {
            let gw = (bbox.width / referenceFrame.displayRect.width) * Double(referenceFrame.width) * 0.5
            let gh = (bbox.height / referenceFrame.displayRect.height) * Double(referenceFrame.height) * 0.5
            roiHalfW = max(11.0, min(32.0, gw))
            roiHalfH = max(11.0, min(32.0, gh))
        } else {
            roiHalfW = 12.0
            roiHalfH = 12.0
        }

        let normRect = Self.makeVisionNormalizedRect(
            gridCenter: gridPt,
            halfW: roiHalfW,
            halfH: roiHalfH,
            width: referenceFrame.width,
            height: referenceFrame.height
        )
        sequenceHandler = VNSequenceRequestHandler()
        let obs = VNDetectedObjectObservation(boundingBox: normRect)
        // Seed the Vision sequence handler on F0 so the first update tracks directly from F0 -> F1.
        if let pb = referenceFrame.makeBGRAPixelBuffer() {
            let seedReq = VNTrackObjectRequest(detectedObjectObservation: obs)
            seedReq.trackingLevel = .fast
            try? sequenceHandler.perform([seedReq], on: pb)
        }
        lastObservation = obs
        gridWidth = referenceFrame.width
        gridHeight = referenceFrame.height
        frameGen = referenceFrame.frameGen
        uncertainStreak = 0
        smoothVelX = 0
        smoothVelY = 0
        hasVelocity = false
        state = .tracking
        lastSample = VisualTrackSample(
            localSeq: referenceFrame.localSeq,
            monotonicMs: referenceFrame.captureMonotonicMs,
            globalPoint: globalAnchor,
            gridPoint: gridPt,
            velocityGlobalPerSec: .zero,
            confidence: 1.0,
            secondPeakConfidence: 0.0,
            state: .tracking
        )
        return true
    }

    public func update(with frame: LocalVisualFrame) -> VisualTrackSample {
        guard let prev = lastSample,
              let obs = lastObservation,
              frame.width == gridWidth,
              frame.height == gridHeight,
              frame.frameGen == frameGen,
              let pb = frame.makeBGRAPixelBuffer() else {
            state = .lost
            let sample = VisualTrackSample(
                localSeq: frame.localSeq,
                monotonicMs: frame.captureMonotonicMs,
                globalPoint: lastSample?.globalPoint ?? .zero,
                gridPoint: lastSample?.gridPoint ?? .zero,
                velocityGlobalPerSec: .zero,
                confidence: 0,
                secondPeakConfidence: 0,
                state: .lost
            )
            lastSample = sample
            return sample
        }

        let req = VNTrackObjectRequest(detectedObjectObservation: obs)
        req.trackingLevel = .fast
        do {
            try sequenceHandler.perform([req], on: pb)
        } catch {
            state = .lost
            let sample = VisualTrackSample(
                localSeq: frame.localSeq,
                monotonicMs: frame.captureMonotonicMs,
                globalPoint: prev.globalPoint,
                gridPoint: prev.gridPoint,
                velocityGlobalPerSec: .zero,
                confidence: 0,
                secondPeakConfidence: 0,
                state: .lost
            )
            lastSample = sample
            return sample
        }

        guard let nextObs = req.results?.first as? VNDetectedObjectObservation else {
            state = .lost
            let sample = VisualTrackSample(
                localSeq: frame.localSeq,
                monotonicMs: frame.captureMonotonicMs,
                globalPoint: prev.globalPoint,
                gridPoint: prev.gridPoint,
                velocityGlobalPerSec: .zero,
                confidence: 0,
                secondPeakConfidence: 0,
                state: .lost
            )
            lastSample = sample
            return sample
        }

        let conf = Double(nextObs.confidence)
        let nextState: VisualTrackerState
        if conf >= 0.55 {
            uncertainStreak = 0
            nextState = .tracking
            lastObservation = nextObs
        } else if conf >= 0.30 {
            uncertainStreak += 1
            nextState = uncertainStreak >= TemplateLocalTargetTracker.maxConsecutiveUncertain ? .lost : .uncertain
            lastObservation = nextObs
        } else {
            uncertainStreak = TemplateLocalTargetTracker.maxConsecutiveUncertain
            nextState = .lost
        }
        state = nextState

        let gx = Double(nextObs.boundingBox.midX) * Double(frame.width)
        let gy = (1.0 - Double(nextObs.boundingBox.midY)) * Double(frame.height)
        let gridPoint = nextState == .lost
            ? prev.gridPoint
            : CGPoint(
                x: max(0.0, min(Double(frame.width - 1), gx)),
                y: max(0.0, min(Double(frame.height - 1), gy))
            )
        let globalPoint = nextState == .lost
            ? prev.globalPoint
            : TemplateLocalTargetTracker.gridToGlobal(point: gridPoint, in: frame)

        let dtSec = max(0.0, (frame.captureMonotonicMs - prev.monotonicMs) / 1000.0)
        if nextState == .tracking && dtSec > 0.005 && dtSec <= 0.5 {
            let instVx = max(-TemplateLocalTargetTracker.maxSpeedGlobalPerSec, min(TemplateLocalTargetTracker.maxSpeedGlobalPerSec, (globalPoint.x - prev.globalPoint.x) / dtSec))
            let instVy = max(-TemplateLocalTargetTracker.maxSpeedGlobalPerSec, min(TemplateLocalTargetTracker.maxSpeedGlobalPerSec, (globalPoint.y - prev.globalPoint.y) / dtSec))
            if hasVelocity {
                smoothVelX = smoothVelX * 0.55 + instVx * 0.45
                smoothVelY = smoothVelY * 0.55 + instVy * 0.45
            } else {
                smoothVelX = instVx
                smoothVelY = instVy
                hasVelocity = true
            }
        } else if nextState == .lost || dtSec > 0.5 {
            smoothVelX = 0
            smoothVelY = 0
            hasVelocity = false
        }

        let sample = VisualTrackSample(
            localSeq: frame.localSeq,
            monotonicMs: frame.captureMonotonicMs,
            globalPoint: globalPoint,
            gridPoint: gridPoint,
            velocityGlobalPerSec: CGVector(dx: smoothVelX, dy: smoothVelY),
            confidence: max(0.0, min(1.0, conf)),
            secondPeakConfidence: 0.0,
            state: nextState
        )
        lastSample = sample
        return sample
    }
}

/// Hybrid production tracker: Apple Vision `VNTrackObjectRequest` (.fast) proposes
/// robust correspondence across animation frames, scale, and fast scroll, gated by
/// `TemplateLocalTargetTracker`'s color/gray `F0` + keyframe bank to prevent drift and
/// guarantee fail-closed `.uncertain`/`.lost` detection on occlusion or scene cuts.
public final class HybridLocalTargetTracker: LocalTargetTracker {
    public static let minVerifiedNcc: Double = 0.60
    public static let minHighVisionVerifiedNcc: Double = 0.52
    public static let minReseedNcc: Double = 0.72
    public static let maxBriefOcclusionFrames: Int = 2

    private static let warmUpOnce: Void = {
        let w = 64, h = 64
        let bgra = [UInt8](repeating: 128, count: w * h * 4)
        let frame = LocalVisualFrame(
            localSeq: 0, publishedSeq: nil, frameGen: 0, displayID: 0,
            displayRect: CGRect(x: 0, y: 0, width: 64, height: 64), scale: 1.0,
            captureMonotonicMs: 0, width: w, height: h,
            gray: [UInt8](repeating: 128, count: w * h), bgra: bgra
        )
        if let pb = frame.makeBGRAPixelBuffer() {
            let handler = VNSequenceRequestHandler()
            let obs = VNDetectedObjectObservation(boundingBox: CGRect(x: 0.25, y: 0.25, width: 0.5, height: 0.5))
            let req = VNTrackObjectRequest(detectedObjectObservation: obs)
            req.trackingLevel = .fast
            try? handler.perform([req], on: pb)
        }
    }()

    /// Pre-warms Apple Vision's tracking pipeline once per process so the first live
    /// visual primitive never pays framework cold-start latency (~500ms).
    public static func warmUp() {
        _ = warmUpOnce
    }

    public var backendName: String {
        visionActive ? "hybrid_vision_ncc" : templateTracker.backendName
    }

    public private(set) var state: VisualTrackerState = .lost
    public private(set) var lastSample: VisualTrackSample?

    private let templateTracker = TemplateLocalTargetTracker()
    private var sequenceHandler = VNSequenceRequestHandler()
    private var visionObservation: VNDetectedObjectObservation?
    private var visionActive: Bool = false
    private var roiHalfW: Double = 12.0
    private var roiHalfH: Double = 12.0
    private var occlusionCoastStreak: Int = 0
    private var coastVelX: Double = 0
    private var coastVelY: Double = 0

    public init() {}

    @discardableResult
    public func initialize(
        on referenceFrame: LocalVisualFrame,
        globalAnchor: CGPoint,
        globalBbox: CGRect?
    ) -> Bool {
        guard templateTracker.initialize(on: referenceFrame, globalAnchor: globalAnchor, globalBbox: globalBbox),
              let initSample = templateTracker.lastSample else {
            visionActive = false
            visionObservation = nil
            state = .lost
            lastSample = nil
            return false
        }

        if let bbox = globalBbox, bbox.width > 0, bbox.height > 0,
           referenceFrame.displayRect.width > 0, referenceFrame.displayRect.height > 0 {
            let gw = (bbox.width / referenceFrame.displayRect.width) * Double(referenceFrame.width) * 0.5
            let gh = (bbox.height / referenceFrame.displayRect.height) * Double(referenceFrame.height) * 0.5
            roiHalfW = max(11.0, min(32.0, gw))
            roiHalfH = max(11.0, min(32.0, gh))
        } else {
            roiHalfW = max(11.0, Double(templateTracker.patchRadiusX) + 4.0)
            roiHalfH = max(11.0, Double(templateTracker.patchRadiusY) + 4.0)
        }

        occlusionCoastStreak = 0
        coastVelX = 0
        coastVelY = 0
        state = .tracking
        lastSample = initSample

        if let pb = referenceFrame.makeBGRAPixelBuffer() {
            seedVision(on: pb, gridCenter: initSample.gridPoint, width: referenceFrame.width, height: referenceFrame.height)
            visionActive = true
        } else {
            visionActive = false
            visionObservation = nil
        }
        return true
    }

    private func seedVision(on pixelBuffer: CVPixelBuffer, gridCenter: CGPoint, width: Int, height: Int) {
        let normRect = VisionLocalTargetTracker.makeVisionNormalizedRect(
            gridCenter: gridCenter,
            halfW: roiHalfW,
            halfH: roiHalfH,
            width: width,
            height: height
        )
        sequenceHandler = VNSequenceRequestHandler()
        let obs = VNDetectedObjectObservation(boundingBox: normRect)
        let seedReq = VNTrackObjectRequest(detectedObjectObservation: obs)
        seedReq.trackingLevel = .fast
        try? sequenceHandler.perform([seedReq], on: pixelBuffer)
        visionObservation = obs
    }

    public func update(with frame: LocalVisualFrame) -> VisualTrackSample {
        guard visionActive,
              let prev = lastSample,
              let pb = frame.makeBGRAPixelBuffer() else {
            let s = templateTracker.update(with: frame)
            state = s.state
            lastSample = s
            return s
        }

        // Fast path: Apple Vision proposes correspondence, verified by color/gray F0+keyframe bank.
        if occlusionCoastStreak == 0, let obs = visionObservation {
            let req = VNTrackObjectRequest(detectedObjectObservation: obs)
            req.trackingLevel = .fast
            if (try? sequenceHandler.perform([req], on: pb)) != nil,
               let nextObs = req.results?.first as? VNDetectedObjectObservation,
               nextObs.confidence >= 0.35 {
                let proposedGrid = CGPoint(
                    x: Double(nextObs.boundingBox.midX) * Double(frame.width),
                    y: (1.0 - Double(nextObs.boundingBox.midY)) * Double(frame.height)
                )
                let visionConf = Double(nextObs.confidence)
                let requiredNcc = visionConf >= 0.80 ? Self.minHighVisionVerifiedNcc : Self.minVerifiedNcc
                if let verified = templateTracker.verifyProposal(in: frame, proposedGrid: proposedGrid),
                   verified.confidence >= requiredNcc {
                    visionObservation = nextObs
                    let committed = templateTracker.commitVerifiedObservation(
                        frame: frame,
                        gridPoint: verified.gridPoint,
                        confidence: verified.confidence,
                        secondPeakConfidence: verified.secondPeakConfidence,
                        externalConfidence: visionConf
                    )
                    coastVelX = committed.velocityGlobalPerSec.dx
                    coastVelY = committed.velocityGlobalPerSec.dy
                    occlusionCoastStreak = 0
                    state = .tracking
                    lastSample = committed
                    return committed
                }
            }
        }

        // Fallback / brief-occlusion recovery: run dual-hypothesis NCC search around velocity-predicted center.
        let dtSec = max(0.0, (frame.captureMonotonicMs - prev.monotonicMs) / 1000.0)
        var coastGrid = prev.gridPoint
        if dtSec > 0 && dtSec <= 0.35 && frame.displayRect.width > 0 && frame.displayRect.height > 0 {
            let vgX = (coastVelX / frame.displayRect.width) * Double(frame.width)
            let vgY = (coastVelY / frame.displayRect.height) * Double(frame.height)
            coastGrid.x = max(Double(templateTracker.patchRadiusX), min(Double(frame.width - 1 - templateTracker.patchRadiusX), coastGrid.x + max(-32.0, min(32.0, vgX * dtSec))))
            coastGrid.y = max(Double(templateTracker.patchRadiusY), min(Double(frame.height - 1 - templateTracker.patchRadiusY), coastGrid.y + max(-32.0, min(32.0, vgY * dtSec))))
        }

        // If coasting through brief occlusion, probe directly around velocity-extrapolated position first.
        if occlusionCoastStreak > 0,
           let reacquired = templateTracker.verifyProposal(in: frame, proposedGrid: coastGrid, localRadius: 14),
           reacquired.confidence >= Self.minReseedNcc {
            let committed = templateTracker.commitVerifiedObservation(
                frame: frame,
                gridPoint: reacquired.gridPoint,
                confidence: reacquired.confidence,
                secondPeakConfidence: reacquired.secondPeakConfidence
            )
            seedVision(on: pb, gridCenter: committed.gridPoint, width: frame.width, height: frame.height)
            coastVelX = committed.velocityGlobalPerSec.dx
            coastVelY = committed.velocityGlobalPerSec.dy
            occlusionCoastStreak = 0
            state = .tracking
            lastSample = committed
            return committed
        }

        let fallback = templateTracker.update(with: frame)
        if fallback.state == .tracking && fallback.confidence >= Self.minReseedNcc {
            seedVision(on: pb, gridCenter: fallback.gridPoint, width: frame.width, height: frame.height)
            coastVelX = fallback.velocityGlobalPerSec.dx
            coastVelY = fallback.velocityGlobalPerSec.dy
            occlusionCoastStreak = 0
            state = .tracking
            lastSample = fallback
            return fallback
        }

        // Allow up to 2 consecutive brief-occlusion frames in `.uncertain` (never triggers blindly),
        // then fail closed to `.lost` on the 3rd consecutive missed frame (~150ms).
        occlusionCoastStreak += 1
        if occlusionCoastStreak <= Self.maxBriefOcclusionFrames {
            let coastGlobal = TemplateLocalTargetTracker.gridToGlobal(point: coastGrid, in: frame)
            let coastSample = VisualTrackSample(
                localSeq: frame.localSeq,
                monotonicMs: frame.captureMonotonicMs,
                globalPoint: coastGlobal,
                gridPoint: coastGrid,
                velocityGlobalPerSec: CGVector(dx: coastVelX, dy: coastVelY),
                confidence: fallback.confidence,
                secondPeakConfidence: fallback.secondPeakConfidence,
                state: .uncertain
            )
            state = .uncertain
            lastSample = coastSample
            return coastSample
        }

        let lostSample = VisualTrackSample(
            localSeq: frame.localSeq,
            monotonicMs: frame.captureMonotonicMs,
            globalPoint: prev.globalPoint,
            gridPoint: prev.gridPoint,
            velocityGlobalPerSec: .zero,
            confidence: fallback.confidence,
            secondPeakConfidence: fallback.secondPeakConfidence,
            state: .lost
        )
        state = .lost
        lastSample = lostSample
        return lostSample
    }
}

/// Result of `F0 -> F_now` backtrack before entering live closed-loop execution.
public enum VisualBacktrackStatus: String, Sendable, Equatable {
    case ready
    case missedHistorical = "missed_historical"
    case lost
    case uncertain
    case initFailed = "init_failed"
}

public struct VisualBacktrackResult: Sendable, Equatable {
    public let status: VisualBacktrackStatus
    public let latestSample: VisualTrackSample?
    public let latestSecondSample: VisualTrackSample?
    public let framesProcessed: Int
    public let backtrackMs: Double
    public let conditionMetAtNow: Bool
    public let leadCompensationMs: Double
    public let trackerBackend: String?

    public init(
        status: VisualBacktrackStatus,
        latestSample: VisualTrackSample?,
        latestSecondSample: VisualTrackSample? = nil,
        framesProcessed: Int,
        backtrackMs: Double,
        conditionMetAtNow: Bool,
        leadCompensationMs: Double,
        trackerBackend: String? = nil
    ) {
        self.status = status
        self.latestSample = latestSample
        self.latestSecondSample = latestSecondSample
        self.framesProcessed = framesProcessed
        self.backtrackMs = backtrackMs
        self.conditionMetAtNow = conditionMetAtNow
        self.leadCompensationMs = leadCompensationMs
        self.trackerBackend = trackerBackend
    }
}

/// Condition predicate & bounded backtrack evaluator for `hold_until` / `trigger_once`
/// (supports both 1-target static-reference and 2-target relative separation predicates).
public enum VisualPrimitiveEvaluator {
    public static let defaultLeadCompensationMs: Double = 35.0
    public static let maxLeadCompensationMs: Double = 80.0
    public static let defaultBacktrackBudgetMs: Double = 30.0

    public static func requiresSecondTarget(condition: String) -> Bool {
        condition == "dist_lt" || condition == "gap_x_lt" || condition == "gap_y_lt"
    }

    /// Validates all required condition, anchor, duration, and timeout parameters upfront so an
    /// invalid payload fails closed before boosting capture or holding any key down.
    public static func isValidSpec(_ spec: VisualPrimitiveSpec, expectedVerb: String) -> Bool {
        guard spec.operation == expectedVerb,
              spec.timeoutMs.isFinite,
              spec.timeoutMs >= 50,
              spec.timeoutMs <= 15_000,
              spec.anchor.x.isFinite,
              spec.anchor.y.isFinite else {
            return false
        }
        if let bbox = spec.anchor.bbox {
            guard bbox.count == 4, bbox.allSatisfy(\.isFinite), bbox[2] > 0, bbox[3] > 0 else {
                return false
            }
        }
        if let holdMs = spec.holdMs {
            guard expectedVerb == "trigger_once", holdMs.isFinite, holdMs >= 18, holdMs <= 1_000 else {
                return false
            }
        }
        if let whileHeld = spec.whileHeld {
            guard expectedVerb == "trigger_once",
                  !whileHeld.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty else {
                return false
            }
        }
        switch spec.condition {
        case "enter":
            guard spec.secondAnchor == nil,
                  let region = spec.region,
                  region.count == 4,
                  region.allSatisfy(\.isFinite),
                  region[2] > 0,
                  region[3] > 0 else {
                return false
            }
            return true
        case "cross_x", "cross_y":
            guard spec.secondAnchor == nil,
                  let threshold = spec.threshold,
                  threshold.isFinite else {
                return false
            }
            if let dir = spec.direction, dir != "increasing" && dir != "decreasing" {
                return false
            }
            return true
        case "dist_lt", "gap_x_lt", "gap_y_lt":
            guard let sec = spec.secondAnchor,
                  sec.x.isFinite,
                  sec.y.isFinite,
                  !(sec.x == spec.anchor.x && sec.y == spec.anchor.y),
                  let threshold = spec.threshold,
                  threshold.isFinite,
                  threshold > 0 else {
                return false
            }
            if let sbbox = sec.bbox {
                guard sbbox.count == 4, sbbox.allSatisfy(\.isFinite), sbbox[2] > 0, sbbox[3] > 0 else {
                    return false
                }
            }
            return true
        default:
            return false
        }
    }

    public static func evaluateCondition(
        spec: VisualPrimitiveSpec,
        current: VisualTrackSample,
        previous: VisualTrackSample?,
        currentSecond: VisualTrackSample? = nil,
        previousSecond: VisualTrackSample? = nil,
        allowLeadCompensation: Bool,
        leadMs: Double = defaultLeadCompensationMs
    ) -> (satisfied: Bool, leadAppliedMs: Double) {
        guard current.state == .tracking else { return (false, 0) }
        let clampedLead: Double
        if allowLeadCompensation, previous != nil, current.confidence >= 0.72 {
            clampedLead = max(0.0, min(maxLeadCompensationMs, leadMs))
        } else {
            clampedLead = 0.0
        }
        let leadSec = clampedLead / 1000.0
        let predicted = CGPoint(
            x: current.globalPoint.x + current.velocityGlobalPerSec.dx * leadSec,
            y: current.globalPoint.y + current.velocityGlobalPerSec.dy * leadSec
        )

        switch spec.condition {
        case "enter":
            guard let r = spec.region, r.count == 4, r[2] > 0, r[3] > 0 else { return (false, 0) }
            let rect = CGRect(x: r[0], y: r[1], width: r[2], height: r[3])
            if rect.contains(current.globalPoint) {
                return (true, 0)
            }
            if clampedLead > 0 && rect.contains(predicted) {
                return (true, clampedLead)
            }
            return (false, 0)

        case "cross_x":
            guard let threshold = spec.threshold else { return (false, 0) }
            let increasing: Bool
            if let dir = spec.direction {
                increasing = dir != "decreasing"
            } else {
                increasing = spec.anchor.x <= threshold
            }
            if increasing {
                if current.globalPoint.x >= threshold { return (true, 0) }
                if clampedLead > 0 && predicted.x >= threshold { return (true, clampedLead) }
            } else {
                if current.globalPoint.x <= threshold { return (true, 0) }
                if clampedLead > 0 && predicted.x <= threshold { return (true, clampedLead) }
            }
            return (false, 0)

        case "cross_y":
            guard let threshold = spec.threshold else { return (false, 0) }
            let increasing: Bool
            if let dir = spec.direction {
                increasing = dir != "decreasing"
            } else {
                increasing = spec.anchor.y <= threshold
            }
            if increasing {
                if current.globalPoint.y >= threshold { return (true, 0) }
                if clampedLead > 0 && predicted.y >= threshold { return (true, clampedLead) }
            } else {
                if current.globalPoint.y <= threshold { return (true, 0) }
                if clampedLead > 0 && predicted.y <= threshold { return (true, clampedLead) }
            }
            return (false, 0)

        case "dist_lt", "gap_x_lt", "gap_y_lt":
            guard let second = currentSecond,
                  second.state == .tracking,
                  let threshold = spec.threshold,
                  threshold > 0 else {
                return (false, 0)
            }
            func separation(_ a: CGPoint, _ b: CGPoint) -> Double {
                switch spec.condition {
                case "gap_x_lt": return abs(a.x - b.x)
                case "gap_y_lt": return abs(a.y - b.y)
                default: return hypot(a.x - b.x, a.y - b.y)
                }
            }
            let curGap = separation(current.globalPoint, second.globalPoint)
            // Require verified outside-to-inside closing transition (prevGap > D && curGap <= D)
            // so separating, stationary, or unverified-motion pairs never false-trigger.
            if let prevA = previous, let prevB = previousSecond,
               prevA.state == .tracking, prevB.state == .tracking {
                let prevGap = separation(prevA.globalPoint, prevB.globalPoint)
                if prevGap > threshold && curGap <= threshold {
                    return (true, 0)
                }
            }
            let relLead = (clampedLead > 0 && previousSecond != nil && second.confidence >= 0.72) ? clampedLead : 0.0
            if relLead > 0 && curGap > threshold {
                let sec = relLead / 1000.0
                let predA = CGPoint(
                    x: current.globalPoint.x + current.velocityGlobalPerSec.dx * sec,
                    y: current.globalPoint.y + current.velocityGlobalPerSec.dy * sec
                )
                let predB = CGPoint(
                    x: second.globalPoint.x + second.velocityGlobalPerSec.dx * sec,
                    y: second.globalPoint.y + second.velocityGlobalPerSec.dy * sec
                )
                let predGap = separation(predA, predB)
                if predGap <= threshold && predGap < curGap {
                    return (true, relLead)
                }
            }
            return (false, 0)

        default:
            return (false, 0)
        }
    }

    /// Replays `F0 -> F_now` strictly within `budgetMs` (default 30ms).
    /// Historical crossings strictly prior to `F_now` return `.missedHistorical` so
    /// callers NEVER retroactively trigger on an event that already passed.
    public static func runBacktrack(
        spec: VisualPrimitiveSpec,
        frames: [LocalVisualFrame],
        tracker: LocalTargetTracker,
        secondTracker: LocalTargetTracker? = nil,
        budgetMs: Double = defaultBacktrackBudgetMs,
        nowMs: () -> Double = SkydiveProtocolConstants.monotonicNowMs
    ) -> VisualBacktrackResult {
        guard let f0 = frames.first else {
            return VisualBacktrackResult(
                status: .initFailed,
                latestSample: nil,
                latestSecondSample: nil,
                framesProcessed: 0,
                backtrackMs: 0,
                conditionMetAtNow: false,
                leadCompensationMs: 0,
                trackerBackend: tracker.backendName
            )
        }
        let startedMs = nowMs()
        let globalAnchor = CGPoint(x: spec.anchor.x, y: spec.anchor.y)
        let globalBbox: CGRect? = spec.anchor.bbox.flatMap { b in
            b.count == 4 && b[2] > 0 && b[3] > 0
                ? CGRect(x: b[0], y: b[1], width: b[2], height: b[3])
                : nil
        }
        guard tracker.initialize(on: f0, globalAnchor: globalAnchor, globalBbox: globalBbox),
              var currentSample = tracker.lastSample else {
            return VisualBacktrackResult(
                status: .initFailed,
                latestSample: nil,
                latestSecondSample: nil,
                framesProcessed: 1,
                backtrackMs: max(0, nowMs() - startedMs),
                conditionMetAtNow: false,
                leadCompensationMs: 0,
                trackerBackend: tracker.backendName
            )
        }

        let needsSecond = requiresSecondTarget(condition: spec.condition)
        var currentSecondSample: VisualTrackSample?
        if needsSecond {
            guard let secTracker = secondTracker,
                  let secAnchor = spec.secondAnchor else {
                return VisualBacktrackResult(
                    status: .initFailed,
                    latestSample: currentSample,
                    latestSecondSample: nil,
                    framesProcessed: 1,
                    backtrackMs: max(0, nowMs() - startedMs),
                    conditionMetAtNow: false,
                    leadCompensationMs: 0,
                    trackerBackend: tracker.backendName
                )
            }
            let secPt = CGPoint(x: secAnchor.x, y: secAnchor.y)
            let secBbox: CGRect? = secAnchor.bbox.flatMap { b in
                b.count == 4 && b[2] > 0 && b[3] > 0
                    ? CGRect(x: b[0], y: b[1], width: b[2], height: b[3])
                    : nil
            }
            guard secTracker.initialize(on: f0, globalAnchor: secPt, globalBbox: secBbox),
                  let initSec = secTracker.lastSample else {
                return VisualBacktrackResult(
                    status: .initFailed,
                    latestSample: currentSample,
                    latestSecondSample: nil,
                    framesProcessed: 1,
                    backtrackMs: max(0, nowMs() - startedMs),
                    conditionMetAtNow: false,
                    leadCompensationMs: 0,
                    trackerBackend: tracker.backendName
                )
            }
            currentSecondSample = initSec
        }

        // Check whether the condition was already satisfied on F0 itself so planning-time
        // consumed events behave consistently regardless of frame count between F0 and F_now.
        let isAlreadyInsideAt: (VisualTrackSample, VisualTrackSample?) -> Bool = { a, b in
            if needsSecond {
                guard let b, let threshold = spec.threshold, threshold > 0 else { return false }
                let gap: Double
                switch spec.condition {
                case "gap_x_lt": gap = abs(a.globalPoint.x - b.globalPoint.x)
                case "gap_y_lt": gap = abs(a.globalPoint.y - b.globalPoint.y)
                default: gap = hypot(a.globalPoint.x - b.globalPoint.x, a.globalPoint.y - b.globalPoint.y)
                }
                return gap <= threshold
            }
            return evaluateCondition(
                spec: spec,
                current: a,
                previous: nil,
                currentSecond: b,
                previousSecond: nil,
                allowLeadCompensation: false
            ).satisfied
        }
        let lastIndex = frames.count - 1
        let satisfiedAtF0 = isAlreadyInsideAt(currentSample, currentSecondSample)
        // If `trigger_once` was already satisfied strictly prior to `F_now` (frames exist after F0),
        // or a 2-target relative condition was already inside threshold at planning time without
        // closing motion, return `.missedHistorical` instead of arming/firing a consumed event.
        if satisfiedAtF0 && spec.operation == "trigger_once" && (lastIndex >= 1 || needsSecond) {
            return VisualBacktrackResult(
                status: .missedHistorical,
                latestSample: currentSample,
                latestSecondSample: currentSecondSample,
                framesProcessed: 1,
                backtrackMs: max(0, nowMs() - startedMs),
                conditionMetAtNow: false,
                leadCompensationMs: 0,
                trackerBackend: tracker.backendName
            )
        }

        var prevSample: VisualTrackSample? = nil
        var prevSecondSample: VisualTrackSample? = nil
        var processed = 1
        var historicalHit = false
        let strideStep = frames.count > 40 ? 2 : 1

        if lastIndex >= 1 {
            var idx = 1
            while idx <= lastIndex {
                if nowMs() - startedMs > budgetMs {
                    return VisualBacktrackResult(
                        status: .uncertain,
                        latestSample: currentSample,
                        latestSecondSample: currentSecondSample,
                        framesProcessed: processed,
                        backtrackMs: max(0, nowMs() - startedMs),
                        conditionMetAtNow: false,
                        leadCompensationMs: 0,
                        trackerBackend: tracker.backendName
                    )
                }
                let nextSample = tracker.update(with: frames[idx])
                var nextSecondSample: VisualTrackSample? = currentSecondSample
                if needsSecond, let secTracker = secondTracker {
                    nextSecondSample = secTracker.update(with: frames[idx])
                }
                processed += 1
                if nextSample.state == .lost || (needsSecond && nextSecondSample?.state == .lost) {
                    return VisualBacktrackResult(
                        status: .lost,
                        latestSample: nextSample,
                        latestSecondSample: nextSecondSample,
                        framesProcessed: processed,
                        backtrackMs: max(0, nowMs() - startedMs),
                        conditionMetAtNow: false,
                        leadCompensationMs: 0,
                        trackerBackend: tracker.backendName
                    )
                }
                if idx < lastIndex {
                    let histEval = evaluateCondition(
                        spec: spec,
                        current: nextSample,
                        previous: currentSample,
                        currentSecond: nextSecondSample,
                        previousSecond: currentSecondSample,
                        allowLeadCompensation: false
                    )
                    if histEval.satisfied {
                        historicalHit = true
                    }
                }
                prevSample = currentSample
                prevSecondSample = currentSecondSample
                currentSample = nextSample
                currentSecondSample = nextSecondSample
                if idx == lastIndex { break }
                idx = min(lastIndex, idx + strideStep)
            }
        }

        let elapsed = max(0, nowMs() - startedMs)
        if elapsed > budgetMs {
            return VisualBacktrackResult(
                status: .uncertain,
                latestSample: currentSample,
                latestSecondSample: currentSecondSample,
                framesProcessed: processed,
                backtrackMs: elapsed,
                conditionMetAtNow: false,
                leadCompensationMs: 0,
                trackerBackend: tracker.backendName
            )
        }
        if currentSample.state == .uncertain || (needsSecond && currentSecondSample?.state == .uncertain) {
            return VisualBacktrackResult(
                status: .uncertain,
                latestSample: currentSample,
                latestSecondSample: currentSecondSample,
                framesProcessed: processed,
                backtrackMs: elapsed,
                conditionMetAtNow: false,
                leadCompensationMs: 0,
                trackerBackend: tracker.backendName
            )
        }
        if historicalHit {
            return VisualBacktrackResult(
                status: .missedHistorical,
                latestSample: currentSample,
                latestSecondSample: currentSecondSample,
                framesProcessed: processed,
                backtrackMs: elapsed,
                conditionMetAtNow: false,
                leadCompensationMs: 0,
                trackerBackend: tracker.backendName
            )
        }

        // For `hold_until` already satisfied at F0 and still satisfied at F_now, report immediate
        // completion without pressing any key.
        if satisfiedAtF0 && spec.operation == "hold_until" && isAlreadyInsideAt(currentSample, currentSecondSample) {
            return VisualBacktrackResult(
                status: .ready,
                latestSample: currentSample,
                latestSecondSample: currentSecondSample,
                framesProcessed: processed,
                backtrackMs: elapsed,
                conditionMetAtNow: true,
                leadCompensationMs: 0,
                trackerBackend: tracker.backendName
            )
        }

        let nowEval = evaluateCondition(
            spec: spec,
            current: currentSample,
            previous: prevSample,
            currentSecond: currentSecondSample,
            previousSecond: prevSecondSample,
            allowLeadCompensation: prevSample != nil
        )
        return VisualBacktrackResult(
            status: .ready,
            latestSample: currentSample,
            latestSecondSample: currentSecondSample,
            framesProcessed: processed,
            backtrackMs: elapsed,
            conditionMetAtNow: nowEval.satisfied,
            leadCompensationMs: nowEval.leadAppliedMs,
            trackerBackend: tracker.backendName
        )
    }
}

/// Host execution bridge so `VisualPrimitiveRunner` owns the P2 closed-loop
/// lifecycle without bloating `InputAndSafetyMonitor.swift` or requiring escaping closures.
protocol VisualPrimitiveContext {
    var visualBuffer: LocalVisualRingBuffer? { get }
    func isSupported() -> Bool
    func isAXTrusted() -> Bool
    func resolveHoldKeyStroke(_ rawKey: String) -> ResolvedKeyStroke?
    func resolveTriggerKeyStroke(_ rawKey: String) -> ResolvedKeyStroke?
    func resolveVisualKeys(_ rawKey: String, allowCombo: Bool, holdWhitelistOnly: Bool) -> [(name: String, stroke: ResolvedKeyStroke)]?
    func waitForClickQuiet() -> Bool
    func waitForKeyboardQuiet() -> Bool
    func isCancelled() -> Bool
    func isFrontmostValidAndBound() -> Bool
    func isFrontmostProtected() -> Bool
    func stillBound(clickPoint: CGPoint?, canDeliver: () -> Bool, mayDeliver: (CGPoint?) -> Bool) -> Bool
    func setLocalControlBoost(_ active: Bool)
    func pressKeyDown(name: String, stroke: ResolvedKeyStroke, permitLive: () -> Bool) -> Bool
    func releaseKeyUp(name: String, stroke: ResolvedKeyStroke) -> Bool
    func sleepInterruptible(_ duration: TimeInterval) -> Bool
    func performClick(
        at point: CGPoint,
        mayDeliver: (CGPoint?) -> Bool,
        permitLive: () -> Bool,
        validate: () -> Bool
    ) -> CommandExecutionOutcome
    func makeTracker() -> LocalTargetTracker
}

extension VisualPrimitiveContext {
    func resolveVisualKeys(_ rawKey: String, allowCombo: Bool, holdWhitelistOnly: Bool) -> [(name: String, stroke: ResolvedKeyStroke)]? {
        let trimmed = rawKey.trimmingCharacters(in: .whitespacesAndNewlines).lowercased()
        guard !trimmed.isEmpty else { return nil }
        let parts = trimmed.split(separator: "+").map { $0.trimmingCharacters(in: .whitespacesAndNewlines) }.filter { !$0.isEmpty }
        guard !parts.isEmpty, parts.count <= (allowCombo ? 2 : 1) else { return nil }
        let disallowed: Set<String> = ["cmd", "command", "meta", "super", "win", "ctrl", "control", "opt", "option", "alt", "fn", "function"]
        var seen = Set<String>()
        var resolved: [(name: String, stroke: ResolvedKeyStroke)] = []
        for rawPart in parts {
            let canonical: String
            switch rawPart {
            case "arrowup", "uparrow": canonical = "up"
            case "arrowdown", "downarrow": canonical = "down"
            case "arrowleft", "leftarrow": canonical = "left"
            case "arrowright", "rightarrow": canonical = "right"
            default: canonical = rawPart
            }
            if parts.count > 1 && disallowed.contains(canonical) { return nil }
            guard seen.insert(canonical).inserted else { return nil }
            let stroke = holdWhitelistOnly ? resolveHoldKeyStroke(canonical) : resolveTriggerKeyStroke(canonical)
            guard let stroke else { return nil }
            resolved.append((canonical, stroke))
        }
        return resolved
    }
}

/// Executes P2 `hold_until` and `trigger_once` visual primitives against the native
/// 20 FPS post-redaction compact stream with guaranteed reverse-order paired key-up,
/// capture-stall freshness watchdog, and zero blind triggers.
enum VisualPrimitiveRunner {
    static let triggerTapHoldSeconds: TimeInterval = 0.018
    static let freshnessWatchdogNs: UInt64 = 450_000_000

    static func run<C: VisualPrimitiveContext>(
        verb: String,
        cmd: ComputerCommand,
        mode: SkydiveMode,
        context: C,
        canDeliver: () -> Bool,
        mayDeliver: (CGPoint?) -> Bool,
        permitLive: () -> Bool
    ) -> CommandExecutionOutcome {
        if mode == .dryRun {
            return CommandExecutionOutcome(
                ok: true,
                observed: ["via": "dry-run", "primitive": verb],
                visualOutcome: VisualPrimitiveOutcome(
                    status: verb == "hold_until" ? "released" : "triggered",
                    trackerState: "tracking",
                    framesProcessed: 0,
                    backtrackMs: 0,
                    leadCompensationMs: 0
                )
            )
        }
        guard mode == .drive else {
            return CommandExecutionOutcome(
                ok: false,
                error: "visual_primitive_requires_drive",
                status: .skipped,
                code: .executionFailed,
                visualOutcome: VisualPrimitiveOutcome(status: "unsupported")
            )
        }
        guard context.isSupported(), let visualBuffer = context.visualBuffer else {
            return CommandExecutionOutcome(
                ok: false,
                error: "unsupported_visual_primitive",
                status: .skipped,
                code: .executionFailed,
                visualOutcome: VisualPrimitiveOutcome(status: "unsupported")
            )
        }
        guard let spec = cmd.visualPrimitive,
              VisualPrimitiveEvaluator.isValidSpec(spec, expectedVerb: verb) else {
            return CommandExecutionOutcome(
                ok: false,
                error: "invalid_visual_primitive",
                status: .skipped,
                code: .executionFailed,
                visualOutcome: VisualPrimitiveOutcome(status: "unsupported")
            )
        }
        guard context.isAXTrusted() else {
            return CommandExecutionOutcome(ok: false, error: "tcc_denied", nackReason: "tcc_denied")
        }

        // Validate action key(s), optional while_held key(s), hold_ms, or click point before touching OS input.
        // `hold_until` and `while_held` strictly use the safe `timedKeyStroke` whitelist.
        var holdUntilKeys: [(name: String, stroke: ResolvedKeyStroke)] = []
        var triggerKey: (name: String, stroke: ResolvedKeyStroke)?
        var whileHeldKeys: [(name: String, stroke: ResolvedKeyStroke)] = []
        var triggerClickPoint: CGPoint?
        var triggerHoldSeconds: TimeInterval = Self.triggerTapHoldSeconds

        if verb == "hold_until" {
            guard spec.clickPoint == nil,
                  let rawKey = spec.key,
                  let keys = context.resolveVisualKeys(rawKey, allowCombo: true, holdWhitelistOnly: true) else {
                return CommandExecutionOutcome(
                    ok: false,
                    error: "unsupported_hold_key",
                    status: .skipped,
                    code: .executionFailed,
                    visualOutcome: VisualPrimitiveOutcome(status: "unsupported")
                )
            }
            holdUntilKeys = keys
        } else {
            let hasClick = spec.clickPoint != nil
            let hasKey = spec.key?.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty == false
            guard hasClick != hasKey else {
                return CommandExecutionOutcome(
                    ok: false,
                    error: "invalid_visual_primitive_action",
                    status: .skipped,
                    code: .executionFailed,
                    visualOutcome: VisualPrimitiveOutcome(status: "unsupported")
                )
            }
            if let holdMs = spec.holdMs {
                guard !hasClick else {
                    return CommandExecutionOutcome(
                        ok: false,
                        error: "invalid_visual_primitive_action",
                        status: .skipped,
                        code: .executionFailed,
                        visualOutcome: VisualPrimitiveOutcome(status: "unsupported")
                    )
                }
                triggerHoldSeconds = max(Self.triggerTapHoldSeconds, min(1.0, holdMs / 1000.0))
            }
            if let rawWhileHeld = spec.whileHeld {
                guard let keys = context.resolveVisualKeys(rawWhileHeld, allowCombo: true, holdWhitelistOnly: true) else {
                    return CommandExecutionOutcome(
                        ok: false,
                        error: "unsupported_hold_key",
                        status: .skipped,
                        code: .executionFailed,
                        visualOutcome: VisualPrimitiveOutcome(status: "unsupported")
                    )
                }
                whileHeldKeys = keys
            }
            if let cp = spec.clickPoint, cp.count == 2, cp[0].isFinite, cp[1].isFinite {
                triggerClickPoint = CGPoint(x: cp[0], y: cp[1])
            } else if let rawKey = spec.key,
                      let keys = context.resolveVisualKeys(rawKey, allowCombo: false, holdWhitelistOnly: false),
                      let first = keys.first {
                if whileHeldKeys.contains(where: { $0.name == first.name }) {
                    return CommandExecutionOutcome(
                        ok: false,
                        error: "invalid_visual_primitive_action",
                        status: .skipped,
                        code: .executionFailed,
                        visualOutcome: VisualPrimitiveOutcome(status: "unsupported")
                    )
                }
                triggerKey = first
            } else {
                return CommandExecutionOutcome(
                    ok: false,
                    error: "invalid_visual_primitive_action",
                    status: .skipped,
                    code: .executionFailed,
                    visualOutcome: VisualPrimitiveOutcome(status: "unsupported")
                )
            }
        }

        let stale = CommandExecutionOutcome(ok: false, error: "stale_context", status: .skipped, code: .staleContext)
        if let clickPt = triggerClickPoint {
            guard context.waitForClickQuiet() else {
                return CommandExecutionOutcome(
                    ok: false,
                    error: "cancelled",
                    status: .skipped,
                    code: .cancelled,
                    visualOutcome: VisualPrimitiveOutcome(status: "cancelled")
                )
            }
            guard mayDeliver(clickPt) else { return stale }
        } else {
            guard context.waitForKeyboardQuiet() else {
                return CommandExecutionOutcome(
                    ok: false,
                    error: "cancelled",
                    status: .skipped,
                    code: .cancelled,
                    visualOutcome: VisualPrimitiveOutcome(status: "cancelled")
                )
            }
            guard canDeliver() else { return stale }
        }

        guard context.isFrontmostValidAndBound() else { return stale }
        if context.isFrontmostProtected() {
            return CommandExecutionOutcome(
                ok: false,
                error: "protected_app",
                nackReason: "protected_app",
                status: .skipped,
                code: .protectedApp,
                visualOutcome: VisualPrimitiveOutcome(status: "cancelled")
            )
        }

        let backtrackFrames = visualBuffer.framesForBacktrack(fromPublishedSeq: spec.referenceFrameSeq)
        guard !backtrackFrames.isEmpty else {
            return CommandExecutionOutcome(
                ok: false,
                error: "visual_reference_missing",
                status: .skipped,
                code: .staleContext,
                visualOutcome: VisualPrimitiveOutcome(
                    status: "lost",
                    trackerState: "lost",
                    framesProcessed: 0
                )
            )
        }

        let needsSecond = VisualPrimitiveEvaluator.requiresSecondTarget(condition: spec.condition)
        let tracker = context.makeTracker()
        let secondTracker: LocalTargetTracker? = needsSecond ? context.makeTracker() : nil
        let bt = VisualPrimitiveEvaluator.runBacktrack(
            spec: spec,
            frames: backtrackFrames,
            tracker: tracker,
            secondTracker: secondTracker
        )
        var totalVisionMs = bt.backtrackMs
        var framesProcessed = bt.framesProcessed

        func makeOutcome(
            ok: Bool,
            error: String? = nil,
            status: CommandResultStatus = .succeeded,
            code: CommandResultCode = .ok,
            outcomeStatus: String,
            sample: VisualTrackSample?,
            secondSample: VisualTrackSample? = nil,
            leadMs: Double = 0,
            lastPointerPoint: CGPoint? = nil
        ) -> CommandExecutionOutcome {
            let finalPt = sample.map { [Double($0.globalPoint.x), Double($0.globalPoint.y)] }
            let secondFinalPt = secondSample.map { [Double($0.globalPoint.x), Double($0.globalPoint.y)] }
            return CommandExecutionOutcome(
                ok: ok,
                error: error,
                observed: [
                    "via": "visual_primitive_v1",
                    "operation": verb,
                    "visual_status": outcomeStatus,
                ],
                status: status,
                code: code,
                observedMonotonicMs: sample?.monotonicMs,
                localVisionProcessMs: totalVisionMs,
                visualOutcome: VisualPrimitiveOutcome(
                    status: outcomeStatus,
                    trackerState: sample?.state.rawValue ?? tracker.state.rawValue,
                    framesProcessed: framesProcessed,
                    backtrackMs: bt.backtrackMs,
                    leadCompensationMs: leadMs,
                    finalPoint: finalPt,
                    secondFinalPoint: secondFinalPt,
                    trackerBackend: tracker.backendName
                ),
                lastPointerPoint: lastPointerPoint
            )
        }

        switch bt.status {
        case .initFailed, .lost:
            return makeOutcome(
                ok: false,
                error: "visual_target_lost",
                status: .skipped,
                code: .staleContext,
                outcomeStatus: "lost",
                sample: bt.latestSample,
                secondSample: bt.latestSecondSample
            )
        case .uncertain:
            return makeOutcome(
                ok: false,
                error: "visual_target_uncertain",
                status: .skipped,
                code: .staleContext,
                outcomeStatus: "uncertain",
                sample: bt.latestSample,
                secondSample: bt.latestSecondSample
            )
        case .missedHistorical:
            return makeOutcome(
                ok: false,
                error: "visual_missed_historical",
                status: .skipped,
                code: .staleContext,
                outcomeStatus: "missed_historical",
                sample: bt.latestSample,
                secondSample: bt.latestSecondSample
            )
        case .ready:
            break
        }

        guard var lastSample = bt.latestSample else {
            return makeOutcome(
                ok: false,
                error: "visual_target_lost",
                status: .skipped,
                code: .staleContext,
                outcomeStatus: "lost",
                sample: nil
            )
        }
        var lastSecondSample = bt.latestSecondSample

        func stillBoundNow(_ clickPt: CGPoint?) -> Bool {
            context.stillBound(clickPoint: clickPt, canDeliver: canDeliver, mayDeliver: mayDeliver)
        }

        var ownedHolds: [(name: String, stroke: ResolvedKeyStroke)] = []

        func pressAndTrackKeys(_ keys: [(name: String, stroke: ResolvedKeyStroke)]) -> Bool {
            for keySpec in keys {
                guard stillBoundNow(nil),
                      context.pressKeyDown(name: keySpec.name, stroke: keySpec.stroke, permitLive: permitLive) else {
                    return false
                }
                ownedHolds.append(keySpec)
            }
            return true
        }

        func releaseOwnedHolds() -> Bool {
            var allOk = true
            while let entry = ownedHolds.popLast() {
                if !context.releaseKeyUp(name: entry.name, stroke: entry.stroke) {
                    allOk = false
                }
            }
            return allOk
        }

        defer {
            if !ownedHolds.isEmpty {
                _ = releaseOwnedHolds()
            }
        }

        func fireTriggerOnce(
            at sample: VisualTrackSample,
            second: VisualTrackSample?,
            leadMs: Double
        ) -> CommandExecutionOutcome {
            guard stillBoundNow(triggerClickPoint) else {
                let hadHeld = !ownedHolds.isEmpty
                let released = releaseOwnedHolds()
                let unknownEffect = hadHeld || !released
                return makeOutcome(
                    ok: false,
                    error: unknownEffect ? "effect_unknown" : "cancelled",
                    status: unknownEffect ? .error : .skipped,
                    code: unknownEffect ? .effectUnknown : .cancelled,
                    outcomeStatus: "cancelled",
                    sample: sample,
                    secondSample: second
                )
            }
            if let clickPt = triggerClickPoint {
                let clickRes = context.performClick(
                    at: clickPt,
                    mayDeliver: mayDeliver,
                    permitLive: permitLive,
                    validate: { stillBoundNow(clickPt) }
                )
                let released = releaseOwnedHolds()
                if !released {
                    return makeOutcome(
                        ok: false,
                        error: "effect_unknown",
                        status: .error,
                        code: .effectUnknown,
                        outcomeStatus: "cancelled",
                        sample: sample,
                        secondSample: second,
                        leadMs: leadMs
                    )
                }
                return CommandExecutionOutcome(
                    ok: clickRes.ok,
                    error: clickRes.error,
                    nackReason: clickRes.nackReason,
                    observed: clickRes.observed,
                    status: clickRes.status,
                    code: clickRes.code,
                    observedMonotonicMs: sample.monotonicMs,
                    localVisionProcessMs: totalVisionMs,
                    visualOutcome: VisualPrimitiveOutcome(
                        status: clickRes.ok ? "triggered" : "cancelled",
                        trackerState: sample.state.rawValue,
                        framesProcessed: framesProcessed,
                        backtrackMs: bt.backtrackMs,
                        leadCompensationMs: leadMs,
                        finalPoint: [Double(sample.globalPoint.x), Double(sample.globalPoint.y)],
                        secondFinalPoint: second.map { [Double($0.globalPoint.x), Double($0.globalPoint.y)] },
                        trackerBackend: tracker.backendName
                    ),
                    lastPointerPoint: clickRes.lastPointerPoint
                )
            }
            if let keySpec = triggerKey {
                guard context.pressKeyDown(name: keySpec.name, stroke: keySpec.stroke, permitLive: permitLive) else {
                    _ = releaseOwnedHolds()
                    return makeOutcome(
                        ok: false,
                        error: context.isCancelled() ? "cancelled" : "stale_context",
                        status: .skipped,
                        code: context.isCancelled() ? .cancelled : .staleContext,
                        outcomeStatus: "cancelled",
                        sample: sample,
                        secondSample: second
                    )
                }
                ownedHolds.append(keySpec)
                let completedSleep: Bool
                if triggerHoldSeconds <= Self.triggerTapHoldSeconds + 0.001 {
                    completedSleep = context.sleepInterruptible(triggerHoldSeconds)
                } else {
                    let holdDeadline = DispatchTime.now().uptimeNanoseconds + UInt64(triggerHoldSeconds * 1_000_000_000.0)
                    var okHold = true
                    while DispatchTime.now().uptimeNanoseconds < holdDeadline {
                        if !stillBoundNow(nil) {
                            okHold = false
                            break
                        }
                        let nowNs = DispatchTime.now().uptimeNanoseconds
                        guard nowNs < holdDeadline else { break }
                        let remSec = Double(holdDeadline - nowNs) / 1_000_000_000.0
                        if !context.sleepInterruptible(min(remSec, 0.008)) {
                            okHold = false
                            break
                        }
                    }
                    completedSleep = okHold
                }
                let released = releaseOwnedHolds()
                guard completedSleep, released else {
                    return makeOutcome(
                        ok: false,
                        error: "effect_unknown",
                        status: .error,
                        code: .effectUnknown,
                        outcomeStatus: "cancelled",
                        sample: sample,
                        secondSample: second,
                        leadMs: leadMs
                    )
                }
                return makeOutcome(
                    ok: true,
                    outcomeStatus: "triggered",
                    sample: sample,
                    secondSample: second,
                    leadMs: leadMs
                )
            }
            _ = releaseOwnedHolds()
            return makeOutcome(
                ok: false,
                error: "invalid_visual_primitive_action",
                status: .error,
                code: .executionFailed,
                outcomeStatus: "unsupported",
                sample: sample,
                secondSample: second
            )
        }

        // Handle immediate condition satisfaction right at F_now without spinning up a 20 FPS boost.
        if bt.conditionMetAtNow {
            if verb == "hold_until" {
                return makeOutcome(
                    ok: true,
                    outcomeStatus: "released",
                    sample: lastSample,
                    secondSample: lastSecondSample,
                    leadMs: bt.leadCompensationMs
                )
            }
            if !whileHeldKeys.isEmpty {
                guard pressAndTrackKeys(whileHeldKeys) else {
                    _ = releaseOwnedHolds()
                    return makeOutcome(
                        ok: false,
                        error: context.isCancelled() ? "cancelled" : "stale_context",
                        status: .skipped,
                        code: context.isCancelled() ? .cancelled : .staleContext,
                        outcomeStatus: "cancelled",
                        sample: lastSample,
                        secondSample: lastSecondSample
                    )
                }
            }
            return fireTriggerOnce(at: lastSample, second: lastSecondSample, leadMs: bt.leadCompensationMs)
        }

        // Enable temporary 20 FPS native local visual tracking strictly for the live closed loop.
        context.setLocalControlBoost(true)
        defer { context.setLocalControlBoost(false) }

        // Press initial held keys (`hold_until` keys or `trigger_once` `while_held` keys).
        let initialKeys = verb == "hold_until" ? holdUntilKeys : whileHeldKeys
        if !initialKeys.isEmpty {
            guard pressAndTrackKeys(initialKeys) else {
                let hadPartial = !ownedHolds.isEmpty
                _ = releaseOwnedHolds()
                return makeOutcome(
                    ok: false,
                    error: hadPartial ? "effect_unknown" : (context.isCancelled() ? "cancelled" : "stale_context"),
                    status: hadPartial ? .error : .skipped,
                    code: hadPartial ? .effectUnknown : (context.isCancelled() ? .cancelled : .staleContext),
                    outcomeStatus: "cancelled",
                    sample: lastSample,
                    secondSample: lastSecondSample
                )
            }
        }

        let deadlineNs = DispatchTime.now().uptimeNanoseconds + UInt64(spec.timeoutMs) * 1_000_000
        var lastObservedWallNs = DispatchTime.now().uptimeNanoseconds
        var lastLocalSeq = lastSample.localSeq
        var prevSample: VisualTrackSample? = lastSample
        var prevSecondSample: VisualTrackSample? = lastSecondSample

        while DispatchTime.now().uptimeNanoseconds < deadlineNs {
            if !stillBoundNow(triggerClickPoint) {
                let hadHeldKey = !ownedHolds.isEmpty
                let released = releaseOwnedHolds()
                let unknownEffect = hadHeldKey || !released
                return makeOutcome(
                    ok: false,
                    error: unknownEffect ? "effect_unknown" : "cancelled",
                    status: unknownEffect ? .error : .skipped,
                    code: unknownEffect ? .effectUnknown : .cancelled,
                    outcomeStatus: "cancelled",
                    sample: lastSample,
                    secondSample: lastSecondSample
                )
            }

            if let latestFrame = visualBuffer.latest(), latestFrame.localSeq > lastLocalSeq {
                lastObservedWallNs = DispatchTime.now().uptimeNanoseconds
                let t0 = SkydiveProtocolConstants.monotonicNowMs()
                let nextSample = tracker.update(with: latestFrame)
                let nextSecondSample = secondTracker?.update(with: latestFrame)
                totalVisionMs += max(0, SkydiveProtocolConstants.monotonicNowMs() - t0)
                framesProcessed += 1
                lastLocalSeq = latestFrame.localSeq
                let previousForEval = prevSample
                let previousSecondForEval = prevSecondSample
                prevSample = nextSample
                prevSecondSample = nextSecondSample
                lastSample = nextSample
                lastSecondSample = nextSecondSample

                if nextSample.state == .lost || (needsSecond && nextSecondSample?.state == .lost) {
                    let hadHeldKey = !ownedHolds.isEmpty
                    let released = releaseOwnedHolds()
                    let unknownEffect = hadHeldKey || !released
                    return makeOutcome(
                        ok: false,
                        error: unknownEffect ? "effect_unknown" : "visual_target_lost",
                        status: .error,
                        code: unknownEffect ? .effectUnknown : .staleContext,
                        outcomeStatus: "lost",
                        sample: nextSample,
                        secondSample: nextSecondSample
                    )
                }

                let eval = VisualPrimitiveEvaluator.evaluateCondition(
                    spec: spec,
                    current: nextSample,
                    previous: previousForEval,
                    currentSecond: nextSecondSample,
                    previousSecond: previousSecondForEval,
                    allowLeadCompensation: true
                )
                if eval.satisfied {
                    if verb == "hold_until" {
                        let released = releaseOwnedHolds()
                        guard released else {
                            return makeOutcome(
                                ok: false,
                                error: "effect_unknown",
                                status: .error,
                                code: .effectUnknown,
                                outcomeStatus: "cancelled",
                                sample: nextSample,
                                secondSample: nextSecondSample,
                                leadMs: eval.leadAppliedMs
                            )
                        }
                        return makeOutcome(
                            ok: true,
                            outcomeStatus: "released",
                            sample: nextSample,
                            secondSample: nextSecondSample,
                            leadMs: eval.leadAppliedMs
                        )
                    }
                    return fireTriggerOnce(at: nextSample, second: nextSecondSample, leadMs: eval.leadAppliedMs)
                }
            }

            let nowNs = DispatchTime.now().uptimeNanoseconds
            if nowNs > lastObservedWallNs && (nowNs - lastObservedWallNs) > Self.freshnessWatchdogNs {
                let hadHeldKey = !ownedHolds.isEmpty
                let released = releaseOwnedHolds()
                let unknownEffect = hadHeldKey && !released
                return makeOutcome(
                    ok: false,
                    error: unknownEffect ? "effect_unknown" : "visual_capture_stalled",
                    status: .error,
                    code: unknownEffect ? .effectUnknown : .staleContext,
                    outcomeStatus: "uncertain",
                    sample: lastSample,
                    secondSample: lastSecondSample
                )
            }
            guard nowNs < deadlineNs else { break }
            let remainingNs = deadlineNs - nowNs
            if !context.sleepInterruptible(min(Double(remainingNs) / 1_000_000_000.0, 0.008)) {
                let hadHeldKey = !ownedHolds.isEmpty
                let released = releaseOwnedHolds()
                let unknownEffect = hadHeldKey || !released
                return makeOutcome(
                    ok: false,
                    error: unknownEffect ? "effect_unknown" : "cancelled",
                    status: unknownEffect ? .error : .skipped,
                    code: unknownEffect ? .effectUnknown : .cancelled,
                    outcomeStatus: "cancelled",
                    sample: lastSample,
                    secondSample: lastSecondSample
                )
            }
        }

        // Timeout reached: safely release all held keys and NEVER fire blindly (if trigger_once).
        let hadHeldKey = !ownedHolds.isEmpty
        let released = releaseOwnedHolds()
        let unknownEffect = hadHeldKey && !released
        return makeOutcome(
            ok: false,
            error: unknownEffect ? "effect_unknown" : "visual_primitive_timeout",
            status: .error,
            code: unknownEffect ? .effectUnknown : .staleContext,
            outcomeStatus: "timeout",
            sample: lastSample,
            secondSample: lastSecondSample
        )
    }
}
