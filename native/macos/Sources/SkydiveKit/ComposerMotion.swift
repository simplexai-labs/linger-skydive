import AppKit
import CoreImage
import QuartzCore

/// The entry and exit use the measured host origin. A missing tray anchor never moves the composer.
enum ComposerMotion {
    static let enterDuration = 0.435
    static let exitDuration = 0.260

    static func snapped(_ frame: CGRect, in screen: CGRect) -> CGPoint {
        let pad = screen.insetBy(dx: 16, dy: 16)
        var pt = frame.origin
        if abs(frame.midX - screen.midX) <= 32 { pt.x = screen.midX - frame.width / 2 }
        else if abs(frame.minX - pad.minX) <= 26 { pt.x = pad.minX }
        else if abs(pad.maxX - frame.maxX) <= 26 { pt.x = pad.maxX - frame.width }
        if abs(frame.maxY - pad.maxY) < 32 { pt.y = pad.maxY - frame.height }
        else if abs(frame.minY - pad.minY) < 20 { pt.y = pad.minY }
        return pt
    }

    static func dockSwipe(start: CGPoint, end: CGPoint, screen: CGRect, visible: CGRect) -> Bool {
        if visible.minX - screen.minX > 20 && end.x <= visible.minX && start.x - end.x > 72 { return true }
        if screen.maxX - visible.maxX > 20 && end.x >= visible.maxX && end.x - start.x > 72 { return true }
        return end.y < visible.minY + 4 && start.y - end.y > 72
    }

    static func flight(to anchor: CGPoint, diameter: CGFloat, from frame: CGRect, opening: Bool) -> CAKeyframeAnimation {
        let delta = CGPoint(x: anchor.x - frame.midX, y: anchor.y - frame.midY)
        let duration = opening ? enterDuration : exitDuration
        let count = Int(ceil(duration * 240))
        let dt = duration / Double(count)
        let omega = 2 * Double.pi / (opening ? 0.3654 : 0.26)
        let damping = opening ? 0.70 : 0.90
        var x = 0.0
        var v = 0.0
        var values: [NSValue] = []
        func force(_ x: Double, _ v: Double) -> Double {
            omega * omega * (1 - x) - 2 * damping * omega * v
        }
        for i in 0...count {
            let t = CGFloat(i) / CGFloat(count)
            let progress = (1 - t * t) * x + t * t * t
            let distance = opening ? 1 - progress : progress
            let morph = max(0, min(1, (1 - distance - (opening ? 0.16 : 0)) / 0.55))
            let shape = morph * morph * (3 - 2 * morph)
            let w = max(1, frame.width), h = max(1, frame.height)
            let d = min(56, max(12, diameter))
            var m = CATransform3DMakeTranslation(w * 0.5 + distance * delta.x, h * 0.5 + distance * delta.y, 0)
            m = CATransform3DScale(m, shape + (1 - shape) * d / w, shape + (1 - shape) * d / h, 1)
            m = CATransform3DTranslate(m, -w * 0.5, -h * 0.5, 0)
            values.append(NSValue(caTransform3D: m))
            let vm = v + force(x, v) * dt * 0.5
            v += force(x + v * dt * 0.5, vm) * dt
            x += vm * dt
        }
        let animation = CAKeyframeAnimation(keyPath: "transform")
        animation.duration = duration
        animation.values = values
        return animation
    }
}

/// The submit clock advances 0.8 animation seconds per wall second.
/// The editor image disappears before the glass finishes springing back.
struct SubmitMotion {
    static let inkDuration = 0.2725
    static let duration = 0.3625
    let blur: Double
    let opacity: Double
    let scale: Double

    init(elapsed: TimeInterval) {
        func smooth(_ x: Double) -> Double {
            let u = min(1, max(0, x))
            return u * u * (3 - 2 * u)
        }
        let q = max(0, elapsed / 1.25)
        let t = q * 1000
        blur = 0.8 * smooth((t - 20) / 90) + 1.6 * smooth((t - 82) / 87)
        opacity = pow(1 - smooth(t / 218), 0.85)
        scale = q < 0.18 ? 1 - 0.04 * sin(.pi * q / 0.36)
                         : 0.96 + 0.04 * smooth((q - 0.18) / 0.11)
    }

    private static func frames(_ path: String, duration: Double,
                               _ sample: (SubmitMotion) -> Double) -> CAKeyframeAnimation {
        let animation = CAKeyframeAnimation(keyPath: path)
        animation.duration = duration
        let steps = Int(ceil(120 * duration))
        animation.values = (0...steps).map { sample(SubmitMotion(elapsed: duration * Double($0) / Double(steps))) }
        return animation
    }

    /// Cache only the text viewport in memory. Never capture the desktop or keep an
    /// editor alive past submission. Core Animation handles interpolation off the main thread.
    @MainActor static func capture(_ viewport: NSScrollView) -> CALayer? {
        guard !NSWorkspace.shared.accessibilityDisplayShouldReduceMotion,
              !viewport.isHiddenOrHasHiddenAncestor, !viewport.bounds.isEmpty,
              let bitmap = viewport.bitmapImageRepForCachingDisplay(in: viewport.bounds) else { return nil }
        viewport.cacheDisplay(in: viewport.bounds, to: bitmap)
        guard let image = bitmap.cgImage else { return nil }
        let ink = CALayer()
        ink.contents = image
        ink.contentsScale = CGFloat(image.width) / viewport.bounds.width
        ink.frame = viewport.frame
        ink.opacity = 0
        return ink
    }

    static func play(_ ink: CALayer, in capsule: CALayer, label: CALayer?, target: CGRect) {
        let mask = CALayer()
        mask.frame = target
        mask.masksToBounds = true
        let initial = ink.bounds
        ink.frame = initial
        mask.addSublayer(ink)
        capsule.addSublayer(mask)
        let clip = CABasicAnimation(keyPath: "bounds")
        clip.fromValue = initial
        clip.toValue = mask.bounds
        clip.duration = 0.26
        clip.timingFunction = CAMediaTimingFunction(controlPoints: 0.22, 1, 0.36, 1)
        mask.anchorPoint = .zero
        mask.position = target.origin
        mask.add(clip, forKey: "clip")
        if let filter = CIFilter(name: "CIGaussianBlur") {
            filter.name = "submitted"
            filter.setValue(0, forKey: kCIInputRadiusKey)
            ink.filters = [filter]
            ink.add(frames("filters.submitted.inputRadius", duration: inkDuration) { $0.blur }, forKey: "blur")
        }
        ink.add(frames("opacity", duration: inkDuration) { $0.opacity }, forKey: "fade")
        label?.add(frames("opacity", duration: inkDuration) { 1 - $0.opacity }, forKey: "submit")
        capsule.add(frames("transform.scale", duration: duration) { $0.scale }, forKey: "submit")
        DispatchQueue.main.asyncAfter(deadline: .now() + inkDuration) { [weak mask] in mask?.removeFromSuperlayer() }
    }
}

struct WorkingPillState {
    enum Phase: Equatable { case hidden, blossom, delaying, visible, returningToStandby }
    private(set) var phase = Phase.hidden
    private(set) var deadline: Double?
    private var wasListening = false

    mutating func advance(_ state: BuddyState, visible: Bool, now: Double) {
        let listening = state == .listening
        let busy = OverlayWindowController.shouldShowStopButton(for: state)
        defer { wasListening = visible && listening }
        guard visible else {
            phase = .hidden
            deadline = nil
            return
        }
        if busy {
            if listening || state == .paused || state == .waiting || wasListening {
                phase = .visible
                deadline = nil
            } else if phase == .hidden || phase == .returningToStandby {
                // Bound the initial blossom. A task already acting can skip the full thinking interval.
                phase = state == .working ? .delaying : .blossom
                deadline = now + (state == .working ? 0.5 : 1)
            } else if let until = deadline {
                if now >= until {
                    phase = .visible
                    deadline = nil
                } else if phase == .blossom && state == .working {
                    phase = .delaying
                    deadline = min(until, now + 0.5)
                }
            }
        } else if phase == .returningToStandby {
            if let until = deadline, now >= until {
                phase = .hidden
                deadline = nil
            }
        } else if phase != .hidden {
            phase = .returningToStandby
            deadline = now + 0.5
        }
    }
}
