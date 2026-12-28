import AppKit
import os
import QuartzCore

/// A review is a non-mutating pause. A completed pause cannot authorize a command.
/// Only NativeGuardian owns approvals. This object never retains a click or a target PID.
final class ClickReview: @unchecked Sendable {
    enum Phase: Equatable { case staging, reviewing, elapsed, continued, cancelled }
    let anchor: CGPoint
    let duration: TimeInterval
    let action: String
    let showsTab: Bool

    private let lock = NSLock()
    private var phase: Phase = .staging
    private var deadline: TimeInterval = 0
    private let wake = DispatchSemaphore(value: 0)
    private static let actionPattern = try! NSRegularExpression(pattern: #"\A\p{L}[\p{L}\p{M} '’-]{0,31}\z"#)

    init?(point: CGPoint, milliseconds: Double, action: String, showsTab: Bool) {
        guard point.x.isFinite, point.y.isFinite, milliseconds.isFinite,
              milliseconds > 0, milliseconds <= 10_000 else { return nil }
        self.anchor = point
        self.duration = milliseconds / 1000
        self.showsTab = showsTab
        let range = NSRange(action.startIndex..., in: action)
        self.action = range.length <= 64 && Self.actionPattern.firstMatch(in: action, range: range) != nil
            ? action : "continue"
    }

    @discardableResult
    func presented(now: TimeInterval = CACurrentMediaTime()) -> Bool {
        lock.withLock {
            guard phase == .staging else { return false }
            phase = .reviewing
            deadline = now + duration
            wake.signal()
            return true
        }
    }

    func state(now: TimeInterval = CACurrentMediaTime()) -> Phase {
        lock.withLock {
            if phase == .reviewing && now >= deadline { phase = .elapsed }
            return phase
        }
    }

    @discardableResult
    func finish(tab: Bool, now: TimeInterval = CACurrentMediaTime()) -> Bool {
        lock.withLock {
            guard phase == .staging || phase == .reviewing else { return false }
            if tab {
                guard phase == .reviewing, showsTab, now < deadline else { return false }
                phase = .continued
            } else {
                phase = .cancelled
            }
            wake.signal()
            return true
        }
    }

    /// Called on the serial command queue only. Poll validity at most 50 ms apart.
    func wait(valid: () -> Bool) -> Phase {
        let showBy = CACurrentMediaTime() + 1
        while valid() {
            let now = CACurrentMediaTime()
            switch state(now: now) {
            case .staging:
                if now >= showBy { finish(tab: false); return .cancelled }
                _ = wake.wait(timeout: .now() + 0.05)
            case .reviewing:
                let remaining = lock.withLock { deadline - now }
                _ = wake.wait(timeout: .now() + min(0.05, max(0, remaining)))
            case let result: return result
            }
        }
        finish(tab: false)
        return .cancelled
    }
}

protocol ClickReviewDisplay: AnyObject {
    func showReview(_ review: ClickReview)
    func hideReview(_ review: ClickReview, dismissed: @escaping @Sendable () -> Void)
}

final class ClickPacing: @unchecked Sendable {
    private let pendingState = OSAllocatedUnfairLock<ClickReview?>(initialState: nil)
    var active: Bool { pendingState.withLock { $0 != nil } }

    @discardableResult
    func finish(tab: Bool) -> Bool {
        let current = pendingState.withLock { $0 }
        return current?.finish(tab: tab) == true
    }

    func perform(_ review: ClickReview, display: ClickReviewDisplay,
                 valid: () -> Bool, requestPicture: () -> Void) -> CommandExecutionOutcome {
        let rejected = CommandExecutionOutcome(ok: false, error: "review_cancelled",
                                                status: .skipped, code: .reviewCancelled)
        guard !Thread.isMainThread, valid(), pendingState.withLock({ pending in
            guard pending == nil else { return false }
            pending = review
            return true
        }) else { return rejected }
        defer { pendingState.withLock { $0 = nil } }
        display.showReview(review)
        requestPicture()
        let result = review.wait(valid: valid)
        let hidden = DispatchSemaphore(value: 0)
        display.hideReview(review) { hidden.signal() }
        guard hidden.wait(timeout: .now() + 1) == .success, valid(),
              result == .elapsed || result == .continued else { return rejected }
        return CommandExecutionOutcome(ok: true, observed: [
            "via": "confirm", "review": result == .continued ? "user pressed Tab to continue" : "review interval elapsed"
        ])
    }
}

/// AppKit draws the same arc for live presentation, reduced motion and snapshots.
private final class ReviewRing: NSView {
    var progress: Double = 1 { didSet { needsDisplay = true } }
    override func draw(_ dirtyRect: NSRect) {
        let ring = NSBezierPath()
        ring.lineWidth = 2.2
        ring.lineCapStyle = .round
        ring.appendArc(withCenter: NSPoint(x: bounds.midX, y: bounds.midY), radius: 7.9,
                       startAngle: 90, endAngle: 90 - 360 * progress, clockwise: true)
        NSColor.white.setStroke()
        ring.stroke()
    }
}

/// Transparent 16 pt surround keeps the shadow outside the 36 pt visible pill.
final class ClickPausePill: NSView {
    let review: ClickReview
    private let bubble = NSView()
    private let label = NSTextField(labelWithString: "")
    private let arc = ReviewRing(frame: NSRect(x: 12, y: 9, width: 18, height: 18))
    private var ticker: Timer?
    private static let border: CGFloat = 16
    override func hitTest(_ point: NSPoint) -> NSView? { nil }

    static func origin(at p: CGPoint, size: CGSize, bounds: CGRect) -> CGPoint {
        let safe = bounds.insetBy(dx: 4, dy: 4)
        var x = p.x + 12, y = p.y - 13 - size.height
        if x + size.width > safe.maxX { x = p.x - 12 - size.width }
        if y < safe.minY { y = p.y + 13 }
        return CGPoint(x: max(safe.minX, min(x, safe.maxX - size.width)),
                       y: max(safe.minY, min(y, safe.maxY - size.height)))
    }

    init(review: ClickReview, at point: CGPoint, visible: CGRect) {
        self.review = review
        super.init(frame: .zero)
        wantsLayer = true
        label.font = NSFont.systemFont(ofSize: 14, weight: .semibold)
        label.textColor = .white
        label.lineBreakMode = .byTruncatingTail
        label.maximumNumberOfLines = 1
        label.stringValue = review.showsTab ? "Tab to \(review.action) now" : review.action
        let size = CGSize(width: min(max(55, visible.width - 8), ceil(label.intrinsicContentSize.width) + 54), height: 36)
        let origin = Self.origin(at: point, size: size, bounds: visible)
        frame = CGRect(origin: origin, size: size).insetBy(dx: -Self.border, dy: -Self.border)
        bubble.frame = bounds.insetBy(dx: Self.border, dy: Self.border)
        bubble.wantsLayer = true
        bubble.layer?.cornerRadius = size.height / 2
        bubble.layer?.backgroundColor = NSColor(white: 0.10, alpha: 0.94).cgColor
        bubble.layer?.shadowColor = NSColor.black.cgColor
        bubble.layer?.shadowOpacity = 0.20
        bubble.layer?.shadowOffset = CGSize(width: 0, height: -2)
        bubble.layer?.shadowRadius = 6
        addSubview(bubble)
        label.frame = NSRect(x: 40, y: 9, width: max(1, size.width - 50), height: 19)
        bubble.addSubview(label)
        bubble.addSubview(arc)
        setAccessibilityIdentifier("skydive.click-review")
        setAccessibilityLabel(label.stringValue)
    }
    required init?(coder: NSCoder) { nil }

    override func viewDidMoveToWindow() {
        super.viewDidMoveToWindow()
        if window == nil { ticker?.invalidate(); ticker = nil }
    }

    func start() {
        guard !NSWorkspace.shared.accessibilityDisplayShouldReduceMotion else { return }
        let started = CACurrentMediaTime()
        let timer = Timer(timeInterval: 1.0 / 30, repeats: true) { [weak self] timer in
            guard let self, self.window != nil else { timer.invalidate(); return }
            self.arc.progress = max(0, 1 - (CACurrentMediaTime() - started) / self.review.duration)
            if self.arc.progress == 0 { timer.invalidate() }
        }
        ticker = timer
        RunLoop.main.add(timer, forMode: .common)
        let fade = CABasicAnimation(keyPath: "opacity")
        fade.fromValue = 0
        fade.toValue = 1
        fade.duration = min(review.duration, 0.16)
        fade.timingFunction = CAMediaTimingFunction(name: .easeOut)
        layer?.add(fade, forKey: "appear")
    }
}
