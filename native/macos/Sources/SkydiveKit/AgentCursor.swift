import AppKit
import QuartzCore

/// Coordinates are local to an unflipped, transparent overlay. The tip of
/// the pointer is the anchor, even while the body rotates or compresses.
struct CursorMotion {
    enum Curve { case stationary, tracking, slow, flight, approach }
    struct Sample {
        let point: CGPoint
        let angle: CGFloat
        let stretch: CGFloat
        let tail: CGPoint
    }
    let start, end: CGPoint
    let duration: TimeInterval
    let curve: Curve
    private let omega: Double
    private let velocity: CGPoint

    // A position sample has no duration. An explicitly instantaneous command
    // still snaps, including when Reduce Motion is enabled.
    init(from start: CGPoint, to end: CGPoint, duration: TimeInterval?,
         previous: CursorMotion? = nil, interval: TimeInterval = .infinity, displayWidth: CGFloat = 1) {
        self.start = start
        self.end = end
        if let time = start == end ? 0 : duration {
            self.duration = time.isFinite && time > 0 ? time : 0
            curve = self.duration > 0 ? .slow : .stationary
            omega = 0
            velocity = .zero
            return
        }
        let width = max(1, Double(displayWidth))
        let distance = PointerKinematics.distance(previous?.end ?? start, end)
        let speed = distance / max(0.004, interval)
        let largeJump = distance >= width * 0.1
        if interval <= 0.08 && (!largeJump || speed <= width * 6.2) {
            let remaining = PointerKinematics.distance(start, end)
            let gain = interval < 0.022 ? 280 * PointerKinematics.smoothstep((speed - 100) / 350) : 0
            omega = 33 + 160 * PointerKinematics.smoothstep((remaining - 6) / 25) + gain
            let earlier = previous?.sample(at: interval - 0.001).point ?? start
            velocity = CGPoint(x: (start.x - earlier.x) * 1000, y: (start.y - earlier.y) * 1000)
            self.duration = 16 / omega
            curve = .tracking
        } else {
            omega = 0
            velocity = .zero
            if largeJump && (interval > 0.15 || speed > width * 3) {
                self.duration = previous?.curve == .flight && interval < 0.016 ? max(0.004, interval) : 1 / 15
                curve = .flight
            } else {
                self.duration = 0.16
                curve = .approach
            }
        }
    }

    func sample(at elapsed: TimeInterval) -> Sample {
        if duration == 0 || elapsed >= duration { return Sample(point: end, angle: 0, stretch: 1, tail: end) }
        let seconds = max(0, elapsed)
        let t = seconds / duration
        let delta = CGPoint(x: end.x - start.x, y: end.y - start.y)
        let length = hypot(delta.x, delta.y)
        let p: CGPoint
        if curve == .tracking {
            let decay = CGFloat(exp(-omega * seconds))
            let offset = CGFloat(1 + omega * seconds)
            p = CGPoint(x: end.x + (velocity.x * seconds - delta.x * offset) * decay,
                        y: end.y + (velocity.y * seconds - delta.y * offset) * decay)
        } else {
            let phase = curve == .flight ? PointerKinematics.smoothstep(t) : PointerKinematics.easedProgress(t)
            p = CGPoint(x: start.x + delta.x * phase, y: start.y + delta.y * phase)
        }
        let acceleration = CGFloat(sin(.pi * t))
        let progress = min(1, length / CGFloat(duration) / 4_800) * acceleration * acceleration
        let unit = CGPoint(x: delta.x / length, y: delta.y / length)
        let lag = min(hypot(p.x - start.x, p.y - start.y), progress * 28)
        return Sample(point: p, angle: -unit.x * progress * 0.18, stretch: 1 + progress * 0.14,
                      tail: CGPoint(x: p.x - lag * unit.x, y: p.y - lag * unit.y))
    }
}

public final class AgentCursorView: NSView {
    private let arrow = CAShapeLayer()
    private let trail = CAShapeLayer()
    private let rings = [CAShapeLayer(), CAShapeLayer()]
    private var motion: CursorMotion?
    private var began: CFTimeInterval = 0
    private var pendingClick: CGPoint?
    private var timer: Timer?

    static func pointerPath() -> CGPath {
        let path = CGMutablePath()
        path.move(to: CGPoint(x: 0, y: 0))
        path.addCurve(to: CGPoint(x: 5, y: -18), control1: CGPoint(x: 0, y: -4), control2: CGPoint(x: 2, y: -14))
        path.addCurve(to: CGPoint(x: 10, y: -17), control1: CGPoint(x: 6.5, y: -21), control2: CGPoint(x: 9, y: -20))
        path.addLine(to: CGPoint(x: 11.5, y: -12))
        path.addLine(to: CGPoint(x: 17, y: -10))
        path.addCurve(to: CGPoint(x: 17, y: -5), control1: CGPoint(x: 20, y: -9), control2: CGPoint(x: 20, y: -6.5))
        path.addCurve(to: .zero, control1: CGPoint(x: 12, y: -2.7), control2: CGPoint(x: 4, y: 0))
        path.closeSubpath()
        return path
    }

    public override init(frame frameRect: NSRect) {
        super.init(frame: frameRect)
        wantsLayer = true
        layer?.masksToBounds = false
        let blue = NSColor(srgbRed: 0.13, green: 0.62, blue: 1, alpha: 1)
        for ring in rings {
            ring.fillColor = nil
            ring.strokeColor = blue.cgColor
            ring.lineWidth = 2
            ring.opacity = 0
            ring.path = CGPath(ellipseIn: CGRect(x: -16, y: -16, width: 32, height: 32), transform: nil)
            layer?.addSublayer(ring)
        }
        trail.fillColor = nil
        trail.strokeColor = blue.withAlphaComponent(0.4).cgColor
        trail.lineCap = .round
        trail.lineWidth = 4
        trail.shadowOpacity = 0.45
        trail.shadowRadius = 5
        trail.shadowOffset = .zero
        trail.shadowColor = blue.cgColor
        layer?.addSublayer(trail)
        let path = Self.pointerPath()
        arrow.path = path
        arrow.fillColor = NSColor(srgbRed: 0.035, green: 0.065, blue: 0.11, alpha: 1).cgColor
        arrow.strokeColor = NSColor.white.cgColor
        arrow.lineWidth = 1.6
        arrow.lineJoin = .round
        arrow.shadowColor = blue.cgColor
        arrow.shadowOpacity = 0.85
        arrow.shadowOffset = .zero
        arrow.shadowRadius = 4
        arrow.shadowPath = path
        arrow.opacity = 0
        layer?.addSublayer(arrow)
    }

    public required init?(coder: NSCoder) { nil }

    public func move(to point: CGPoint, duration: TimeInterval? = nil) {
        let now = CACurrentMediaTime()
        let reduced = NSWorkspace.shared.accessibilityDisplayShouldReduceMotion
        let timing = reduced ? 0 : duration
        // A repeated target often has a computed distance (and duration) of zero.
        if motion?.end == point && !reduced { return }
        if motion == nil && arrow.opacity > 0 && arrow.position == point { return }
        let origin = motion?.sample(at: now - began).point ?? (arrow.opacity > 0 ? arrow.position : point)
        let next = CursorMotion(from: origin, to: point, duration: timing, previous: motion,
                                interval: now - began, displayWidth: window?.screen?.frame.width ?? bounds.width)
        if let click = pendingClick { ripple(at: click) }
        pendingClick = nil
        began = now
        motion = next
        tick()
        if motion != nil && timer == nil {
            let hz = min(120, max(60, window?.screen?.maximumFramesPerSecond ?? 60))
            let source = Timer(timeInterval: 1 / Double(hz), repeats: true) { [weak self] timer in
                guard let self else { timer.invalidate(); return }
                self.tick()
            }
            RunLoop.main.add(source, forMode: .common)
            timer = source
        }
    }

    private func tick() {
        guard let motion else { return }
        let elapsed = CACurrentMediaTime() - began
        let sample = motion.sample(at: elapsed)
        CATransaction.begin()
        CATransaction.setDisableActions(true)
        arrow.opacity = 1
        arrow.position = sample.point
        arrow.setAffineTransform(CGAffineTransform(rotationAngle: sample.angle)
            .scaledBy(x: sample.stretch, y: 1 / sample.stretch))
        if sample.point != sample.tail {
            let path = CGMutablePath()
            path.move(to: CGPoint(x: sample.point.x + 6, y: sample.point.y - 6))
            path.addLine(to: CGPoint(x: sample.tail.x + 6, y: sample.tail.y - 6))
            trail.path = path
        } else { trail.path = nil }
        CATransaction.commit()
        if elapsed >= motion.duration {
            self.motion = nil
            timer?.invalidate()
            timer = nil
            if let click = pendingClick { ripple(at: click) }
            pendingClick = nil
        }
    }

    public func showClickRipple(at point: CGPoint) {
        if let motion, motion.end == point {
            pendingClick = point
        } else {
            move(to: point, duration: 0)
            ripple(at: point)
        }
    }

    private func ripple(at point: CGPoint) {
        let reduce = NSWorkspace.shared.accessibilityDisplayShouldReduceMotion
        CATransaction.begin()
        CATransaction.setDisableActions(true)
        for (i, ring) in rings.enumerated() {
            ring.removeAllAnimations()
            if reduce && i > 0 { continue }
            ring.position = point
            let scale = CABasicAnimation(keyPath: "transform.scale")
            scale.fromValue = reduce ? 0.65 : 0.28
            scale.toValue = reduce ? 0.65 : 1.5
            let fade = CABasicAnimation(keyPath: "opacity")
            fade.fromValue = 0.95
            fade.toValue = 0
            let group = CAAnimationGroup()
            group.animations = [scale, fade]
            group.duration = reduce ? 0.18 : 0.38
            group.beginTime = CACurrentMediaTime() + Double(i) * 0.07
            group.timingFunction = CAMediaTimingFunction(name: .easeOut)
            ring.add(group, forKey: "click")
        }
        CATransaction.commit()
    }

    public func hideCursor() {
        motion = nil
        pendingClick = nil
        timer?.invalidate()
        timer = nil
        CATransaction.begin()
        CATransaction.setDisableActions(true)
        arrow.opacity = 0
        trail.path = nil
        for ring in rings { ring.removeAllAnimations() }
        CATransaction.commit()
    }
}
