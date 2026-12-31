import CoreGraphics
import Foundation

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

/// Pluggable local tracker seam so a lightweight CoreML/ONNX tracker can replace the
/// baseline template tracker later without changing protocol or execution logic.
public protocol LocalTargetTracker: AnyObject {
    var state: VisualTrackerState { get }
    var lastSample: VisualTrackSample? { get }
    @discardableResult
    func initialize(on referenceFrame: LocalVisualFrame, globalAnchor: CGPoint, globalBbox: CGRect?) -> Bool
    func update(with frame: LocalVisualFrame) -> VisualTrackSample
}

/// Lightweight zero-allocation-friendly multi-scale NCC template tracker operating on the
/// native post-redaction 320x180 grayscale stream (`LocalVisualFrame`).
public final class TemplateLocalTargetTracker: LocalTargetTracker {
    public static let minTrackingConfidence: Double = 0.72
    public static let highTrackingConfidence: Double = 0.88
    public static let minUncertainConfidence: Double = 0.55
    public static let minPeakMargin: Double = 0.05
    public static let maxConsecutiveUncertain: Int = 3
    public static let maxSpeedGlobalPerSec: Double = 4000.0

    public private(set) var state: VisualTrackerState = .lost
    public private(set) var lastSample: VisualTrackSample?

    private var templateZeroMean: [Float] = []
    private var templateNorm: Float = 0
    private var patchRadiusX: Int = 6
    private var patchRadiusY: Int = 6
    private var gridWidth: Int = 0
    private var gridHeight: Int = 0
    private var frameGen: UInt64 = 0
    private var uncertainStreak: Int = 0
    private var smoothVelX: Double = 0
    private var smoothVelY: Double = 0
    private var hasVelocity: Bool = false

    public init() {}

    public static func globalToGrid(point: CGPoint, in frame: LocalVisualFrame) -> CGPoint? {
        let rect = frame.displayRect
        guard rect.width > 0, rect.height > 0, frame.width > 0, frame.height > 0 else { return nil }
        let nx = (point.x - rect.minX) / rect.width
        let ny = (point.y - rect.minY) / rect.height
        guard nx.isFinite, ny.isFinite else { return nil }
        let gx = max(0.0, min(Double(frame.width - 1), nx * Double(frame.width)))
        let gy = max(0.0, min(Double(frame.height - 1), ny * Double(frame.height)))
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

        // Choose patch half-sizes: honor optional bbox when provided, otherwise pick the
        // smallest textured scale among [6, 10, 14] grid px (~24/48/96 display px at 1440x810).
        let candidateRadii: [(rx: Int, ry: Int)]
        if let bbox = globalBbox, bbox.width > 0, bbox.height > 0,
           referenceFrame.displayRect.width > 0, referenceFrame.displayRect.height > 0 {
            let rx = max(4, min(18, Int(((bbox.width / referenceFrame.displayRect.width) * Double(referenceFrame.width) * 0.5).rounded())))
            let ry = max(4, min(18, Int(((bbox.height / referenceFrame.displayRect.height) * Double(referenceFrame.height) * 0.5).rounded())))
            candidateRadii = [(rx, ry), (max(rx, 8), max(ry, 8))]
        } else {
            candidateRadii = [(6, 6), (10, 10), (14, 14)]
        }

        var chosen: (rx: Int, ry: Int, zeroMean: [Float], norm: Float, std: Float)?
        for (rawRx, rawRy) in candidateRadii {
            let rx = min(rawRx, max(3, min(cx, referenceFrame.width - 1 - cx)))
            let ry = min(rawRy, max(3, min(cy, referenceFrame.height - 1 - cy)))
            guard rx >= 3, ry >= 3 else { continue }
            let (zm, norm, std) = Self.extractZeroMeanPatch(
                gray: referenceFrame.gray,
                width: referenceFrame.width,
                height: referenceFrame.height,
                cx: cx,
                cy: cy,
                rx: rx,
                ry: ry
            )
            if chosen == nil || std > chosen!.std {
                chosen = (rx, ry, zm, norm, std)
            }
            if std >= 10.0 {
                chosen = (rx, ry, zm, norm, std)
                break
            }
        }

        guard let best = chosen, best.std >= 3.0, best.norm > 1e-3 else {
            state = .lost
            lastSample = nil
            return false
        }

        patchRadiusX = best.rx
        patchRadiusY = best.ry
        templateZeroMean = best.zeroMean
        templateNorm = best.norm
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
              !templateZeroMean.isEmpty,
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
        // Predict next grid position from global background motion + bounded velocity.
        var predGridX = prev.gridPoint.x
        var predGridY = prev.gridPoint.y
        if frame.globalMotionConfidence >= 0.35 {
            predGridX += frame.globalMotionDx
            predGridY += frame.globalMotionDy
        }
        if hasVelocity && dtSec > 0 && dtSec <= 0.35 && frame.displayRect.width > 0 && frame.displayRect.height > 0 {
            let velGridX = (smoothVelX / frame.displayRect.width) * Double(frame.width)
            let velGridY = (smoothVelY / frame.displayRect.height) * Double(frame.height)
            predGridX += max(-24.0, min(24.0, velGridX * dtSec))
            predGridY += max(-24.0, min(24.0, velGridY * dtSec))
        }
        predGridX = max(Double(patchRadiusX), min(Double(frame.width - 1 - patchRadiusX), predGridX))
        predGridY = max(Double(patchRadiusY), min(Double(frame.height - 1 - patchRadiusY), predGridY))

        let centerX = Int(predGridX.rounded())
        let centerY = Int(predGridY.rounded())
        let searchRadius = (state == .uncertain || dtSec > 0.12) ? 26 : 18

        let minX = max(patchRadiusX, centerX - searchRadius)
        let maxX = min(frame.width - 1 - patchRadiusX, centerX + searchRadius)
        let minY = max(patchRadiusY, centerY - searchRadius)
        let maxY = min(frame.height - 1 - patchRadiusY, centerY + searchRadius)

        var bestX = centerX
        var bestY = centerY
        var bestNcc: Double = -1.0

        // Keep top coarse candidates so 1px refinement catches odd-pixel sharp targets.
        var coarseCandidates: [(x: Int, y: Int, ncc: Double)] = []
        coarseCandidates.reserveCapacity(((maxX - minX) / 2 + 2) * ((maxY - minY) / 2 + 2))

        var sy = minY
        while sy <= maxY {
            var sx = minX
            while sx <= maxX {
                let ncc = computeNcc(gray: frame.gray, width: frame.width, cx: sx, cy: sy)
                coarseCandidates.append((sx, sy, ncc))
                if ncc > bestNcc {
                    bestNcc = ncc
                    bestX = sx
                    bestY = sy
                }
                sx += 2
            }
            sy += 2
        }

        // Also evaluate exact 1px neighborhood around predicted center (+/-4px) so
        // tiny 1px-thin moving sprites cannot alias between stride-2 coarse samples.
        let finePredMinX = max(minX, centerX - 4)
        let finePredMaxX = min(maxX, centerX + 4)
        let finePredMinY = max(minY, centerY - 4)
        let finePredMaxY = min(maxY, centerY + 4)
        if finePredMinY <= finePredMaxY && finePredMinX <= finePredMaxX {
            for fy in finePredMinY...finePredMaxY {
                for fx in finePredMinX...finePredMaxX {
                    let ncc = computeNcc(gray: frame.gray, width: frame.width, cx: fx, cy: fy)
                    if ncc > bestNcc {
                        bestNcc = ncc
                        bestX = fx
                        bestY = fy
                    }
                }
            }
        }

        // Refine 1px neighborhood around top-3 distinct coarse peaks.
        coarseCandidates.sort { $0.ncc > $1.ncc }
        var refinedCenters: [(x: Int, y: Int)] = []
        for cand in coarseCandidates {
            if refinedCenters.count >= 3 { break }
            let distinct = refinedCenters.allSatisfy { hypot(Double($0.x - cand.x), Double($0.y - cand.y)) >= 4.0 }
            if !distinct { continue }
            refinedCenters.append((cand.x, cand.y))
            for fy in max(minY, cand.y - 1)...min(maxY, cand.y + 1) {
                for fx in max(minX, cand.x - 1)...min(maxX, cand.x + 1) {
                    let ncc = computeNcc(gray: frame.gray, width: frame.width, cx: fx, cy: fy)
                    if ncc > bestNcc {
                        bestNcc = ncc
                        bestX = fx
                        bestY = fy
                    }
                }
            }
        }

        // Competing distant peak check (distance >= 5 grid px).
        var secondPeakNcc: Double = -1.0
        for cand in coarseCandidates {
            if hypot(Double(cand.x - bestX), Double(cand.y - bestY)) >= 5.0 {
                secondPeakNcc = max(secondPeakNcc, cand.ncc)
                break // coarseCandidates is sorted descending
            }
        }

        let nextState: VisualTrackerState
        if bestNcc >= Self.minTrackingConfidence &&
            (bestNcc >= Self.highTrackingConfidence || secondPeakNcc < bestNcc - Self.minPeakMargin) {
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

        if nextState == .tracking && dtSec > 0.005 && dtSec <= 0.5 {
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

    private static func extractZeroMeanPatch(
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

    private func computeNcc(gray: [UInt8], width: Int, cx: Int, cy: Int) -> Double {
        let pw = patchRadiusX * 2 + 1
        let ph = patchRadiusY * 2 + 1
        let count = Float(pw * ph)
        var sum: Float = 0
        var sumSq: Float = 0
        var dot: Float = 0
        var k = 0
        let startY = cy - patchRadiusY
        let endY = cy + patchRadiusY
        let startX = cx - patchRadiusX
        let endX = cx + patchRadiusX
        for py in startY...endY {
            var gIdx = py * width + startX
            for _ in startX...endX {
                let v = Float(gray[gIdx])
                sum += v
                sumSq += v * v
                dot += templateZeroMean[k] * v
                gIdx += 1
                k += 1
            }
        }
        let mean = sum / count
        let variance = max(Float(0), sumSq - count * mean * mean)
        let candNorm = sqrt(variance)
        guard candNorm > 1e-3, templateNorm > 1e-3 else { return 0 }
        return Double(dot / (templateNorm * candNorm))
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
    public let framesProcessed: Int
    public let backtrackMs: Double
    public let conditionMetAtNow: Bool
    public let leadCompensationMs: Double
}

/// Condition predicate & bounded backtrack evaluator for `hold_until` / `trigger_once`.
public enum VisualPrimitiveEvaluator {
    public static let defaultLeadCompensationMs: Double = 35.0
    public static let maxLeadCompensationMs: Double = 80.0
    public static let defaultBacktrackBudgetMs: Double = 30.0

    public static func evaluateCondition(
        spec: VisualPrimitiveSpec,
        current: VisualTrackSample,
        previous: VisualTrackSample?,
        allowLeadCompensation: Bool,
        leadMs: Double = defaultLeadCompensationMs
    ) -> (satisfied: Bool, leadAppliedMs: Double) {
        guard current.state == .tracking else { return (false, 0) }
        let clampedLead: Double
        if allowLeadCompensation, previous != nil, current.confidence >= 0.76 {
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
        budgetMs: Double = defaultBacktrackBudgetMs,
        nowMs: () -> Double = SkydiveProtocolConstants.monotonicNowMs
    ) -> VisualBacktrackResult {
        guard let f0 = frames.first else {
            return VisualBacktrackResult(
                status: .initFailed,
                latestSample: nil,
                framesProcessed: 0,
                backtrackMs: 0,
                conditionMetAtNow: false,
                leadCompensationMs: 0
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
              var prevSample = tracker.lastSample else {
            return VisualBacktrackResult(
                status: .initFailed,
                latestSample: nil,
                framesProcessed: 1,
                backtrackMs: max(0, nowMs() - startedMs),
                conditionMetAtNow: false,
                leadCompensationMs: 0
            )
        }

        var processed = 1
        var historicalHit = false
        let lastIndex = frames.count - 1
        // Subsample dense historical queues (>40 frames) by stride 2 while always visiting F_now.
        let strideStep = frames.count > 40 ? 2 : 1

        if lastIndex >= 1 {
            var idx = 1
            while idx <= lastIndex {
                if nowMs() - startedMs > budgetMs {
                    return VisualBacktrackResult(
                        status: .uncertain,
                        latestSample: prevSample,
                        framesProcessed: processed,
                        backtrackMs: max(0, nowMs() - startedMs),
                        conditionMetAtNow: false,
                        leadCompensationMs: 0
                    )
                }
                let sample = tracker.update(with: frames[idx])
                processed += 1
                if sample.state == .lost {
                    return VisualBacktrackResult(
                        status: .lost,
                        latestSample: sample,
                        framesProcessed: processed,
                        backtrackMs: max(0, nowMs() - startedMs),
                        conditionMetAtNow: false,
                        leadCompensationMs: 0
                    )
                }
                // Check strictly historical crossings BEFORE F_now (no lead prediction on history).
                if idx < lastIndex {
                    let histEval = evaluateCondition(
                        spec: spec,
                        current: sample,
                        previous: prevSample,
                        allowLeadCompensation: false
                    )
                    if histEval.satisfied {
                        historicalHit = true
                    }
                }
                prevSample = sample
                if idx == lastIndex { break }
                idx = min(lastIndex, idx + strideStep)
            }
        }

        let elapsed = max(0, nowMs() - startedMs)
        if prevSample.state == .uncertain {
            return VisualBacktrackResult(
                status: .uncertain,
                latestSample: prevSample,
                framesProcessed: processed,
                backtrackMs: elapsed,
                conditionMetAtNow: false,
                leadCompensationMs: 0
            )
        }
        if historicalHit {
            return VisualBacktrackResult(
                status: .missedHistorical,
                latestSample: prevSample,
                framesProcessed: processed,
                backtrackMs: elapsed,
                conditionMetAtNow: false,
                leadCompensationMs: 0
            )
        }

        let nowEval = evaluateCondition(
            spec: spec,
            current: prevSample,
            previous: frames.count >= 2 ? prevSample : nil,
            allowLeadCompensation: frames.count >= 2
        )
        return VisualBacktrackResult(
            status: .ready,
            latestSample: prevSample,
            framesProcessed: processed,
            backtrackMs: elapsed,
            conditionMetAtNow: nowEval.satisfied,
            leadCompensationMs: nowEval.leadAppliedMs
        )
    }
}
