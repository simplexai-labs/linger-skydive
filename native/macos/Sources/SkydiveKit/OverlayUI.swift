import AppKit
import Carbon
import Foundation
import QuartzCore

public enum VirtualComposerAction: Equatable, Sendable {
    case updated(String)
    case submit(String)
    case close
    case copy(String)
    case cut(String)
    case ignored
}

/// Pure text buffer for Reverse Virtual Focus Routing so physical keystrokes
/// swallowed by `CGEventTap` can edit and submit the overlay composer without
/// ever making `OverlayPanel` the OS key window.
public struct VirtualComposerBuffer: Equatable, Sendable {
    public private(set) var text: String
    public private(set) var allSelected: Bool

    public init(text: String = "") {
        self.text = text
        self.allSelected = false
    }

    public mutating func setText(_ value: String) {
        text = value
        allSelected = false
    }

    public mutating func clear() {
        text = ""
        allSelected = false
    }

    public mutating func handleKey(
        keyCode: CGKeyCode,
        characters: String?,
        flags: CGEventFlags,
        clipboardText: String? = nil
    ) -> VirtualComposerAction {
        let hasCmd = flags.contains(.maskCommand)
        let hasCtrl = flags.contains(.maskControl)

        if keyCode == CGKeyCode(kVK_Escape) {
            allSelected = false
            return .close
        }
        if keyCode == CGKeyCode(kVK_Return) || keyCode == CGKeyCode(kVK_ANSI_KeypadEnter) {
            let trimmed = text.trimmingCharacters(in: .whitespacesAndNewlines)
            if trimmed.isEmpty {
                allSelected = false
                return .ignored
            }
            text = ""
            allSelected = false
            return .submit(trimmed)
        }
        if keyCode == CGKeyCode(kVK_Delete) || keyCode == CGKeyCode(kVK_ForwardDelete) {
            if allSelected {
                text = ""
                allSelected = false
            } else if !text.isEmpty {
                text.removeLast()
            }
            return .updated(text)
        }

        if hasCmd && !hasCtrl {
            let lower = characters?.lowercased()
            if keyCode == CGKeyCode(kVK_ANSI_A) || lower == "a" {
                allSelected = !text.isEmpty
                return .updated(text)
            }
            if keyCode == CGKeyCode(kVK_ANSI_C) || lower == "c" {
                return .copy(text)
            }
            if keyCode == CGKeyCode(kVK_ANSI_X) || lower == "x" {
                let prev = text
                text = ""
                allSelected = false
                return .cut(prev)
            }
            if keyCode == CGKeyCode(kVK_ANSI_V) || lower == "v" {
                let pasted = (clipboardText ?? "")
                    .replacingOccurrences(of: "\r\n", with: " ")
                    .replacingOccurrences(of: "\n", with: " ")
                    .replacingOccurrences(of: "\r", with: " ")
                if allSelected {
                    text = pasted
                    allSelected = false
                } else {
                    text.append(pasted)
                }
                return .updated(text)
            }
            return .ignored
        }

        guard !hasCtrl, let chars = characters, !chars.isEmpty else {
            return .ignored
        }
        let printable = chars.unicodeScalars.filter { $0.value >= 0x20 && $0.value != 0x7F }
        guard !printable.isEmpty else {
            return .ignored
        }
        let clean = String(String.UnicodeScalarView(printable))
        if allSelected {
            text = clean
            allSelected = false
        } else {
            text.append(clean)
        }
        return .updated(text)
    }
}

/// Pure reducer driving progressive word/token text reveal and seamless
/// prefix-streaming updates on the external Reply Platter.
public struct StreamingReplyRevealState: Equatable, Sendable {
    public enum UpdateAction: Equatable, Sendable {
        case clear
        case unchanged
        case start(displayed: String, hasMore: Bool)
        case extend(displayed: String, hasMore: Bool)
    }

    public struct StepResult: Equatable, Sendable {
        public let displayed: String
        public let newlyRevealedUTF16Range: NSRange?
        public let finished: Bool
    }

    public private(set) var targetText: String = ""
    public private(set) var revealedUTF16Count: Int = 0
    public private(set) var isError: Bool = false

    public init() {}

    public var hasMoreToReveal: Bool {
        !targetText.isEmpty && revealedUTF16Count < (targetText as NSString).length
    }

    public var displayedText: String {
        let ns = targetText as NSString
        let clamped = max(0, min(ns.length, revealedUTF16Count))
        return ns.substring(to: clamped)
    }

    public mutating func reset() {
        targetText = ""
        revealedUTF16Count = 0
        isError = false
    }

    /// Updates the target reply text.
    /// - True prefix extensions (`newText.hasPrefix(targetText)`) extend smoothly
    ///   without resetting `revealedUTF16Count` or restarting the reveal animation.
    /// - Fresh replies start with the first word/token revealed immediately (zero blank frame).
    public mutating func updateTarget(_ rawText: String, isError: Bool) -> UpdateAction {
        let trimmed = rawText.trimmingCharacters(in: .whitespacesAndNewlines)
        guard !trimmed.isEmpty else {
            reset()
            return .clear
        }
        if trimmed == targetText && self.isError == isError {
            return .unchanged
        }
        if !targetText.isEmpty && self.isError == isError && trimmed.hasPrefix(targetText) {
            targetText = trimmed
            if revealedUTF16Count == 0 {
                revealedUTF16Count = Self.nextChunkEnd(from: 0, in: trimmed)
            }
            return .extend(displayed: displayedText, hasMore: hasMoreToReveal)
        }
        targetText = trimmed
        self.isError = isError
        revealedUTF16Count = Self.nextChunkEnd(from: 0, in: trimmed)
        return .start(displayed: displayedText, hasMore: hasMoreToReveal)
    }

    /// Advances the reveal by one word/token chunk (~20ms cadence), returning the
    /// UTF-16 range of the newly revealed suffix so the platter can feather-fade it in.
    public mutating func advanceStep() -> StepResult {
        let total = (targetText as NSString).length
        guard total > 0, revealedUTF16Count < total else {
            return StepResult(displayed: displayedText, newlyRevealedUTF16Range: nil, finished: true)
        }
        let start = revealedUTF16Count
        let next = Self.nextChunkEnd(from: start, in: targetText)
        revealedUTF16Count = min(total, max(start + 1, next))
        let range = NSRange(location: start, length: max(0, revealedUTF16Count - start))
        return StepResult(
            displayed: displayedText,
            newlyRevealedUTF16Range: range.length > 0 ? range : nil,
            finished: revealedUTF16Count >= total
        )
    }

    public mutating func revealAllImmediately() -> String {
        revealedUTF16Count = (targetText as NSString).length
        return targetText
    }

    /// Adaptive chunk sizing: reveals 1 word (or 3-8 chars for unspaced scripts) per tick,
    /// scaling smoothly on longer replies so reveal completes within ~250-850ms.
    private static func nextChunkEnd(from utf16Offset: Int, in text: String) -> Int {
        let ns = text as NSString
        let total = ns.length
        guard utf16Offset < total else { return total }

        let targetStepChars = max(4, min(14, Int(ceil(Double(total) / 36.0))))
        var idx = utf16Offset
        var advanced = 0
        // Consume any leading whitespace first so the newly revealed slice starts on visible glyphs.
        while idx < total {
            let ch = ns.character(at: idx)
            if ch == 0x20 || ch == 0x09 || ch == 0x0A || ch == 0x0D {
                idx += 1
            } else {
                break
            }
        }
        // Advance through at least one word (or up to targetStepChars for unspaced scripts).
        while idx < total {
            let range = ns.rangeOfComposedCharacterSequence(at: idx)
            let ch = ns.character(at: idx)
            let isSpace = (ch == 0x20 || ch == 0x09 || ch == 0x0A || ch == 0x0D)
            if isSpace && advanced >= 1 {
                break
            }
            idx = range.location + range.length
            advanced += 1
            if advanced >= targetStepChars {
                // Finish current short word if within 4 chars of whitespace so words stay whole.
                var look = idx
                var extra = 0
                while look < total && extra < 4 {
                    let c = ns.character(at: look)
                    if c == 0x20 || c == 0x09 || c == 0x0A || c == 0x0D {
                        idx = look
                        break
                    }
                    let r = ns.rangeOfComposedCharacterSequence(at: look)
                    look = r.location + r.length
                    extra += 1
                }
                break
            }
        }
        return min(total, max(utf16Offset + 1, idx))
    }
}

/// Calm state-transition debouncer for the floating capsule HUD.
/// Enforces a minimum dwell (~130ms) on rapid transient `thinking`/`working`/`waiting`
/// flips so multi-step agent turns glide smoothly instead of strobing, while keeping
/// `idle`, `listening`, `paused`, `done`, `error`, and `Stop` transitions 0ms instant.
public struct CapsuleStateTransitionDebouncer: Equatable, Sendable {
    public struct Snapshot: Equatable, Sendable {
        public let state: BuddyState
        public let label: String
        public let detail: String?

        public init(state: BuddyState, label: String, detail: String?) {
            self.state = state
            self.label = label
            self.detail = detail
        }
    }

    public enum Decision: Equatable, Sendable {
        case applyNow(Snapshot)
        case deferApply(afterMs: Double)
    }

    public let minTransientDwellMs: Double
    public private(set) var displayed: Snapshot
    public private(set) var pending: Snapshot?
    public private(set) var lastTransientCommitMs: Double?

    public init(minTransientDwellMs: Double = 130.0) {
        self.minTransientDwellMs = max(0.0, minTransientDwellMs)
        self.displayed = Snapshot(state: .idle, label: "", detail: nil)
    }

    public static func isTransient(_ state: BuddyState) -> Bool {
        switch state {
        case .thinking, .working, .waiting:
            return true
        case .idle, .listening, .paused, .done, .error:
            return false
        }
    }

    public mutating func reset() {
        displayed = Snapshot(state: .idle, label: "", detail: nil)
        pending = nil
        lastTransientCommitMs = nil
    }

    public mutating func submit(
        state: BuddyState,
        label: String,
        detail: String?,
        nowMs: Double
    ) -> Decision {
        let next = Snapshot(state: state, label: label, detail: detail)
        // Non-transient states (Idle, Listening, Paused, Done, Error) AND entries
        // from non-transient states always commit at 0ms with zero perceived lag.
        if !Self.isTransient(state) || !Self.isTransient(displayed.state) {
            pending = nil
            displayed = next
            lastTransientCommitMs = Self.isTransient(state) ? nowMs : nil
            return .applyNow(next)
        }
        // Transient -> transient transition (e.g. Thinking <-> Working): enforce dwell.
        if let lastMs = lastTransientCommitMs {
            let elapsed = max(0.0, nowMs - lastMs)
            if elapsed < minTransientDwellMs {
                pending = next
                return .deferApply(afterMs: max(1.0, minTransientDwellMs - elapsed))
            }
        }
        pending = nil
        displayed = next
        lastTransientCommitMs = nowMs
        return .applyNow(next)
    }

    public mutating func flushPending(nowMs: Double) -> Snapshot? {
        guard let next = pending else { return nil }
        pending = nil
        displayed = next
        lastTransientCommitMs = Self.isTransient(next.state) ? nowMs : nil
        return next
    }
}

/// Physical spring animation helper matching SwiftUI's `(response, dampingFraction)` parameterization.
public enum OverlaySpringAnimation {
    public static func coefficients(response: Double, dampingFraction: Double) -> (stiffness: CGFloat, damping: CGFloat) {
        let r = max(0.05, response)
        let d = max(0.1, dampingFraction)
        let stiffness = CGFloat(pow(2.0 * Double.pi / r, 2.0))
        let damping = CGFloat(4.0 * Double.pi * d / r)
        return (stiffness, damping)
    }

    public static func make(
        keyPath: String,
        from: Any,
        to: Any,
        response: Double = 0.28,
        dampingFraction: Double = 0.82
    ) -> CASpringAnimation {
        let (stiffness, damping) = coefficients(response: response, dampingFraction: dampingFraction)
        let anim = CASpringAnimation(keyPath: keyPath)
        anim.mass = 1.0
        anim.stiffness = stiffness
        anim.damping = damping
        anim.initialVelocity = 0.0
        anim.fromValue = from
        anim.toValue = to
        anim.duration = min(0.75, anim.settlingDuration)
        anim.fillMode = .backwards
        return anim
    }
}

public enum OverlayCoordinateHelper {
    public static func cgPointToAppKitScreen(_ cgPoint: CGPoint, primaryScreenHeight: CGFloat) -> CGPoint {
        CGPoint(x: cgPoint.x, y: primaryScreenHeight - cgPoint.y)
    }

    public static func cgRectToAppKitScreen(_ cgRect: CGRect, primaryScreenHeight: CGFloat) -> CGRect {
        CGRect(
            x: cgRect.origin.x,
            y: primaryScreenHeight - (cgRect.origin.y + cgRect.size.height),
            width: cgRect.size.width,
            height: cgRect.size.height
        )
    }
}

@available(macOS 14.0, *)
public final class OverlayPanel: NSPanel {
    public var allowsKeyWindow: Bool = false

    public override var canBecomeKey: Bool { allowsKeyWindow }
    public override var canBecomeMain: Bool { false }

    /// Prevent AppKit from clamping our borderless full-screen overlay below the
    /// menu bar on notched MacBooks, eliminating 24-37pt vertical alignment drift (B3).
    public override func constrainFrameRect(_ frameRect: NSRect, to screen: NSScreen?) -> NSRect {
        frameRect
    }
}

/// Public AppKit glass backdrop helper (B3): uses native macOS 26 `NSGlassEffectView`
/// when available and falls back cleanly to `NSVisualEffectView(.hudWindow)` on
/// macOS 14-15 (zero private SPI, dual-arch `arm64`/`x86_64` clean).
@available(macOS 14.0, *)
public enum OverlayGlassHelper {
    public static func makeLiquidGlassBackdrop(
        frame: NSRect,
        cornerRadius: CGFloat,
        showBorder: Bool = true
    ) -> NSView {
        #if canImport(AppKit, _version: 2600)
        if #available(macOS 26.0, *) {
            let glass = NSGlassEffectView(frame: frame)
            glass.autoresizingMask = [.width, .height]
            glass.cornerRadius = cornerRadius
            glass.wantsLayer = true
            glass.layer?.cornerRadius = cornerRadius
            glass.layer?.masksToBounds = true
            if showBorder {
                glass.layer?.borderWidth = 1.0
                glass.layer?.borderColor = NSColor.white.withAlphaComponent(0.16).cgColor
            }
            return glass
        }
        #endif
        let fx = NSVisualEffectView(frame: frame)
        fx.autoresizingMask = [.width, .height]
        fx.blendingMode = .behindWindow
        fx.material = .hudWindow
        fx.state = .active
        fx.wantsLayer = true
        fx.layer?.cornerRadius = cornerRadius
        fx.layer?.masksToBounds = true
        if showBorder {
            fx.layer?.borderWidth = 1.0
            fx.layer?.borderColor = NSColor.white.withAlphaComponent(0.16).cgColor
        }
        return fx
    }
}

@available(macOS 14.0, *)
public final class AgentCursorView: NSView {
    private let cursorLayer = CAShapeLayer()
    private let rippleLayer = CAShapeLayer()
    private var trailLayers: [CAShapeLayer] = []
    private var trailPoints: [CGPoint] = []

    private var currentPos: CGPoint = CGPoint(x: 200, y: 200)
    private var startPos: CGPoint = CGPoint(x: 200, y: 200)
    private var targetPos: CGPoint = CGPoint(x: 200, y: 200)
    private var animStart: CFTimeInterval = 0
    private var animDuration: CFTimeInterval = 0
    private var timer: Timer?

    public override init(frame frameRect: NSRect) {
        super.init(frame: frameRect)
        wantsLayer = true
        layer?.masksToBounds = false

        for i in 0..<5 {
            let t = CAShapeLayer()
            let r = CGFloat(6 - i)
            t.path = CGPath(ellipseIn: CGRect(x: -r / 2, y: -r / 2, width: r, height: r), transform: nil)
            t.fillColor = NSColor.systemPurple.withAlphaComponent(0.28 - CGFloat(i) * 0.045).cgColor
            t.opacity = 0
            layer?.addSublayer(t)
            trailLayers.append(t)
        }

        rippleLayer.fillColor = NSColor.clear.cgColor
        rippleLayer.strokeColor = NSColor.systemPurple.withAlphaComponent(0.9).cgColor
        rippleLayer.lineWidth = 2.5
        rippleLayer.opacity = 0
        layer?.addSublayer(rippleLayer)

        // Angled pointer arrow shape
        let arrow = CGMutablePath()
        arrow.move(to: CGPoint(x: 0, y: 0))
        arrow.addLine(to: CGPoint(x: 0, y: -18))
        arrow.addLine(to: CGPoint(x: 5, y: -13.5))
        arrow.addLine(to: CGPoint(x: 9, y: -21))
        arrow.addLine(to: CGPoint(x: 12, y: -19.5))
        arrow.addLine(to: CGPoint(x: 8, y: -12))
        arrow.addLine(to: CGPoint(x: 14, y: -12))
        arrow.closeSubpath()

        cursorLayer.path = arrow
        cursorLayer.fillColor = NSColor.systemPurple.cgColor
        cursorLayer.strokeColor = NSColor.white.cgColor
        cursorLayer.lineWidth = 1.4
        cursorLayer.shadowColor = NSColor.black.cgColor
        cursorLayer.shadowOpacity = 0.35
        cursorLayer.shadowOffset = CGSize(width: 0, height: -1)
        cursorLayer.shadowRadius = 3
        cursorLayer.opacity = 0
        layer?.addSublayer(cursorLayer)
    }

    public required init?(coder: NSCoder) { nil }

    public func move(to viewPoint: CGPoint, duration: TimeInterval) {
        let reduceMotion = NSWorkspace.shared.accessibilityDisplayShouldReduceMotion
        if reduceMotion || duration <= 0.01 {
            timer?.invalidate()
            timer = nil
            currentPos = viewPoint
            targetPos = viewPoint
            CATransaction.begin()
            CATransaction.setDisableActions(true)
            cursorLayer.position = viewPoint
            cursorLayer.opacity = 1
            for t in trailLayers { t.opacity = 0 }
            CATransaction.commit()
            return
        }

        startPos = currentPos
        targetPos = viewPoint
        animStart = CACurrentMediaTime()
        animDuration = max(0.08, duration)
        cursorLayer.opacity = 1

        if timer == nil {
            timer = Timer.scheduledTimer(withTimeInterval: 1.0 / 60.0, repeats: true) { [weak self] _ in
                self?.tick()
            }
        }
    }

    public func showClickRipple(at viewPoint: CGPoint) {
        currentPos = viewPoint
        CATransaction.begin()
        CATransaction.setDisableActions(true)
        cursorLayer.position = viewPoint
        cursorLayer.opacity = 1
        rippleLayer.position = viewPoint
        rippleLayer.bounds = CGRect(x: -24, y: -24, width: 48, height: 48)
        rippleLayer.path = CGPath(ellipseIn: CGRect(x: -20, y: -20, width: 40, height: 40), transform: nil)
        rippleLayer.opacity = 1
        CATransaction.commit()

        let scale = CABasicAnimation(keyPath: "transform.scale")
        scale.fromValue = 0.25
        scale.toValue = 1.45
        scale.duration = 0.6

        let fade = CABasicAnimation(keyPath: "opacity")
        fade.fromValue = 0.95
        fade.toValue = 0.0
        fade.duration = 0.6

        let group = CAAnimationGroup()
        group.animations = [scale, fade]
        group.duration = 0.6
        group.isRemovedOnCompletion = true
        rippleLayer.removeAllAnimations()
        rippleLayer.add(group, forKey: "skydiveClickRipple")
        rippleLayer.opacity = 0
    }

    public func hideCursor() {
        timer?.invalidate()
        timer = nil
        trailPoints.removeAll()
        CATransaction.begin()
        CATransaction.setDisableActions(true)
        cursorLayer.opacity = 0
        for t in trailLayers { t.opacity = 0 }
        CATransaction.commit()
    }

    private func tick() {
        let now = CACurrentMediaTime()
        let rawT = min(1.0, max(0.0, (now - animStart) / animDuration))
        // Smooth ease-in-out with gentle arc
        let eased = rawT < 0.5
            ? 4 * rawT * rawT * rawT
            : 1 - pow(-2 * rawT + 2, 3) / 2
        let arcOffset = sin(rawT * .pi) * min(24.0, hypot(targetPos.x - startPos.x, targetPos.y - startPos.y) * 0.12)
        let nx = startPos.x + (targetPos.x - startPos.x) * eased
        let ny = startPos.y + (targetPos.y - startPos.y) * eased + arcOffset
        currentPos = CGPoint(x: nx, y: ny)

        trailPoints.insert(currentPos, at: 0)
        if trailPoints.count > trailLayers.count {
            trailPoints.removeLast()
        }

        CATransaction.begin()
        CATransaction.setDisableActions(true)
        cursorLayer.position = currentPos
        for (idx, layer) in trailLayers.enumerated() {
            if idx < trailPoints.count && rawT < 1.0 {
                layer.position = trailPoints[idx]
                layer.opacity = 1
            } else {
                layer.opacity = 0
            }
        }
        CATransaction.commit()

        if rawT >= 1.0 {
            timer?.invalidate()
            timer = nil
        }
    }
}

@available(macOS 14.0, *)
public final class InkLayerView: NSView {
    private struct ActiveAnnotation {
        let id: UUID
        let container: CALayer
    }

    private struct StreamingAnnotation {
        let container: CALayer
        let shapeLayer: CAShapeLayer
        let textLayer: CATextLayer
        var points: [CGPoint]
        var text: String
    }

    private var active: [ActiveAnnotation] = []
    private var streaming: [String: StreamingAnnotation] = [:]

    public override init(frame frameRect: NSRect) {
        super.init(frame: frameRect)
        wantsLayer = true
        layer?.masksToBounds = false
    }

    public required init?(coder: NSCoder) { nil }

    public func addAnnotation(payload: InkDrawPayload, viewRect: CGRect, endPoint: CGPoint?, clipRect: CGRect?) {
        let id = UUID()
        let container = CALayer()
        container.frame = bounds
        if let clipRect {
            let mask = CAShapeLayer()
            mask.path = CGPath(rect: clipRect, transform: nil)
            container.mask = mask
        }

        let strokeColor = parseHexColor(payload.color) ?? NSColor.systemPurple
        let shapeLayer = CAShapeLayer()
        shapeLayer.strokeColor = strokeColor.cgColor
        shapeLayer.lineWidth = 3.0
        shapeLayer.lineCap = .round
        shapeLayer.lineJoin = .round

        switch payload.shape.lowercased() {
        case "highlight":
            shapeLayer.fillColor = strokeColor.withAlphaComponent(0.20).cgColor
            shapeLayer.path = CGPath(roundedRect: viewRect, cornerWidth: 6, cornerHeight: 6, transform: nil)
        case "rect":
            shapeLayer.fillColor = NSColor.clear.cgColor
            shapeLayer.path = CGPath(roundedRect: viewRect, cornerWidth: 6, cornerHeight: 6, transform: nil)
        case "arrow":
            let start = CGPoint(x: viewRect.origin.x, y: viewRect.origin.y + viewRect.height)
            let end = endPoint ?? CGPoint(x: viewRect.maxX, y: viewRect.minY)
            shapeLayer.fillColor = NSColor.clear.cgColor
            shapeLayer.path = makeArrowPath(from: start, to: end)
        case "step":
            let badgeRect = CGRect(x: viewRect.midX - 14, y: viewRect.midY - 14, width: 28, height: 28)
            shapeLayer.fillColor = strokeColor.withAlphaComponent(0.92).cgColor
            shapeLayer.path = CGPath(ellipseIn: badgeRect, transform: nil)
        case "answer":
            let cardW = min(420, max(200, bounds.width * 0.35))
            let cardH: CGFloat = 96
            let cardRect = CGRect(x: (bounds.width - cardW) / 2, y: bounds.height - cardH - 72, width: cardW, height: cardH)
            shapeLayer.fillColor = NSColor.windowBackgroundColor.withAlphaComponent(0.92).cgColor
            shapeLayer.path = CGPath(roundedRect: cardRect, cornerWidth: 12, cornerHeight: 12, transform: nil)
        default: // circle / label / point
            shapeLayer.fillColor = strokeColor.withAlphaComponent(0.10).cgColor
            shapeLayer.path = CGPath(ellipseIn: viewRect, transform: nil)
        }

        container.addSublayer(shapeLayer)

        if let text = payload.text, !text.isEmpty {
            let textLayer = CATextLayer()
            textLayer.string = text
            textLayer.fontSize = 12
            textLayer.contentsScale = NSScreen.main?.backingScaleFactor ?? 2.0
            textLayer.foregroundColor = NSColor.white.cgColor
            textLayer.backgroundColor = strokeColor.withAlphaComponent(0.92).cgColor
            textLayer.cornerRadius = 6
            textLayer.alignmentMode = .center
            let labelW = min(280, max(64, CGFloat(text.count) * 7.5 + 16))
            let lx = max(8, min(bounds.width - labelW - 8, viewRect.midX - labelW / 2))
            let ly = max(8, min(bounds.height - 28, viewRect.maxY + 6))
            textLayer.frame = CGRect(x: lx, y: ly, width: labelW, height: 22)
            container.addSublayer(textLayer)
        }

        layer?.addSublayer(container)
        active.append(ActiveAnnotation(id: id, container: container))

        let ttl = max(0.3, Double(payload.ttlMs) / 1000.0)
        DispatchQueue.main.asyncAfter(deadline: .now() + ttl) { [weak self] in
            self?.removeAnnotation(id: id)
        }
    }

    public func clearAll() {
        for item in active {
            item.container.removeFromSuperlayer()
        }
        active.removeAll()
        clearPreviews()
    }

    fileprivate func clearPreviews() {
        for item in streaming.values {
            item.container.removeFromSuperlayer()
        }
        streaming.removeAll()
    }

    public func upsertStreamingAnnotation(
        commandId: String,
        commandType: String,
        append: String?,
        viewPoints: [CGPoint]?
    ) {
        var entry = streaming[commandId]
        if entry == nil {
            let container = CALayer()
            container.frame = bounds
            let shape = CAShapeLayer()
            shape.strokeColor = NSColor.systemPurple.cgColor
            shape.fillColor = NSColor.clear.cgColor
            shape.lineWidth = 3.0
            shape.lineCap = .round
            shape.lineJoin = .round
            container.addSublayer(shape)

            let textLayer = CATextLayer()
            textLayer.fontSize = 12
            textLayer.contentsScale = NSScreen.main?.backingScaleFactor ?? 2.0
            textLayer.foregroundColor = NSColor.white.cgColor
            textLayer.backgroundColor = NSColor.systemPurple.withAlphaComponent(0.92).cgColor
            textLayer.cornerRadius = 6
            textLayer.alignmentMode = .center
            textLayer.isHidden = true
            container.addSublayer(textLayer)

            layer?.addSublayer(container)
            entry = StreamingAnnotation(
                container: container,
                shapeLayer: shape,
                textLayer: textLayer,
                points: [],
                text: ""
            )
        }
        guard var current = entry else { return }

        if let pts = viewPoints, !pts.isEmpty {
            current.points.append(contentsOf: pts)
            let path = CGMutablePath()
            if current.points.count == 1 {
                let p = current.points[0]
                path.addEllipse(in: CGRect(x: p.x - 14, y: p.y - 14, width: 28, height: 28))
            } else {
                path.move(to: current.points[0])
                for p in current.points.dropFirst() {
                    path.addLine(to: p)
                }
            }
            current.shapeLayer.path = path
        }

        if let delta = append, !delta.isEmpty {
            current.text.append(delta)
            current.textLayer.string = current.text
            current.textLayer.isHidden = false
            let anchor = current.points.last ?? CGPoint(x: bounds.midX, y: bounds.midY)
            let labelW = min(300, max(72, CGFloat(current.text.count) * 7.5 + 16))
            let lx = max(8, min(bounds.width - labelW - 8, anchor.x - labelW / 2))
            let ly = max(8, min(bounds.height - 28, anchor.y + 10))
            current.textLayer.frame = CGRect(x: lx, y: ly, width: labelW, height: 22)
        } else if commandType == "label" && !current.text.isEmpty {
            current.textLayer.isHidden = false
        }

        streaming[commandId] = current
    }

    public func cancelStreamingAnnotation(commandId: String) {
        if let entry = streaming.removeValue(forKey: commandId) {
            entry.container.removeFromSuperlayer()
        }
    }

    public func finalizeStreamingAnnotation(commandId: String, ttlSeconds: TimeInterval = 3.5) {
        guard let entry = streaming.removeValue(forKey: commandId) else { return }
        let id = UUID()
        active.append(ActiveAnnotation(id: id, container: entry.container))
        DispatchQueue.main.asyncAfter(deadline: .now() + max(0.3, ttlSeconds)) { [weak self] in
            self?.removeAnnotation(id: id)
        }
    }

    private func removeAnnotation(id: UUID) {
        if let idx = active.firstIndex(where: { $0.id == id }) {
            active[idx].container.removeFromSuperlayer()
            active.remove(at: idx)
        }
    }

    private func makeArrowPath(from start: CGPoint, to end: CGPoint) -> CGPath {
        let path = CGMutablePath()
        path.move(to: start)
        path.addLine(to: end)
        let angle = atan2(end.y - start.y, end.x - start.x)
        let headLen: CGFloat = 14
        let spread: CGFloat = .pi / 6
        let p1 = CGPoint(x: end.x - headLen * cos(angle - spread), y: end.y - headLen * sin(angle - spread))
        let p2 = CGPoint(x: end.x - headLen * cos(angle + spread), y: end.y - headLen * sin(angle + spread))
        path.move(to: end)
        path.addLine(to: p1)
        path.move(to: end)
        path.addLine(to: p2)
        return path
    }

    private func parseHexColor(_ hex: String?) -> NSColor? {
        guard var s = hex?.trimmingCharacters(in: .whitespacesAndNewlines), !s.isEmpty else {
            return nil
        }
        if s.hasPrefix("#") { s.removeFirst() }
        guard s.count == 6, let val = UInt32(s, radix: 16) else { return nil }
        let r = CGFloat((val >> 16) & 0xFF) / 255.0
        let g = CGFloat((val >> 8) & 0xFF) / 255.0
        let b = CGFloat(val & 0xFF) / 255.0
        return NSColor(srgbRed: r, green: g, blue: b, alpha: 1.0)
    }
}

@available(macOS 14.0, *)
private final class DraggableCapsuleView: NSView {
    var onDragBegan: ((CGPoint) -> Void)?
    var onDragMoved: ((CGPoint) -> Void)?
    var onDragEnded: ((CGPoint, Bool) -> Void)?
    var isInteractiveSubview: ((NSView) -> Bool)?

    private var dragStartScreen: CGPoint?
    private var didDrag = false

    override func acceptsFirstMouse(for event: NSEvent?) -> Bool {
        true
    }

    override func hitTest(_ point: NSPoint) -> NSView? {
        guard bounds.contains(point) else { return nil }
        if let hit = super.hitTest(point), hit !== self {
            var cursor: NSView? = hit
            while let view = cursor, view !== self {
                if isInteractiveSubview?(view) == true {
                    return hit
                }
                cursor = view.superview
            }
        }
        return self
    }

    override func mouseDown(with event: NSEvent) {
        let pt = NSEvent.mouseLocation
        dragStartScreen = pt
        didDrag = false
        onDragBegan?(pt)
    }

    override func mouseDragged(with event: NSEvent) {
        guard let start = dragStartScreen else { return }
        let current = NSEvent.mouseLocation
        if !didDrag && OverlayWindowController.isDragDistance(start: start, current: current) {
            didDrag = true
        }
        if didDrag {
            onDragMoved?(current)
        }
    }

    override func mouseUp(with event: NSEvent) {
        let current = NSEvent.mouseLocation
        let dragged = didDrag
        dragStartScreen = nil
        didDrag = false
        onDragEnded?(current, dragged)
    }
}

@available(macOS 14.0, *)
public final class OverlayWindowController: NSObject, NSTextFieldDelegate, OverlayCommandVisuals {
    public var onSubmitText: ((String) -> Void)?
    public var onToggleMic: (() -> Void)?
    public var onToggleMode: (() -> Void)?
    public var onOpenSettings: (() -> Void)?
    public var onStop: (() -> Void)?
    public var onConfirmResponse: ((String, Bool) -> Void)?
    public var onSpeakText: ((String) -> Void)?
    public var onComposerCaptureStateChanged: ((Bool) -> Void)?
    public var onRequestDismissCapsule: (() -> Void)?
    public var canUseVirtualComposerInput: (() -> Bool)?

    private var panel: OverlayPanel?
    private var rootView: NSView?
    private var cursorView: AgentCursorView?
    private var inkView: InkLayerView?

    // Unified Minimal Floating Capsule HUD
    private var capsuleShadowView: NSView?
    private var capsuleView: DraggableCapsuleView?
    private var dotContainerView: NSView?
    private var statusDot: NSView?
    private var audioRingLayer: CAShapeLayer?
    private var activityDotsView: NSView?
    private var activityDotLayers: [CALayer] = []
    private var stateLabel: NSTextField?
    private var composerField: NSTextField?
    private var sendButton: NSButton?
    private var micButton: NSButton?
    private var stopButton: NSButton?
    private var isComposerOpen = false
    private var isComposerVirtualMode = false
    private var virtualComposerBuffer = VirtualComposerBuffer()
    private var lastRawLabel: String = ""
    private var lastRawDetail: String?
    private var customCapsuleScreenOrigin: CGPoint?
    private var customCapsuleAnchorMidX: CGFloat?
    private var dragStartCapsuleScreenOrigin: CGPoint?
    private var dragStartMouseScreenPoint: CGPoint?
    private var isDraggingCapsule = false

    // Confirm Pill
    private var confirmShadowView: NSView?
    private var confirmView: NSVisualEffectView?
    private var confirmTitleLabel: NSTextField?
    private var confirmCountdownLabel: NSTextField?
    private var activeConfirmId: String?
    private var confirmRemainingSeconds: Int = 0
    private var confirmTimer: Timer?
    private var isConfirmHovered = false

    // Floating Reply Bubble (rendered OUTSIDE the capsule, Codex-style)
    private var replyShadowView: NSView?
    private var replyBubbleView: NSView?
    private var replyLabel: NSTextField?
    private var replyHideWorkItem: DispatchWorkItem?
    private var replyRevealTimer: Timer?
    private var replyRevealState = StreamingReplyRevealState()
    private var replyIsPresented = false
    private var currentReplyText: String?

    private let overlayRectsLock = NSLock()
    private var cachedVisibleOverlayRects: [CGRect] = []
    private var cachedCapsuleCGRect: CGRect?
    private var workspaceActivateObserver: NSObjectProtocol?
    private var panelResignKeyObserver: NSObjectProtocol?
    private var screenParamsObserver: NSObjectProtocol?

    private final class SecondaryScreenCanvas {
        let displayID: CGDirectDisplayID
        let panel: OverlayPanel
        let rootView: NSView
        let inkView: InkLayerView
        let cursorView: AgentCursorView

        init(displayID: CGDirectDisplayID, frame: NSRect, sharingType: NSWindow.SharingType) {
            self.displayID = displayID
            let p = OverlayPanel(
                contentRect: frame,
                styleMask: [.borderless, .nonactivatingPanel],
                backing: .buffered,
                defer: false
            )
            p.level = .screenSaver
            p.becomesKeyOnlyIfNeeded = false
            p.allowsKeyWindow = false
            p.hidesOnDeactivate = false
            p.collectionBehavior = [.canJoinAllSpaces, .fullScreenAuxiliary, .transient, .ignoresCycle]
            p.sharingType = sharingType
            p.isOpaque = false
            p.backgroundColor = .clear
            p.hasShadow = false
            p.ignoresMouseEvents = true

            let root = NSView(frame: NSRect(origin: .zero, size: frame.size))
            root.autoresizingMask = [.width, .height]
            let ink = InkLayerView(frame: root.bounds)
            ink.autoresizingMask = [.width, .height]
            let cursor = AgentCursorView(frame: root.bounds)
            cursor.autoresizingMask = [.width, .height]
            root.addSubview(ink)
            root.addSubview(cursor)
            p.contentView = root

            self.panel = p
            self.rootView = root
            self.inkView = ink
            self.cursorView = cursor
        }
    }

    private var secondaryCanvases: [CGDirectDisplayID: SecondaryScreenCanvas] = [:]

    // Calm state-transition debouncer + animation/hover/speaking state
    private var stateDebouncer = CapsuleStateTransitionDebouncer(minTransientDwellMs: 130.0)
    private var pendingStateWorkItem: DispatchWorkItem?
    private var visibilityGeneration: UInt64 = 0
    private var isCapsuleHovered = false
    private var isSpeaking = false
    private var smoothedAudioLevel: CGFloat = 0.0

    // Shared control status banner
    private var bannerView: NSVisualEffectView?
    private var bannerLabel: NSTextField?
    private var bannerHideWorkItem: DispatchWorkItem?

    private var globalMouseMonitor: Any?
    private var localMouseMonitor: Any?
    private var currentState: BuddyState = .idle
    private var currentMode: SkydiveMode = .dryRun
    private var currentAnchor: SkydiveAnchor?
    private var isVisible = false
    // Keep the displaced position through pause and completion. The user may be
    // reaching for Stop or taking over at the last target.
    private var capsuleAvoidanceY: CGFloat?
    private var isMicActive = false
    private let allowDemoCapture: Bool

    public static let capsuleHeight: CGFloat = 42.0
    public static let compactIdleWidth: CGFloat = 220.0
    public static let compactActiveWidth: CGFloat = 264.0
    public static let expandedComposerWidth: CGFloat = 396.0
    public static let showsModeChip: Bool = false
    public static let dragThresholdPt: CGFloat = 3.5

    public static func resolveSharingType(allowDemoCapture: Bool) -> NSWindow.SharingType {
        allowDemoCapture ? .readOnly : .none
    }

    /// Distinguishes a capsule drag gesture from a tap-to-open click.
    public static func isDragDistance(
        start: CGPoint,
        current: CGPoint,
        threshold: CGFloat = dragThresholdPt
    ) -> Bool {
        hypot(current.x - start.x, current.y - start.y) > threshold
    }

    /// Clamps a capsule origin so the entire floating pill remains inside the
    /// visible desktop frame with consistent edge padding.
    public static func clampedCapsuleOrigin(
        origin: CGPoint,
        capsuleSize: CGSize,
        visibleBounds: CGRect,
        margin: CGFloat = 16.0
    ) -> CGPoint {
        let minX = visibleBounds.minX + margin
        let maxX = max(minX, visibleBounds.maxX - capsuleSize.width - margin)
        let minY = visibleBounds.minY + margin
        let maxY = max(minY, visibleBounds.maxY - capsuleSize.height - margin)
        return CGPoint(
            x: max(minX, min(maxX, origin.x)),
            y: max(minY, min(maxY, origin.y))
        )
    }

    /// Computes the next clamped capsule origin during a mouse drag.
    public static func draggedCapsuleOrigin(
        startOrigin: CGPoint,
        dragStart: CGPoint,
        currentPoint: CGPoint,
        capsuleSize: CGSize,
        visibleBounds: CGRect,
        margin: CGFloat = 16.0
    ) -> CGPoint {
        let raw = CGPoint(
            x: startOrigin.x + (currentPoint.x - dragStart.x),
            y: startOrigin.y + (currentPoint.y - dragStart.y)
        )
        return clampedCapsuleOrigin(
            origin: raw,
            capsuleSize: capsuleSize,
            visibleBounds: visibleBounds,
            margin: margin
        )
    }

    /// Stop icon is shown ONLY while an operation or mic turn is active/paused;
    /// hidden completely when idle, done, or error.
    public static func shouldShowStopButton(for state: BuddyState) -> Bool {
        switch state {
        case .listening, .thinking, .working, .waiting, .paused:
            return true
        case .idle, .done, .error:
            return false
        }
    }

    public static func capsuleWidth(isComposerOpen: Bool, state: BuddyState) -> CGFloat {
        if isComposerOpen {
            return expandedComposerWidth
        }
        return shouldShowStopButton(for: state) ? compactActiveWidth : compactIdleWidth
    }

    /// Computes a clamped panel-local origin for the Confirm Pill so it never clips
    /// past horizontal screen edges (e.g. lower-left sidebar anchor) and flips below
    /// the capsule when anchored near the top edge of the screen.
    public static func clampedConfirmOrigin(
        capsuleFrame: CGRect,
        confirmSize: CGSize,
        visibleBounds: CGRect,
        margin: CGFloat = 16.0,
        gap: CGFloat = 10.0
    ) -> CGPoint {
        let minX = visibleBounds.minX + margin
        let maxX = max(minX, visibleBounds.maxX - confirmSize.width - margin)
        let centeredX = capsuleFrame.midX - confirmSize.width / 2.0
        let clampedX = max(minX, min(maxX, centeredX))

        let minY = visibleBounds.minY + margin
        let maxY = max(minY, visibleBounds.maxY - confirmSize.height - margin)
        let aboveY = capsuleFrame.maxY + gap
        let chosenY: CGFloat
        if aboveY + confirmSize.height <= visibleBounds.maxY - margin {
            chosenY = aboveY
        } else {
            chosenY = capsuleFrame.minY - confirmSize.height - gap
        }
        let clampedY = max(minY, min(maxY, chosenY))
        return CGPoint(x: clampedX, y: clampedY)
    }

    public static func shouldShowSendButton(composerOpen: Bool, text: String) -> Bool {
        composerOpen && !text.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty
    }

    public static func modeChipTitle(for mode: SkydiveMode) -> String {
        switch mode {
        case .drive: return "Drive"
        case .guide: return "Guide"
        case .background: return "BG"
        case .dryRun: return "Dry-run"
        }
    }

    /// Computes a clamped panel-local origin for the external Reply Bubble so it sits
    /// cleanly OUTSIDE the capsule (above by default with `gap` spacing, flipping below
    /// near the top screen edge, clamped horizontally inside `visibleBounds`).
    public static func clampedReplyOrigin(
        capsuleFrame: CGRect,
        replySize: CGSize,
        visibleBounds: CGRect,
        margin: CGFloat = 16.0,
        gap: CGFloat = 10.0
    ) -> CGPoint {
        clampedConfirmOrigin(
            capsuleFrame: capsuleFrame,
            confirmSize: replySize,
            visibleBounds: visibleBounds,
            margin: margin,
            gap: gap
        )
    }

    /// Computes a clean multi-line size for the external solid-black Codex-style Reply Bubble.
    public static func replyBubbleSize(
        for text: String,
        maxWidth: CGFloat = 396.0,
        minWidth: CGFloat = 140.0,
        maxHeight: CGFloat = 240.0
    ) -> CGSize {
        let horizontalPad: CGFloat = 18.0
        let verticalPad: CGFloat = 13.0
        let clean = text.trimmingCharacters(in: .whitespacesAndNewlines)
        guard !clean.isEmpty else {
            return CGSize(width: minWidth, height: 42.0)
        }
        let font = NSFont.systemFont(ofSize: 14.5, weight: .regular)
        let innerMaxWidth = max(80.0, maxWidth - horizontalPad * 2.0)
        let bounding = (clean as NSString).boundingRect(
            with: NSSize(width: innerMaxWidth, height: maxHeight - verticalPad * 2.0),
            options: [.usesLineFragmentOrigin, .usesFontLeading],
            attributes: [.font: font]
        )
        let width = max(minWidth, min(maxWidth, ceil(bounding.width) + horizontalPad * 2.0 + 4.0))
        let height = max(42.0, min(maxHeight, ceil(bounding.height) + verticalPad * 2.0 + 2.0))
        return CGSize(width: width, height: height)
    }

    /// Extracts an external model reply sentence when a terminal status carries
    /// conversational text (`done`/`error`), keeping user speech/input out of the HUD.
    public static func externalReplyText(
        for state: BuddyState,
        label: String,
        detail: String?
    ) -> String? {
        let cleanLabel = label.trimmingCharacters(in: .whitespacesAndNewlines)
        let cleanDetail = detail?.trimmingCharacters(in: .whitespacesAndNewlines) ?? ""
        let genericStatuses: Set<String> = [
            "", "idle", "done", "ready", "error", "working", "working…", "thinking", "thinking…",
            "planning", "executing",
            "listening", "listening…", "listening...", "waiting", "waiting…", "paused", "stopped",
            "skydive ready", "ask skydive…", "talk or type", "checking safety...", "stopped (esc × 2)",
        ]
        let lowerLabel = cleanLabel.lowercased()
        let labelIsGeneric = genericStatuses.contains(lowerLabel) || lowerLabel.hasPrefix("planning (")

        switch state {
        case .done, .error:
            if !labelIsGeneric && !cleanDetail.isEmpty && cleanDetail != cleanLabel {
                return "\(cleanLabel)\n\(cleanDetail)"
            }
            if !labelIsGeneric {
                return cleanLabel
            }
            return cleanDetail.isEmpty ? nil : cleanDetail
        case .listening, .idle:
            // Never display user speech transcripts or idle placeholders in the reply bubble.
            return nil
        case .working, .thinking, .waiting, .paused:
            if !labelIsGeneric && (cleanLabel.count > 26 || cleanLabel.contains("\n")) {
                return cleanLabel
            }
            return nil
        }
    }

    public static func compactStatusDisplay(
        for state: BuddyState,
        label: String,
        detail: String?
    ) -> (text: String, isPlaceholder: Bool) {
        if state == .idle {
            return ("Talk or type", true)
        }
        let cleanLabel = label.trimmingCharacters(in: .whitespacesAndNewlines)
        let cleanDetail = detail?.trimmingCharacters(in: .whitespacesAndNewlines) ?? ""
        let hasExternal = externalReplyText(for: state, label: label, detail: detail) != nil
        let genericActive: Set<String> = [
            "", "ready", "working", "working…", "working...",
            "thinking", "thinking…", "thinking...",
            "planning", "executing",
            "waiting", "waiting…", "waiting...",
            "listening", "listening…", "listening...",
        ]
        let lowerCleanLabel = cleanLabel.lowercased()
        if state != .listening && !hasExternal && !cleanLabel.isEmpty && cleanLabel.count <= 28 && !cleanLabel.contains("\n") {
            if !genericActive.contains(lowerCleanLabel) && !lowerCleanLabel.hasPrefix("planning (") {
                return (cleanLabel, false)
            }
            if !cleanDetail.isEmpty && cleanDetail.count <= 28 && !cleanDetail.contains("\n") {
                return (cleanDetail, false)
            }
            if lowerCleanLabel.hasPrefix("planning (") || lowerCleanLabel == "planning" || lowerCleanLabel == "executing" {
                return ("Talk or type", true)
            }
            return (cleanLabel, false)
        }
        if (state == .working || state == .thinking) && !hasExternal && !cleanDetail.isEmpty && cleanDetail.count <= 28 && !cleanDetail.contains("\n") {
            return (cleanDetail, false)
        }
        switch state {
        case .listening: return ("Talk or type", true)
        case .thinking: return ("Talk or type", true)
        case .working: return ("Talk or type", true)
        case .waiting: return ("Talk or type", true)
        case .paused: return ("Paused", false)
        case .error: return ("Error", false)
        case .done: return ("Talk or type", true)
        case .idle: return ("Talk or type", true)
        }
    }

    /// Defaults to `allowDemoCapture = true` (`.readOnly`) so remote desktop tools
    /// (e.g. UU Remote, Screen Sharing) and recordings see the capsule while
    /// `ScreenCaptureManager` excludes `LingerSkydive.app` from VLM frames via `SCContentFilter`.
    public init(allowDemoCapture: Bool = true) {
        self.allowDemoCapture = allowDemoCapture
        super.init()
    }

    deinit {
        pendingStateWorkItem?.cancel()
        replyHideWorkItem?.cancel()
        replyRevealTimer?.invalidate()
        confirmTimer?.invalidate()
        bannerHideWorkItem?.cancel()
        if let g = globalMouseMonitor { NSEvent.removeMonitor(g) }
        if let l = localMouseMonitor { NSEvent.removeMonitor(l) }
        if let w = workspaceActivateObserver {
            NSWorkspace.shared.notificationCenter.removeObserver(w)
        }
        if let r = panelResignKeyObserver {
            NotificationCenter.default.removeObserver(r)
        }
        if let s = screenParamsObserver {
            NotificationCenter.default.removeObserver(s)
        }
        for canvas in secondaryCanvases.values {
            canvas.panel.orderOut(nil)
        }
        secondaryCanvases.removeAll()
    }

    public func ensureCreated() {
        DispatchQueue.main.async { [weak self] in
            self?.buildPanelIfNeeded()
        }
    }

    /// Computes the union desktop frame across all connected displays, falling back
    /// to a standard 1440x900 display frame if no screens are reported yet.
    public static func resolvedUnionFrame(screens: [CGRect]) -> CGRect {
        let union = screens.reduce(CGRect.zero) { acc, frame in
            guard frame.width > 0, frame.height > 0 else { return acc }
            return acc.isEmpty ? frame : acc.union(frame)
        }
        return union.isEmpty ? CGRect(x: 0, y: 0, width: 1440, height: 900) : union
    }

    /// Selects the single `NSScreen` frame containing `appKitPoint` (or nearest display),
    /// ensuring an `OverlayPanel` never spans a union across separate macOS Spaces.
    public static func selectDisplayFrame(containing appKitPoint: CGPoint?, screenFrames: [CGRect]) -> CGRect {
        let valid = screenFrames.filter { $0.width > 0 && $0.height > 0 }
        guard let first = valid.first else {
            return CGRect(x: 0, y: 0, width: 1440, height: 900)
        }
        guard let pt = appKitPoint else {
            return first
        }
        if let exact = valid.first(where: { $0.contains(pt) }) {
            return exact
        }
        return valid.min(by: { a, b in
            let ax = max(a.minX, min(a.maxX, pt.x)) - pt.x
            let ay = max(a.minY, min(a.maxY, pt.y)) - pt.y
            let bx = max(b.minX, min(b.maxX, pt.x)) - pt.x
            let by = max(b.minY, min(b.maxY, pt.y)) - pt.y
            return (ax * ax + ay * ay) < (bx * bx + by * by)
        }) ?? first
    }

    /// Reads `NSPasteboard.general` ONLY when `Cmd+V` is pressed (without Ctrl/Option),
    /// preventing unnecessary pasteboard probes on regular typing keystrokes.
    public static func shouldReadPasteboardForVirtualKey(keyCode: CGKeyCode, flags: CGEventFlags) -> Bool {
        flags.contains(.maskCommand) &&
            !flags.contains(.maskControl) &&
            !flags.contains(.maskAlternate) &&
            Int(keyCode) == 9 // kVK_ANSI_V
    }

    /// Blocks unprompted composer focus-stealing while a `Drive` turn is actively thinking or acting.
    public static func shouldAllowComposerFocus(
        mode: SkydiveMode,
        state: BuddyState,
        userInitiated: Bool
    ) -> Bool {
        if userInitiated { return true }
        if mode == .drive && (state == .thinking || state == .working) {
            return false
        }
        return true
    }

    public func setVisibility(
        visible: Bool,
        openComposer: Bool = false,
        anchor: SkydiveAnchor? = nil,
        userInitiated: Bool = false
    ) {
        DispatchQueue.main.async { [weak self] in
            guard let self else { return }
            self.buildPanelIfNeeded()
            if let anchor {
                self.currentAnchor = anchor
                self.capsuleAvoidanceY = nil
            }
            let wasVisible = self.isVisible
            self.visibilityGeneration &+= 1
            let gen = self.visibilityGeneration
            self.isVisible = visible
            if visible {
                self.syncPanelFrameToScreens()
                self.capsuleAvoidanceY = nil
                self.panel?.alphaValue = 1.0
                NSApp?.unhideWithoutActivation()
                self.capsuleShadowView?.isHidden = false
                self.capsuleShadowView?.alphaValue = 1.0
                if openComposer && Self.shouldAllowComposerFocus(
                    mode: self.currentMode,
                    state: self.currentState,
                    userInitiated: userInitiated
                ) {
                    self.setComposerOpen(true)
                } else {
                    self.layoutCapsuleContents(animated: false)
                }
                self.panel?.orderFrontRegardless()
                if !wasVisible {
                    self.animateCapsuleEntrance()
                }
            } else {
                self.pendingStateWorkItem?.cancel()
                self.pendingStateWorkItem = nil
                self.stateDebouncer.reset()
                self.isCapsuleHovered = false
                self.capsuleAvoidanceY = nil
                self.isDraggingCapsule = false
                self.dragStartCapsuleScreenOrigin = nil
                self.dragStartMouseScreenPoint = nil
                self.setComposerOpen(false)
                self.hideReplyBubbleImmediate()
                self.clearAllCanvasesInkAndCursor()
                self.dismissConfirmPill(sendResponse: false)
                self.stopActivityAnimations()
                self.animateCapsuleExitAndOrderOut(generation: gen)
            }
            self.refreshMousePassthrough(screenPoint: NSEvent.mouseLocation)
            self.refreshCachedOverlayRectsOnMain()
        }
    }

    private static func displayID(for screen: NSScreen) -> CGDirectDisplayID {
        (screen.deviceDescription[NSDeviceDescriptionKey("NSScreenNumber")] as? NSNumber)?.uint32Value ?? 0
    }

    private func preferredHUDAppKitAnchorPoint() -> CGPoint? {
        if let customOrigin = customCapsuleScreenOrigin {
            return CGPoint(x: customOrigin.x + Self.compactIdleWidth / 2.0, y: customOrigin.y + Self.capsuleHeight / 2.0)
        }
        if let anchor = currentAnchor, let primaryH = NSScreen.screens.first?.frame.height {
            return OverlayCoordinateHelper.cgPointToAppKitScreen(
                CGPoint(x: anchor.x, y: anchor.y),
                primaryScreenHeight: primaryH
            )
        }
        return (NSScreen.main ?? NSScreen.screens.first).map { CGPoint(x: $0.frame.midX, y: $0.frame.midY) }
    }

    private func clearAllCanvasesInkAndCursor() {
        inkView?.clearAll()
        cursorView?.hideCursor()
        for canvas in secondaryCanvases.values {
            canvas.inkView.clearAll()
            canvas.cursorView.hideCursor()
            canvas.panel.orderOut(nil)
        }
    }

    private func canvasTarget(forAppKitPoint appPt: CGPoint) -> (panel: OverlayPanel, ink: InkLayerView, cursor: AgentCursorView)? {
        if let panel, let inkView, let cursorView, panel.frame.contains(appPt) {
            return (panel, inkView, cursorView)
        }
        for canvas in secondaryCanvases.values where canvas.panel.frame.contains(appPt) {
            return (canvas.panel, canvas.inkView, canvas.cursorView)
        }
        if let panel, let inkView, let cursorView {
            return (panel, inkView, cursorView)
        }
        return nil
    }

    private func syncPanelFrameToScreens() {
        guard let panel else { return }
        let screens = NSScreen.screens
        let hudFrame = Self.selectDisplayFrame(
            containing: preferredHUDAppKitAnchorPoint(),
            screenFrames: screens.map(\.frame)
        )
        if panel.frame != hudFrame {
            panel.setFrame(hudFrame, display: false)
            rootView?.frame = NSRect(origin: .zero, size: hudFrame.size)
        }

        let sharing = Self.resolveSharingType(allowDemoCapture: allowDemoCapture)
        let hudScreen = screens.first(where: { $0.frame == hudFrame })
        let hudDisplayID = hudScreen.map(Self.displayID(for:)) ?? 0
        var activeSecondaryIDs = Set<CGDirectDisplayID>()
        for screen in screens {
            let id = Self.displayID(for: screen)
            guard id != 0, id != hudDisplayID, screen.frame != hudFrame else { continue }
            activeSecondaryIDs.insert(id)
            if let existing = secondaryCanvases[id] {
                if existing.panel.frame != screen.frame {
                    existing.panel.setFrame(screen.frame, display: false)
                    existing.rootView.frame = NSRect(origin: .zero, size: screen.frame.size)
                }
            } else {
                secondaryCanvases[id] = SecondaryScreenCanvas(
                    displayID: id,
                    frame: screen.frame,
                    sharingType: sharing
                )
            }
        }
        for staleID in secondaryCanvases.keys where !activeSecondaryIDs.contains(staleID) {
            secondaryCanvases[staleID]?.panel.orderOut(nil)
            secondaryCanvases.removeValue(forKey: staleID)
        }
    }

    public func toggleComposer() {
        DispatchQueue.main.async { [weak self] in
            guard let self else { return }
            self.buildPanelIfNeeded()
            self.visibilityGeneration &+= 1
            let gen = self.visibilityGeneration
            if !self.isVisible {
                self.syncPanelFrameToScreens()
                self.capsuleAvoidanceY = nil
                self.panel?.alphaValue = 1.0
                NSApp?.unhideWithoutActivation()
                self.isVisible = true
                self.capsuleShadowView?.isHidden = false
                self.capsuleShadowView?.alphaValue = 1.0
                self.setComposerOpen(true)
                self.panel?.orderFrontRegardless()
                self.animateCapsuleEntrance()
            } else {
                self.pendingStateWorkItem?.cancel()
                self.pendingStateWorkItem = nil
                self.stateDebouncer.reset()
                self.isCapsuleHovered = false
                self.capsuleAvoidanceY = nil
                self.setComposerOpen(false)
                self.isVisible = false
                self.hideReplyBubbleImmediate()
                self.clearAllCanvasesInkAndCursor()
                self.dismissConfirmPill(sendResponse: false)
                self.stopActivityAnimations()
                self.animateCapsuleExitAndOrderOut(generation: gen)
            }
            self.refreshMousePassthrough(screenPoint: NSEvent.mouseLocation)
            self.refreshCachedOverlayRectsOnMain()
        }
    }

    public func updateState(_ state: BuddyState, label: String, detail: String?) {
        DispatchQueue.main.async { [weak self] in
            guard let self else { return }
            self.buildPanelIfNeeded()
            let nowMs = SkydiveProtocolConstants.monotonicNowMs()
            let decision = self.stateDebouncer.submit(state: state, label: label, detail: detail, nowMs: nowMs)
            switch decision {
            case .applyNow(let snap):
                self.pendingStateWorkItem?.cancel()
                self.pendingStateWorkItem = nil
                self.applyStateSnapshot(snap)
            case .deferApply(let afterMs):
                self.pendingStateWorkItem?.cancel()
                let item = DispatchWorkItem { [weak self] in
                    guard let self else { return }
                    self.pendingStateWorkItem = nil
                    if let flushed = self.stateDebouncer.flushPending(nowMs: SkydiveProtocolConstants.monotonicNowMs()) {
                        self.applyStateSnapshot(flushed)
                    }
                }
                self.pendingStateWorkItem = item
                DispatchQueue.main.asyncAfter(deadline: .now() + afterMs / 1000.0, execute: item)
            }
        }
    }

    private func applyStateSnapshot(_ snap: CapsuleStateTransitionDebouncer.Snapshot) {
        let state = snap.state
        let label = snap.label
        let detail = snap.detail
        self.currentState = state
        if state == .idle || state == .error || state == .done {
            self.isMicActive = false
            self.smoothedAudioLevel = 0.0
        }
        // A stale display fence can drop the last preview cancellation.
        if state == .paused || SkydiveCoordinator.isTerminalTurnState(state) {
            self.inkView?.clearPreviews()
            for canvas in self.secondaryCanvases.values {
                canvas.inkView.clearPreviews()
            }
        }
        self.lastRawLabel = label
        self.lastRawDetail = detail
        if state == .thinking || state == .working {
            if self.isComposerOpen {
                self.setComposerOpen(false)
            } else {
                let confirmVisible = (self.confirmShadowView?.isHidden == false)
                self.panel?.allowsKeyWindow = confirmVisible
                if !confirmVisible {
                    self.panel?.makeFirstResponder(nil)
                    self.panel?.resignKey()
                }
                self.refreshMousePassthrough(screenPoint: NSEvent.mouseLocation)
            }
        }
        self.refreshStatusAppearance()
        self.layoutCapsuleContents(animated: self.isVisible)
        if let replyText = Self.externalReplyText(for: state, label: label, detail: detail) {
            self.presentReplyBubble(replyText, isError: state == .error)
        } else if state == .thinking {
            self.hideReplyBubbleImmediate()
        }
    }

    public func updateSpeakingState(_ speaking: Bool) {
        DispatchQueue.main.async { [weak self] in
            guard let self else { return }
            guard self.isSpeaking != speaking else { return }
            self.isSpeaking = speaking
            self.refreshStatusAppearance()
            self.layoutCapsuleContents(animated: self.isVisible)
        }
    }

    public func hideReplyBubble() {
        DispatchQueue.main.async { [weak self] in
            self?.hideReplyBubbleImmediate()
        }
    }

    public func showReplyBubble(_ text: String, isError: Bool = false) {
        DispatchQueue.main.async { [weak self] in
            guard let self else { return }
            self.buildPanelIfNeeded()
            self.presentReplyBubble(text, isError: isError)
        }
    }

    public func clearReplyBubble() {
        DispatchQueue.main.async { [weak self] in
            self?.hideReplyBubbleImmediate()
        }
    }

    public func updateMode(_ mode: SkydiveMode) {
        DispatchQueue.main.async { [weak self] in
            guard let self else { return }
            self.buildPanelIfNeeded()
            self.currentMode = mode
        }
    }

    public func updateAudioLevel(_ level: Double, micActive: Bool) {
        DispatchQueue.main.async { [weak self] in
            guard let self else { return }
            let wasMicActive = self.isMicActive
            self.isMicActive = micActive
            self.micButton?.contentTintColor = micActive ? .systemRed : NSColor(calibratedWhite: 0.28, alpha: 1.0)
            self.micButton?.layer?.backgroundColor = micActive
                ? NSColor.systemRed.withAlphaComponent(0.16).cgColor
                : NSColor.clear.cgColor
            let clamped = CGFloat(max(0.0, min(1.0, level)))
            // Smooth attack / gentle release envelope for organic mic waveform response.
            if micActive {
                let alpha: CGFloat = clamped > self.smoothedAudioLevel ? 0.52 : 0.24
                self.smoothedAudioLevel = self.smoothedAudioLevel + (clamped - self.smoothedAudioLevel) * alpha
            } else {
                self.smoothedAudioLevel = 0.0
            }

            CATransaction.begin()
            CATransaction.setAnimationDuration(micActive ? 0.08 : 0.14)
            self.audioRingLayer?.strokeColor = (micActive ? NSColor.systemRed : self.colorForState(self.currentState)).cgColor
            self.audioRingLayer?.transform = CATransform3DMakeScale(1.0 + clamped * 0.65, 1.0 + clamped * 0.65, 1.0)
            self.audioRingLayer?.opacity = micActive ? Float(0.35 + clamped * 0.65) : 0.0
            if micActive {
                self.applyLiveWaveformBars(level: self.smoothedAudioLevel)
            }
            CATransaction.commit()

            if wasMicActive != micActive {
                self.refreshStatusAppearance()
                self.layoutCapsuleContents(animated: self.isVisible)
            }
        }
    }

    public func showConfirmRequest(_ payload: ConfirmRequestPayload) {
        DispatchQueue.main.async { [weak self] in
            guard let self else { return }
            self.buildPanelIfNeeded()
            self.confirmTimer?.invalidate()
            self.activeConfirmId = payload.confirmId
            self.confirmRemainingSeconds = max(1, Int(payload.countdownS.rounded()))
            self.isConfirmHovered = false
            self.confirmTitleLabel?.stringValue = payload.summary
            self.confirmCountdownLabel?.stringValue = "\(self.confirmRemainingSeconds)s"
            self.hideReplyBubbleImmediate()
            self.repositionConfirmPill()
            self.confirmShadowView?.isHidden = false
            self.panel?.allowsKeyWindow = true
            self.panel?.orderFrontRegardless()
            self.refreshMousePassthrough(screenPoint: NSEvent.mouseLocation)
            self.refreshCachedOverlayRectsOnMain()

            self.confirmTimer = Timer.scheduledTimer(withTimeInterval: 1.0, repeats: true) { [weak self] _ in
                self?.tickConfirmCountdown()
            }
        }
    }

    public func cancelPendingConfirm(approved: Bool = false, sendResponse: Bool = true) {
        DispatchQueue.main.async { [weak self] in
            self?.dismissConfirmPill(sendResponse: sendResponse, approved: approved)
        }
    }

    public func showBanner(_ text: String, duration: TimeInterval = 2.8) {
        DispatchQueue.main.async { [weak self] in
            guard let self else { return }
            self.buildPanelIfNeeded()
            self.bannerHideWorkItem?.cancel()
            self.bannerLabel?.stringValue = text
            self.repositionBanner()
            self.bannerView?.isHidden = false
            self.panel?.orderFrontRegardless()
            self.refreshCachedOverlayRectsOnMain()

            let item = DispatchWorkItem { [weak self] in
                self?.bannerView?.isHidden = true
                self?.refreshCachedOverlayRectsOnMain()
            }
            self.bannerHideWorkItem = item
            DispatchQueue.main.asyncAfter(deadline: .now() + duration, execute: item)
        }
    }

    // MARK: - OverlayCommandVisuals

    public func prepareForPointerInput(at point: CGPoint) -> Bool {
        // The move event and the next mouse down can arrive before AppKit's hover monitor.
        // Finish hit testing on the main thread before posting either event.
        if !Thread.isMainThread {
            return DispatchQueue.main.sync { self.prepareForPointerInput(at: point) }
        }
        guard !isDraggingCapsule, !isComposerOpen, activeConfirmId == nil else { return false }
        guard let panel, panel.isVisible else { return true }
        guard let height = NSScreen.screens.first?.frame.height else { return false }
        let target = OverlayCoordinateHelper.cgPointToAppKitScreen(point, primaryScreenHeight: height)
        if let capsule = capsuleShadowView, !capsule.isHidden,
           panel.convertToScreen(capsule.frame).insetBy(dx: -4, dy: -4).contains(target) {
            capsuleAvoidanceY = target.y
            layoutCapsuleContents(animated: false)
        }
        refreshMousePassthrough(screenPoint: target)
        return panel.ignoresMouseEvents
    }

    /// Returns Quartz top-down screen rectangles of currently visible overlay
    /// subviews so Vision OCR & `FrameChangeDetector` can mask out our own HUD chrome
    /// even when `.readOnly` screen-sharing mode is active (P0.1, B2).
    /// Lock-cached on main-thread layout/visibility updates so off-main callers
    /// (`captureQueue`) NEVER block on `DispatchQueue.main.sync`.
    public func visibleOverlayWindowRects() -> [CGRect] {
        if Thread.isMainThread {
            return refreshCachedOverlayRectsOnMain()
        }
        overlayRectsLock.lock()
        defer { overlayRectsLock.unlock() }
        return cachedVisibleOverlayRects
    }

    /// Thread-safe hit-test (Quartz top-down coordinates) used by `CGEventTap` to
    /// immediately release virtual keyboard capture on clicks outside the capsule.
    public func containsCapsulePoint(cgPoint: CGPoint) -> Bool {
        overlayRectsLock.lock()
        let rect = cachedCapsuleCGRect
        overlayRectsLock.unlock()
        return rect?.contains(cgPoint) ?? false
    }

    public func blurComposer() {
        DispatchQueue.main.async { [weak self] in
            guard let self, self.isComposerOpen else { return }
            self.setComposerOpen(false)
        }
    }

    @discardableResult
    private func refreshCachedOverlayRectsOnMain() -> [CGRect] {
        var rects: [CGRect] = []
        var capsuleCG: CGRect?
        if let panel = self.panel, panel.isVisible,
           let primaryH = NSScreen.screens.first?.frame.height {
            let candidates: [NSView?] = [
                self.capsuleShadowView,
                self.replyShadowView,
                self.confirmShadowView,
                self.bannerView,
            ]
            for view in candidates {
                guard let view, !view.isHidden, view.alphaValue > 0.01,
                      view.frame.width > 1, view.frame.height > 1 else { continue }
                let appRect = panel.convertToScreen(view.frame)
                let cgY = primaryH - appRect.origin.y - appRect.height
                let cgRect = CGRect(x: appRect.origin.x, y: cgY, width: appRect.width, height: appRect.height)
                rects.append(cgRect)
                if view === self.capsuleShadowView {
                    capsuleCG = cgRect
                }
            }
        }
        overlayRectsLock.lock()
        cachedVisibleOverlayRects = rects
        cachedCapsuleCGRect = capsuleCG
        overlayRectsLock.unlock()
        return rects
    }

    public func animateCursorMove(to point: CGPoint, duration: TimeInterval) {
        DispatchQueue.main.async { [weak self] in
            guard let self else { return }
            self.buildPanelIfNeeded()
            self.syncPanelFrameToScreens()
            guard let primaryH = NSScreen.screens.first?.frame.height else { return }
            let appPt = OverlayCoordinateHelper.cgPointToAppKitScreen(point, primaryScreenHeight: primaryH)
            guard let target = self.canvasTarget(forAppKitPoint: appPt) else { return }
            for canvas in self.secondaryCanvases.values where canvas.panel !== target.panel {
                canvas.cursorView.hideCursor()
            }
            if self.panel !== target.panel {
                self.cursorView?.hideCursor()
            }
            let viewPt = CGPoint(x: appPt.x - target.panel.frame.origin.x, y: appPt.y - target.panel.frame.origin.y)
            target.panel.orderFrontRegardless()
            target.cursor.move(to: viewPt, duration: duration)
        }
    }

    public func animateCursorClick(at point: CGPoint) {
        DispatchQueue.main.async { [weak self] in
            guard let self else { return }
            self.buildPanelIfNeeded()
            self.syncPanelFrameToScreens()
            guard let primaryH = NSScreen.screens.first?.frame.height else { return }
            let appPt = OverlayCoordinateHelper.cgPointToAppKitScreen(point, primaryScreenHeight: primaryH)
            guard let target = self.canvasTarget(forAppKitPoint: appPt) else { return }
            let viewPt = CGPoint(x: appPt.x - target.panel.frame.origin.x, y: appPt.y - target.panel.frame.origin.y)
            target.panel.orderFrontRegardless()
            target.cursor.showClickRipple(at: viewPt)
        }
    }

    public func drawInk(payload: InkDrawPayload) {
        DispatchQueue.main.async { [weak self] in
            guard let self else { return }
            self.buildPanelIfNeeded()
            self.syncPanelFrameToScreens()
            guard payload.rect.count >= 4,
                  let primaryH = NSScreen.screens.first?.frame.height else { return }

            let cgRect = CGRect(x: payload.rect[0], y: payload.rect[1], width: payload.rect[2], height: payload.rect[3])
            let appRect = OverlayCoordinateHelper.cgRectToAppKitScreen(cgRect, primaryScreenHeight: primaryH)
            guard let target = self.canvasTarget(forAppKitPoint: CGPoint(x: appRect.midX, y: appRect.midY)) else { return }
            let targetPanel = target.panel
            let viewRect = CGRect(
                x: appRect.origin.x - targetPanel.frame.origin.x,
                y: appRect.origin.y - targetPanel.frame.origin.y,
                width: appRect.width,
                height: appRect.height
            )

            var endPt: CGPoint?
            if let endArr = payload.end, endArr.count >= 2 {
                let appEnd = OverlayCoordinateHelper.cgPointToAppKitScreen(
                    CGPoint(x: endArr[0], y: endArr[1]),
                    primaryScreenHeight: primaryH
                )
                endPt = CGPoint(x: appEnd.x - targetPanel.frame.origin.x, y: appEnd.y - targetPanel.frame.origin.y)
            }

            var clipViewRect: CGRect?
            if let clip = payload.clip, clip.count >= 4 {
                let cgClip = CGRect(x: clip[0], y: clip[1], width: clip[2], height: clip[3])
                let appClip = OverlayCoordinateHelper.cgRectToAppKitScreen(cgClip, primaryScreenHeight: primaryH)
                clipViewRect = CGRect(
                    x: appClip.origin.x - targetPanel.frame.origin.x,
                    y: appClip.origin.y - targetPanel.frame.origin.y,
                    width: appClip.width,
                    height: appClip.height
                )
            }

            targetPanel.orderFrontRegardless()
            if payload.shape.lowercased() == "label" || payload.shape.lowercased() == "step" {
                target.cursor.move(to: CGPoint(x: viewRect.midX, y: viewRect.midY), duration: 0.22)
            }
            target.ink.addAnnotation(payload: payload, viewRect: viewRect, endPoint: endPt, clipRect: clipViewRect)
        }
    }

    public func clearInk() {
        DispatchQueue.main.async { [weak self] in
            guard let self else { return }
            self.inkView?.clearAll()
            for canvas in self.secondaryCanvases.values {
                canvas.inkView.clearAll()
            }
        }
    }

    public func speakText(_ text: String) {
        onSpeakText?(text)
    }

    public func applyStreamingDelta(
        commandId: String,
        commandType: String,
        append: String?,
        points: [[Double]]?
    ) {
        DispatchQueue.main.async { [weak self] in
            guard let self else { return }
            self.buildPanelIfNeeded()
            self.syncPanelFrameToScreens()
            guard self.currentState != .paused,
                  !SkydiveCoordinator.isTerminalTurnState(self.currentState) else { return }
            let primaryH = NSScreen.screens.first?.frame.height ?? 900.0
            let firstAppPt: CGPoint? = points?.first.flatMap { pair in
                guard pair.count >= 2 else { return nil }
                return OverlayCoordinateHelper.cgPointToAppKitScreen(CGPoint(x: pair[0], y: pair[1]), primaryScreenHeight: primaryH)
            }
            guard let target = self.canvasTarget(forAppKitPoint: firstAppPt ?? self.preferredHUDAppKitAnchorPoint() ?? .zero) else {
                return
            }
            let viewPoints: [CGPoint]? = points?.compactMap { pair -> CGPoint? in
                guard pair.count >= 2 else { return nil }
                let appPt = OverlayCoordinateHelper.cgPointToAppKitScreen(CGPoint(x: pair[0], y: pair[1]), primaryScreenHeight: primaryH)
                return CGPoint(x: appPt.x - target.panel.frame.origin.x, y: appPt.y - target.panel.frame.origin.y)
            }
            target.panel.orderFrontRegardless()
            target.ink.upsertStreamingAnnotation(
                commandId: commandId,
                commandType: commandType,
                append: append,
                viewPoints: viewPoints
            )
        }
    }

    public func cancelStreamingAnnotation(commandId: String) {
        DispatchQueue.main.async { [weak self] in
            guard let self else { return }
            self.inkView?.cancelStreamingAnnotation(commandId: commandId)
            for canvas in self.secondaryCanvases.values {
                canvas.inkView.cancelStreamingAnnotation(commandId: commandId)
            }
        }
    }

    public func finalizeStreamingAnnotation(commandId: String) {
        DispatchQueue.main.async { [weak self] in
            guard let self else { return }
            self.inkView?.finalizeStreamingAnnotation(commandId: commandId)
            for canvas in self.secondaryCanvases.values {
                canvas.inkView.finalizeStreamingAnnotation(commandId: commandId)
            }
        }
    }

    /// Receives a physical keystroke swallowed by `UserInputTap` under Reverse Virtual Focus Routing
    /// and applies it directly to the non-activating inline overlay composer without stealing OS focus.
    public func receiveVirtualKey(keyCode: CGKeyCode, characters: String?, flags: CGEventFlags) {
        DispatchQueue.main.async { [weak self] in
            guard let self, self.isComposerOpen else { return }
            let pasteboardStr: String? = Self.shouldReadPasteboardForVirtualKey(keyCode: keyCode, flags: flags)
                ? NSPasteboard.general.string(forType: .string)
                : nil
            let action = self.virtualComposerBuffer.handleKey(
                keyCode: keyCode,
                characters: characters,
                flags: flags,
                clipboardText: pasteboardStr
            )
            switch action {
            case .updated(let text):
                self.composerField?.stringValue = text
                self.updateSendButtonVisibility()
            case .submit(let text):
                self.composerField?.stringValue = ""
                self.capsuleAvoidanceY = nil
                self.setComposerOpen(false)
                self.onSubmitText?(text)
            case .close:
                if !Self.shouldShowStopButton(for: self.currentState), let dismiss = self.onRequestDismissCapsule {
                    dismiss()
                } else {
                    self.setComposerOpen(false)
                }
            case .copy(let text):
                if !text.isEmpty {
                    NSPasteboard.general.clearContents()
                    NSPasteboard.general.setString(text, forType: .string)
                }
            case .cut(let text):
                if !text.isEmpty {
                    NSPasteboard.general.clearContents()
                    NSPasteboard.general.setString(text, forType: .string)
                }
                self.composerField?.stringValue = ""
                self.updateSendButtonVisibility()
            case .ignored:
                break
            }
        }
    }

    public func closeComposerFromVirtualEscape() {
        DispatchQueue.main.async { [weak self] in
            guard let self, self.isComposerOpen else { return }
            self.setComposerOpen(false)
        }
    }

    // MARK: - Private Construction

    private func buildPanelIfNeeded() {
        if panel != nil { return }
        guard NSApp != nil else { return }

        let targetFrame = Self.selectDisplayFrame(
            containing: preferredHUDAppKitAnchorPoint(),
            screenFrames: NSScreen.screens.map(\.frame)
        )

        let p = OverlayPanel(
            contentRect: targetFrame,
            styleMask: [.borderless, .nonactivatingPanel],
            backing: .buffered,
            defer: false
        )
        p.level = .screenSaver
        p.becomesKeyOnlyIfNeeded = false
        p.hidesOnDeactivate = false
        p.collectionBehavior = [.canJoinAllSpaces, .fullScreenAuxiliary, .transient, .ignoresCycle]
        p.sharingType = Self.resolveSharingType(allowDemoCapture: allowDemoCapture)
        p.isOpaque = false
        p.backgroundColor = .clear
        p.hasShadow = false
        p.hidesOnDeactivate = false
        p.ignoresMouseEvents = true

        let root = NSView(frame: NSRect(origin: .zero, size: targetFrame.size))
        root.autoresizingMask = [.width, .height]

        let ink = InkLayerView(frame: root.bounds)
        ink.autoresizingMask = [.width, .height]

        let cursor = AgentCursorView(frame: root.bounds)
        cursor.autoresizingMask = [.width, .height]

        root.addSubview(ink)
        root.addSubview(cursor)

        let capsuleContainer = buildUnifiedCapsuleHUD()
        capsuleContainer.isHidden = true
        root.addSubview(capsuleContainer)

        let confirmContainer = buildConfirmPill()
        confirmContainer.isHidden = true
        root.addSubview(confirmContainer)

        let replyContainer = buildReplyBubble()
        replyContainer.isHidden = true
        root.addSubview(replyContainer)

        let banner = buildBannerView()
        banner.isHidden = true
        root.addSubview(banner)

        p.contentView = root
        self.panel = p
        self.rootView = root
        self.inkView = ink
        self.cursorView = cursor
        self.capsuleShadowView = capsuleContainer
        self.confirmShadowView = confirmContainer
        self.replyShadowView = replyContainer
        self.bannerView = banner

        installMouseMonitors()
        syncPanelFrameToScreens()
        refreshStatusAppearance()
        layoutCapsuleContents(animated: false)
    }

    private func buildUnifiedCapsuleHUD() -> NSView {
        let initialWidth = Self.compactIdleWidth
        let height = Self.capsuleHeight

        let shadowWrapper = NSView(frame: NSRect(x: 0, y: 0, width: initialWidth, height: height))
        shadowWrapper.wantsLayer = true
        shadowWrapper.layer?.masksToBounds = false
        shadowWrapper.layer?.shadowColor = NSColor.black.cgColor
        shadowWrapper.layer?.shadowOpacity = 0.16
        shadowWrapper.layer?.shadowRadius = 18
        shadowWrapper.layer?.shadowOffset = CGSize(width: 0, height: -4)

        let capsule = DraggableCapsuleView(frame: shadowWrapper.bounds)
        capsule.autoresizingMask = [.width, .height]
        capsule.wantsLayer = true
        capsule.layer?.cornerRadius = height / 2.0
        capsule.layer?.masksToBounds = true
        capsule.layer?.backgroundColor = NSColor.white.withAlphaComponent(0.92).cgColor
        capsule.layer?.borderWidth = 1.0
        capsule.layer?.borderColor = NSColor.black.withAlphaComponent(0.08).cgColor
        let backdrop = OverlayGlassHelper.makeLiquidGlassBackdrop(
            frame: capsule.bounds,
            cornerRadius: height / 2.0,
            showBorder: false
        )
        backdrop.alphaValue = 0.45
        capsule.addSubview(backdrop)

        let dotContainer = NSView(frame: NSRect(x: 13, y: 12, width: 18, height: 18))
        dotContainer.wantsLayer = true
        dotContainer.isHidden = true
        let ring = CAShapeLayer()
        ring.path = CGPath(ellipseIn: CGRect(x: 1, y: 1, width: 16, height: 16), transform: nil)
        ring.fillColor = NSColor.clear.cgColor
        ring.strokeColor = NSColor.labelColor.cgColor
        ring.lineWidth = 1.75
        ring.opacity = 0
        ring.frame = dotContainer.bounds
        dotContainer.layer?.addSublayer(ring)

        let dot = NSView(frame: NSRect(x: 4.5, y: 4.5, width: 9, height: 9))
        dot.wantsLayer = true
        dot.layer?.cornerRadius = 4.5
        dot.layer?.backgroundColor = colorForState(.idle).cgColor
        dotContainer.addSubview(dot)

        // Subtle 4-bar horizontal activity/waveform indicator (`····`, Codex-style)
        let activityView = NSView(frame: NSRect(x: 0, y: 13, width: 22, height: 16))
        activityView.wantsLayer = true
        var dotLayers: [CALayer] = []
        for idx in 0..<4 {
            let l = CALayer()
            l.bounds = CGRect(x: 0, y: 0, width: 3.0, height: 3.0)
            l.position = CGPoint(x: CGFloat(idx) * 6.0 + 1.5, y: 8.0)
            l.cornerRadius = 1.5
            l.backgroundColor = NSColor(calibratedWhite: 0.18, alpha: 0.78).cgColor
            activityView.layer?.addSublayer(l)
            dotLayers.append(l)
        }

        // Compact center status slot (tap opens inline composer; drag moves capsule anywhere on screen)
        let label = NSTextField(labelWithString: "Talk or type")
        label.font = NSFont.systemFont(ofSize: 13.5, weight: .regular)
        label.textColor = NSColor(calibratedWhite: 0.48, alpha: 1.0)
        label.lineBreakMode = .byTruncatingTail
        label.maximumNumberOfLines = 1

        // Borderless inline composer field (shares the exact same center slot when expanded)
        let field = NSTextField(frame: .zero)
        field.placeholderString = "Talk or type"
        field.isBezeled = false
        field.isBordered = false
        field.drawsBackground = false
        field.focusRingType = .none
        field.font = NSFont.systemFont(ofSize: 13.5, weight: .regular)
        field.textColor = NSColor(calibratedWhite: 0.08, alpha: 1.0)
        field.lineBreakMode = .byClipping
        field.usesSingleLineMode = true
        field.delegate = self
        field.isHidden = true

        // Solid circular black send button (visible ONLY when inline text is non-empty)
        let sendBtn = makeSymbolIconButton(
            symbolName: "arrow.up",
            accessibilityTitle: "Send",
            pointSize: 12,
            weight: .bold,
            tint: .white,
            action: #selector(onComposerSubmitClicked)
        )
        sendBtn.wantsLayer = true
        sendBtn.layer?.cornerRadius = 14
        sendBtn.layer?.backgroundColor = NSColor(calibratedWhite: 0.04, alpha: 1.0).cgColor
        sendBtn.isHidden = true

        // Minimal icon-only mic button
        let micBtn = makeSymbolIconButton(
            symbolName: "mic.fill",
            accessibilityTitle: "Microphone",
            pointSize: 13,
            weight: .medium,
            tint: NSColor(calibratedWhite: 0.28, alpha: 1.0),
            action: #selector(onMicClicked)
        )
        micBtn.wantsLayer = true
        micBtn.layer?.cornerRadius = 14

        // Solid circular black stop button with crisp white square (Codex-style)
        let stopBtn = makeSymbolIconButton(
            symbolName: "stop.fill",
            accessibilityTitle: "Stop",
            pointSize: 10,
            weight: .semibold,
            tint: .white,
            action: #selector(onStopClicked)
        )
        stopBtn.wantsLayer = true
        stopBtn.layer?.cornerRadius = 14
        stopBtn.layer?.backgroundColor = NSColor(calibratedWhite: 0.04, alpha: 1.0).cgColor
        stopBtn.isHidden = true

        capsule.isInteractiveSubview = { [weak self] view in
            guard let self else { return false }
            if view === self.micButton || view === self.stopButton || view === self.sendButton {
                return !view.isHidden
            }
            if view === self.composerField {
                return self.isComposerOpen && !view.isHidden
            }
            return false
        }
        capsule.onDragBegan = { [weak self] mouseScreenPt in
            guard let self, let panel = self.panel, let shadow = self.capsuleShadowView else { return }
            self.isDraggingCapsule = true
            self.dragStartMouseScreenPoint = mouseScreenPt
            self.dragStartCapsuleScreenOrigin = CGPoint(
                x: panel.frame.origin.x + shadow.frame.origin.x,
                y: panel.frame.origin.y + shadow.frame.origin.y
            )
            panel.ignoresMouseEvents = false
        }
        capsule.onDragMoved = { [weak self] currentScreenPt in
            guard let self,
                  let panel = self.panel,
                  let shadow = self.capsuleShadowView,
                  let startOrigin = self.dragStartCapsuleScreenOrigin,
                  let dragStart = self.dragStartMouseScreenPoint else { return }
            let visibleBounds = self.screenVisibleFrame(for: currentScreenPt)
            let clamped = Self.draggedCapsuleOrigin(
                startOrigin: startOrigin,
                dragStart: dragStart,
                currentPoint: currentScreenPt,
                capsuleSize: shadow.frame.size,
                visibleBounds: visibleBounds
            )
            self.capsuleAvoidanceY = nil
            self.customCapsuleScreenOrigin = clamped
            self.customCapsuleAnchorMidX = clamped.x + shadow.frame.width / 2.0
            CATransaction.begin()
            CATransaction.setDisableActions(true)
            shadow.setFrameOrigin(NSPoint(
                x: clamped.x - panel.frame.origin.x,
                y: clamped.y - panel.frame.origin.y
            ))
            CATransaction.commit()
            self.repositionConfirmPill()
            self.repositionReplyBubble()
            self.refreshCachedOverlayRectsOnMain()
        }
        capsule.onDragEnded = { [weak self] _, didDrag in
            guard let self else { return }
            self.isDraggingCapsule = false
            self.dragStartCapsuleScreenOrigin = nil
            self.dragStartMouseScreenPoint = nil
            if !didDrag && !self.isComposerOpen {
                self.setComposerOpen(true)
            }
            self.refreshMousePassthrough(screenPoint: NSEvent.mouseLocation)
        }

        capsule.addSubview(dotContainer)
        capsule.addSubview(activityView)
        capsule.addSubview(label)
        capsule.addSubview(field)
        capsule.addSubview(sendBtn)
        capsule.addSubview(micBtn)
        capsule.addSubview(stopBtn)
        shadowWrapper.addSubview(capsule)

        self.capsuleView = capsule
        self.dotContainerView = dotContainer
        self.statusDot = dot
        self.audioRingLayer = ring
        self.activityDotsView = activityView
        self.activityDotLayers = dotLayers
        self.stateLabel = label
        self.composerField = field
        self.sendButton = sendBtn
        self.micButton = micBtn
        self.stopButton = stopBtn

        return shadowWrapper
    }

    private func makeSymbolIconButton(
        symbolName: String,
        accessibilityTitle: String,
        pointSize: CGFloat,
        weight: NSFont.Weight,
        tint: NSColor,
        action: Selector
    ) -> NSButton {
        let btn = NSButton(title: "", target: self, action: action)
        btn.isBordered = false
        btn.imagePosition = .imageOnly
        btn.setAccessibilityLabel(accessibilityTitle)
        let cfg = NSImage.SymbolConfiguration(pointSize: pointSize, weight: weight)
        if let img = NSImage(systemSymbolName: symbolName, accessibilityDescription: accessibilityTitle)?
            .withSymbolConfiguration(cfg) {
            btn.image = img
        } else {
            btn.title = accessibilityTitle
        }
        btn.contentTintColor = tint
        return btn
    }

    private func buildConfirmPill() -> NSView {
        let shadowWrapper = NSView(frame: NSRect(x: 0, y: 0, width: 372, height: 72))
        shadowWrapper.wantsLayer = true
        shadowWrapper.layer?.masksToBounds = false
        shadowWrapper.layer?.shadowColor = NSColor.black.cgColor
        shadowWrapper.layer?.shadowOpacity = 0.28
        shadowWrapper.layer?.shadowRadius = 16
        shadowWrapper.layer?.shadowOffset = CGSize(width: 0, height: -4)

        let pill = NSVisualEffectView(frame: shadowWrapper.bounds)
        pill.autoresizingMask = [.width, .height]
        pill.blendingMode = .behindWindow
        pill.material = .hudWindow
        pill.state = .active
        pill.wantsLayer = true
        pill.layer?.cornerRadius = 16
        pill.layer?.masksToBounds = true
        pill.layer?.borderWidth = 1.0
        pill.layer?.borderColor = NSColor.systemOrange.withAlphaComponent(0.55).cgColor

        let title = NSTextField(labelWithString: "Confirm action")
        title.font = NSFont.systemFont(ofSize: 12.5, weight: .medium)
        title.lineBreakMode = .byTruncatingTail
        title.frame = NSRect(x: 16, y: 42, width: 288, height: 18)

        let countdown = NSTextField(labelWithString: "30s")
        countdown.font = NSFont.monospacedDigitSystemFont(ofSize: 11.5, weight: .semibold)
        countdown.textColor = .systemOrange
        countdown.alignment = .right
        countdown.frame = NSRect(x: 310, y: 42, width: 46, height: 18)

        let cancelBtn = NSButton(title: "Cancel", target: self, action: #selector(onConfirmCancel))
        cancelBtn.isBordered = false
        cancelBtn.font = NSFont.systemFont(ofSize: 11.5, weight: .medium)
        cancelBtn.contentTintColor = .secondaryLabelColor
        cancelBtn.wantsLayer = true
        cancelBtn.layer?.cornerRadius = 12
        cancelBtn.layer?.backgroundColor = NSColor.labelColor.withAlphaComponent(0.08).cgColor
        cancelBtn.frame = NSRect(x: 204, y: 10, width: 72, height: 24)

        let nowBtn = NSButton(title: "Allow", target: self, action: #selector(onConfirmNow))
        nowBtn.isBordered = false
        nowBtn.font = NSFont.systemFont(ofSize: 11.5, weight: .semibold)
        nowBtn.contentTintColor = .white
        nowBtn.keyEquivalent = "\r"
        nowBtn.wantsLayer = true
        nowBtn.layer?.cornerRadius = 12
        nowBtn.layer?.backgroundColor = NSColor.systemOrange.withAlphaComponent(0.88).cgColor
        nowBtn.frame = NSRect(x: 284, y: 10, width: 72, height: 24)

        pill.addSubview(title)
        pill.addSubview(countdown)
        pill.addSubview(cancelBtn)
        pill.addSubview(nowBtn)
        shadowWrapper.addSubview(pill)

        self.confirmView = pill
        self.confirmTitleLabel = title
        self.confirmCountdownLabel = countdown
        return shadowWrapper
    }

    private func buildReplyBubble() -> NSView {
        let initialSize = CGSize(width: 280, height: 46)
        let shadowWrapper = NSView(frame: NSRect(origin: .zero, size: initialSize))
        shadowWrapper.wantsLayer = true
        shadowWrapper.layer?.masksToBounds = false
        shadowWrapper.layer?.shadowColor = NSColor.black.cgColor
        shadowWrapper.layer?.shadowOpacity = 0.24
        shadowWrapper.layer?.shadowRadius = 18
        shadowWrapper.layer?.shadowOffset = CGSize(width: 0, height: -5)

        let bubble = NSView(frame: shadowWrapper.bounds)
        bubble.autoresizingMask = [.width, .height]
        bubble.wantsLayer = true
        bubble.layer?.cornerRadius = 18
        bubble.layer?.masksToBounds = true
        bubble.layer?.borderWidth = 1.0
        bubble.layer?.borderColor = NSColor.white.withAlphaComponent(0.10).cgColor

        // Place glass backdrop behind dark tint and `label` inside a plain container `NSView`
        // so macOS 26 `NSGlassEffectView` z-order is strictly preserved (text always above glass).
        let backdrop = OverlayGlassHelper.makeLiquidGlassBackdrop(
            frame: bubble.bounds,
            cornerRadius: 18,
            showBorder: false
        )
        backdrop.alphaValue = 0.42
        bubble.addSubview(backdrop)

        let darkScrim = NSView(frame: bubble.bounds)
        darkScrim.autoresizingMask = [.width, .height]
        darkScrim.wantsLayer = true
        darkScrim.layer?.backgroundColor = NSColor(calibratedWhite: 0.04, alpha: 0.90).cgColor
        bubble.addSubview(darkScrim)

        let label = NSTextField(wrappingLabelWithString: "")
        label.font = NSFont.systemFont(ofSize: 14.5, weight: .regular)
        label.textColor = .white
        label.lineBreakMode = .byWordWrapping
        label.maximumNumberOfLines = 10
        label.frame = NSRect(x: 18, y: 13, width: initialSize.width - 36, height: initialSize.height - 26)

        bubble.addSubview(label)
        shadowWrapper.addSubview(bubble)

        self.replyBubbleView = bubble
        self.replyLabel = label
        return shadowWrapper
    }

    private func presentReplyBubble(_ text: String, isError: Bool) {
        let trimmed = text.trimmingCharacters(in: .whitespacesAndNewlines)
        guard !trimmed.isEmpty else { return }
        guard confirmShadowView?.isHidden != false else { return }
        guard let shadow = replyShadowView, let bubble = replyBubbleView, replyLabel != nil else { return }

        let action = replyRevealState.updateTarget(trimmed, isError: isError)
        switch action {
        case .clear:
            hideReplyBubbleImmediate()
            return
        case .unchanged:
            scheduleReplyAutoHide(forLength: trimmed.count)
            return
        case .start, .extend:
            break
        }

        replyHideWorkItem?.cancel()
        currentReplyText = trimmed
        let wasHidden = shadow.isHidden || !replyIsPresented
        let reduceMotion = NSWorkspace.shared.accessibilityDisplayShouldReduceMotion

        bubble.layer?.borderColor = (isError
            ? NSColor.systemOrange.withAlphaComponent(0.55)
            : NSColor.white.withAlphaComponent(0.10)).cgColor

        if reduceMotion {
            replyRevealTimer?.invalidate()
            replyRevealTimer = nil
            let full = replyRevealState.revealAllImmediately()
            applyReplyDisplayedText(full, newlyRevealedRange: nil, isError: isError, animatedResize: !wasHidden)
            shadow.isHidden = false
            replyIsPresented = true
            panel?.orderFrontRegardless()
            refreshCachedOverlayRectsOnMain()
            scheduleReplyAutoHide(forLength: full.count)
            return
        }

        let initialText = replyRevealState.displayedText
        let initialRange = NSRange(location: 0, length: (initialText as NSString).length)
        applyReplyDisplayedText(
            initialText,
            newlyRevealedRange: wasHidden ? nil : initialRange,
            isError: isError,
            animatedResize: !wasHidden
        )
        shadow.isHidden = false
        replyIsPresented = true
        panel?.orderFrontRegardless()
        if wasHidden {
            animateReplyPlatterEntrance()
        }
        refreshCachedOverlayRectsOnMain()

        if replyRevealState.hasMoreToReveal {
            startReplyRevealTimer()
        } else {
            replyRevealTimer?.invalidate()
            replyRevealTimer = nil
            scheduleReplyAutoHide(forLength: trimmed.count)
        }
    }

    private func startReplyRevealTimer() {
        if replyRevealTimer != nil { return }
        let timer = Timer.scheduledTimer(withTimeInterval: 0.020, repeats: true) { [weak self] _ in
            self?.tickReplyReveal()
        }
        RunLoop.main.add(timer, forMode: .common)
        replyRevealTimer = timer
    }

    private func tickReplyReveal() {
        guard let shadow = replyShadowView, !shadow.isHidden else {
            replyRevealTimer?.invalidate()
            replyRevealTimer = nil
            return
        }
        let step = replyRevealState.advanceStep()
        applyReplyDisplayedText(
            step.displayed,
            newlyRevealedRange: step.finished ? nil : step.newlyRevealedUTF16Range,
            isError: replyRevealState.isError,
            animatedResize: true
        )
        if step.finished {
            replyRevealTimer?.invalidate()
            replyRevealTimer = nil
            refreshCachedOverlayRectsOnMain()
            scheduleReplyAutoHide(forLength: step.displayed.count)
        }
    }

    private func applyReplyDisplayedText(
        _ displayed: String,
        newlyRevealedRange: NSRange?,
        isError: Bool,
        animatedResize: Bool
    ) {
        guard let shadow = replyShadowView, let bubble = replyBubbleView, let label = replyLabel else { return }
        let baseColor: NSColor = isError
            ? NSColor(calibratedRed: 1.0, green: 0.80, blue: 0.52, alpha: 1.0)
            : .white
        let font = NSFont.systemFont(ofSize: 14.5, weight: .regular)
        let attr = NSMutableAttributedString(
            string: displayed,
            attributes: [.font: font, .foregroundColor: baseColor]
        )
        if let range = newlyRevealedRange, range.location >= 0, range.location + range.length <= attr.length {
            // Subtle feather alpha on newly revealed trailing token(s) for organic streaming feel.
            attr.addAttribute(.foregroundColor, value: baseColor.withAlphaComponent(0.76), range: range)
        }
        label.attributedStringValue = attr

        let targetSize = Self.replyBubbleSize(for: displayed)
        let sizeChanged = abs(shadow.frame.width - targetSize.width) > 0.5 || abs(shadow.frame.height - targetSize.height) > 0.5
        guard sizeChanged else { return }

        let targetOrigin = computeReplyOrigin(forSize: targetSize) ?? shadow.frame.origin
        let targetFrame = NSRect(origin: targetOrigin, size: targetSize)
        let labelFrame = NSRect(x: 18, y: 13, width: max(40, targetSize.width - 36), height: max(18, targetSize.height - 26))

        if animatedResize && !NSWorkspace.shared.accessibilityDisplayShouldReduceMotion {
            NSAnimationContext.runAnimationGroup { ctx in
                ctx.duration = 0.22
                ctx.timingFunction = CAMediaTimingFunction(controlPoints: 0.22, 1.0, 0.36, 1.0)
                ctx.allowsImplicitAnimation = true
                shadow.animator().frame = targetFrame
                bubble.animator().frame = NSRect(origin: .zero, size: targetSize)
                label.animator().frame = labelFrame
            }
        } else {
            shadow.frame = targetFrame
            bubble.frame = NSRect(origin: .zero, size: targetSize)
            label.frame = labelFrame
        }
    }

    private func scheduleReplyAutoHide(forLength charCount: Int) {
        replyHideWorkItem?.cancel()
        let duration = max(6.5, min(14.0, Double(charCount) * 0.08 + 5.0))
        let item = DispatchWorkItem { [weak self] in
            self?.hideReplyBubbleImmediate()
        }
        replyHideWorkItem = item
        DispatchQueue.main.asyncAfter(deadline: .now() + duration, execute: item)
    }

    private func hideReplyBubbleImmediate() {
        replyHideWorkItem?.cancel()
        replyHideWorkItem = nil
        replyRevealTimer?.invalidate()
        replyRevealTimer = nil
        replyRevealState.reset()
        replyIsPresented = false
        currentReplyText = nil
        replyShadowView?.layer?.removeAllAnimations()
        replyShadowView?.isHidden = true
        refreshCachedOverlayRectsOnMain()
    }

    private func animateCapsuleEntrance() {
        guard !NSWorkspace.shared.accessibilityDisplayShouldReduceMotion,
              let layer = capsuleShadowView?.layer else { return }
        layer.removeAllAnimations()
        let cx = layer.bounds.midX
        let cy = layer.bounds.midY
        var startTransform = CATransform3DIdentity
        startTransform = CATransform3DTranslate(startTransform, cx, cy, 0)
        startTransform = CATransform3DScale(startTransform, 0.92, 0.92, 1.0)
        startTransform = CATransform3DTranslate(startTransform, -cx, -cy - 6.0, 0)

        let springTransform = OverlaySpringAnimation.make(
            keyPath: "transform",
            from: NSValue(caTransform3D: startTransform),
            to: NSValue(caTransform3D: CATransform3DIdentity),
            response: 0.28,
            dampingFraction: 0.82
        )
        let fade = CABasicAnimation(keyPath: "opacity")
        fade.fromValue = 0.0
        fade.toValue = 1.0
        fade.duration = 0.16
        fade.timingFunction = CAMediaTimingFunction(name: .easeOut)
        layer.add(springTransform, forKey: "skydiveCapsuleEnter")
        layer.add(fade, forKey: "skydiveCapsuleEnterFade")
    }

    private func animateCapsuleExitAndOrderOut(generation: UInt64) {
        let finalizeHide: () -> Void = { [weak self] in
            guard let self, self.visibilityGeneration == generation, !self.isVisible else { return }
            self.capsuleShadowView?.layer?.removeAllAnimations()
            self.capsuleShadowView?.alphaValue = 1.0
            self.capsuleShadowView?.isHidden = true
            self.panel?.orderOut(nil)
            self.refreshCachedOverlayRectsOnMain()
        }
        guard !NSWorkspace.shared.accessibilityDisplayShouldReduceMotion,
              let shadow = capsuleShadowView, !shadow.isHidden, let layer = shadow.layer else {
            finalizeHide()
            return
        }
        let cx = layer.bounds.midX
        let cy = layer.bounds.midY
        var endTransform = CATransform3DIdentity
        endTransform = CATransform3DTranslate(endTransform, cx, cy, 0)
        endTransform = CATransform3DScale(endTransform, 0.94, 0.94, 1.0)
        endTransform = CATransform3DTranslate(endTransform, -cx, -cy - 4.0, 0)

        let shrink = CABasicAnimation(keyPath: "transform")
        shrink.fromValue = NSValue(caTransform3D: CATransform3DIdentity)
        shrink.toValue = NSValue(caTransform3D: endTransform)
        shrink.duration = 0.14
        shrink.timingFunction = CAMediaTimingFunction(name: .easeOut)
        shrink.fillMode = .forwards
        shrink.isRemovedOnCompletion = false
        layer.add(shrink, forKey: "skydiveCapsuleExit")

        NSAnimationContext.runAnimationGroup({ ctx in
            ctx.duration = 0.14
            ctx.timingFunction = CAMediaTimingFunction(name: .easeOut)
            shadow.animator().alphaValue = 0.0
        }, completionHandler: {
            DispatchQueue.main.async(execute: finalizeHide)
        })
    }

    private func animateReplyPlatterEntrance() {
        guard !NSWorkspace.shared.accessibilityDisplayShouldReduceMotion,
              let layer = replyShadowView?.layer else { return }
        layer.removeAllAnimations()
        let cx = layer.bounds.midX
        let cy = layer.bounds.midY
        var startTransform = CATransform3DIdentity
        startTransform = CATransform3DTranslate(startTransform, cx, cy, 0)
        startTransform = CATransform3DScale(startTransform, 0.94, 0.94, 1.0)
        startTransform = CATransform3DTranslate(startTransform, -cx, -cy - 6.0, 0)

        let spring = OverlaySpringAnimation.make(
            keyPath: "transform",
            from: NSValue(caTransform3D: startTransform),
            to: NSValue(caTransform3D: CATransform3DIdentity),
            response: 0.26,
            dampingFraction: 0.84
        )
        let fade = CABasicAnimation(keyPath: "opacity")
        fade.fromValue = 0.0
        fade.toValue = 1.0
        fade.duration = 0.16
        fade.timingFunction = CAMediaTimingFunction(name: .easeOut)
        layer.add(spring, forKey: "skydiveReplyEnter")
        layer.add(fade, forKey: "skydiveReplyEnterFade")
    }

    private func updateCapsuleElevation() {
        guard let shadowLayer = capsuleShadowView?.layer,
              let capsuleLayer = capsuleView?.layer else { return }
        let (opacity, radius, borderAlpha): (Float, CGFloat, CGFloat)
        if isComposerOpen {
            (opacity, radius, borderAlpha) = (0.26, 24.0, 0.22)
        } else if isCapsuleHovered {
            (opacity, radius, borderAlpha) = (0.21, 21.0, 0.14)
        } else {
            (opacity, radius, borderAlpha) = (0.16, 18.0, 0.08)
        }
        CATransaction.begin()
        CATransaction.setAnimationDuration(0.18)
        shadowLayer.shadowOpacity = opacity
        shadowLayer.shadowRadius = radius
        capsuleLayer.borderColor = NSColor.black.withAlphaComponent(borderAlpha).cgColor
        CATransaction.commit()
    }

    private func applyLiveWaveformBars(level: CGFloat) {
        let weights: [CGFloat] = [0.58, 1.0, 0.86, 0.64]
        let tint = NSColor.systemRed.withAlphaComponent(0.86).cgColor
        for (idx, bar) in activityDotLayers.enumerated() {
            bar.removeAnimation(forKey: "skydiveDotWave")
            bar.removeAnimation(forKey: "skydiveBarWave")
            let w = idx < weights.count ? weights[idx] : 0.7
            let h = max(3.0, min(14.0, 3.0 + level * 11.0 * w))
            bar.bounds = CGRect(x: 0, y: 0, width: 3.0, height: h)
            bar.cornerRadius = 1.5
            bar.opacity = 0.95
            bar.backgroundColor = tint
        }
    }

    private func stopActivityAnimations() {
        let defaultColor = NSColor(calibratedWhite: 0.18, alpha: 0.78).cgColor
        CATransaction.begin()
        CATransaction.setDisableActions(true)
        for bar in activityDotLayers {
            bar.removeAnimation(forKey: "skydiveDotWave")
            bar.removeAnimation(forKey: "skydiveBarWave")
            bar.bounds = CGRect(x: 0, y: 0, width: 3.0, height: 3.0)
            bar.cornerRadius = 1.5
            bar.opacity = 0.72
            bar.backgroundColor = defaultColor
        }
        CATransaction.commit()
    }

    private func buildBannerView() -> NSVisualEffectView {
        let banner = NSVisualEffectView(frame: NSRect(x: 0, y: 0, width: 280, height: 30))
        banner.blendingMode = .behindWindow
        banner.material = .hudWindow
        banner.state = .active
        banner.wantsLayer = true
        banner.layer?.cornerRadius = 15
        banner.layer?.masksToBounds = true
        banner.layer?.borderWidth = 1.0
        banner.layer?.borderColor = NSColor.white.withAlphaComponent(0.16).cgColor

        let label = NSTextField(labelWithString: "")
        label.font = NSFont.systemFont(ofSize: 11.5, weight: .medium)
        label.textColor = .secondaryLabelColor
        label.alignment = .center
        label.frame = NSRect(x: 14, y: 6, width: 252, height: 18)

        banner.addSubview(label)
        self.bannerLabel = label
        return banner
    }

    private func setComposerOpen(_ open: Bool) {
        isComposerOpen = open
        composerField?.isHidden = !open
        stateLabel?.isHidden = open

        let confirmVisible = (confirmShadowView?.isHidden == false)
        if open {
            virtualComposerBuffer.setText(composerField?.stringValue ?? "")
            // Use native AppKit key-window focus on the non-activating NSPanel so
            // the text field shows a crisp blinking caret, supports full IME/Pinyin,
            // and never hijacks global keyboard input when focus leaves the capsule.
            isComposerVirtualMode = false
            updateCapsuleElevation()
            panel?.ignoresMouseEvents = false
            panel?.allowsKeyWindow = true
            panel?.makeKeyAndOrderFront(nil)
            if let field = composerField {
                panel?.makeFirstResponder(field)
            }
            onComposerCaptureStateChanged?(false)
        } else {
            isComposerVirtualMode = false
            onComposerCaptureStateChanged?(false)
            updateCapsuleElevation()
            panel?.allowsKeyWindow = confirmVisible
            panel?.makeFirstResponder(nil)
            if !confirmVisible {
                panel?.resignKey()
            }
        }
        updateSendButtonVisibility()
        layoutCapsuleContents(animated: isVisible)
        refreshMousePassthrough(screenPoint: NSEvent.mouseLocation)
    }

    private func refreshStatusAppearance() {
        let display = Self.compactStatusDisplay(for: currentState, label: lastRawLabel, detail: lastRawDetail)
        stateLabel?.stringValue = display.text
        stateLabel?.font = NSFont.systemFont(ofSize: 13.5, weight: display.isPlaceholder ? .regular : .medium)
        stateLabel?.textColor = display.isPlaceholder
            ? NSColor(calibratedWhite: 0.48, alpha: 1.0)
            : NSColor(calibratedWhite: 0.12, alpha: 1.0)

        let reduceMotion = NSWorkspace.shared.accessibilityDisplayShouldReduceMotion
        let isHiddenOrIdle = !isVisible || (currentState == .idle && !isMicActive && !isSpeaking)
        if isHiddenOrIdle || reduceMotion {
            stopActivityAnimations()
        } else if isMicActive || currentState == .listening {
            applyLiveWaveformBars(level: max(0.14, smoothedAudioLevel))
        } else if isSpeaking {
            // Organic multi-bar breathing wave while TTS is speaking.
            let peaks: [CGFloat] = [8.0, 13.0, 10.5, 8.5]
            let speakColor = NSColor.systemPurple.withAlphaComponent(0.82).cgColor
            for (idx, bar) in activityDotLayers.enumerated() {
                bar.removeAnimation(forKey: "skydiveDotWave")
                bar.backgroundColor = speakColor
                bar.opacity = 0.92
                if bar.animation(forKey: "skydiveBarWave") == nil {
                    let peak = idx < peaks.count ? peaks[idx] : 10.0
                    let anim = CAKeyframeAnimation(keyPath: "bounds.size.height")
                    anim.values = [3.5, peak, 4.5, peak * 0.72, 3.5]
                    anim.duration = 0.88
                    anim.beginTime = CACurrentMediaTime() + Double(idx) * 0.12
                    anim.repeatCount = .infinity
                    anim.timingFunction = CAMediaTimingFunction(name: .easeInEaseOut)
                    bar.add(anim, forKey: "skydiveBarWave")
                }
            }
        } else if currentState == .thinking || currentState == .working || currentState == .waiting {
            // Calm staggered 4-dot breathing pulse while thinking/acting.
            let neutralColor = NSColor(calibratedWhite: 0.18, alpha: 0.78).cgColor
            for (idx, dotLayer) in activityDotLayers.enumerated() {
                dotLayer.removeAnimation(forKey: "skydiveBarWave")
                dotLayer.bounds = CGRect(x: 0, y: 0, width: 3.0, height: 3.0)
                dotLayer.backgroundColor = neutralColor
                if dotLayer.animation(forKey: "skydiveDotWave") == nil {
                    let anim = CABasicAnimation(keyPath: "opacity")
                    anim.fromValue = 0.28
                    anim.toValue = 1.0
                    anim.duration = 0.55
                    anim.beginTime = CACurrentMediaTime() + Double(idx) * 0.11
                    anim.autoreverses = true
                    anim.repeatCount = .infinity
                    anim.timingFunction = CAMediaTimingFunction(name: .easeInEaseOut)
                    dotLayer.add(anim, forKey: "skydiveDotWave")
                }
            }
        } else {
            stopActivityAnimations()
        }

        let showStop = Self.shouldShowStopButton(for: currentState)
        stopButton?.isHidden = !showStop
    }

    private func updateSendButtonVisibility() {
        let text = composerField?.stringValue ?? ""
        let showSend = Self.shouldShowSendButton(composerOpen: isComposerOpen, text: text)
        let wasHidden = sendButton?.isHidden ?? true
        sendButton?.isHidden = !showSend
        if wasHidden != !showSend {
            layoutCapsuleContents(animated: false)
        }
    }

    private func screenVisibleFrame(for screenPoint: CGPoint?) -> CGRect {
        if let pt = screenPoint,
           let screen = NSScreen.screens.first(where: { $0.frame.contains(pt) }) {
            return screen.visibleFrame
        }
        return (NSScreen.main ?? NSScreen.screens.first)?.visibleFrame
            ?? NSRect(x: 0, y: 0, width: 1440, height: 900)
    }

    // Keep the user's anchor intact. On a later click at the displaced position,
    // the original position is available again.
    static func capsuleFrame(_ original: CGRect, avoidingY y: CGFloat, in visible: CGRect) -> CGRect {
        guard y >= original.minY - 4, y <= original.maxY + 4 else { return original }
        let step = original.height + 16
        for offset in [step, -step] {
            let candidate = original.offsetBy(dx: 0, dy: offset)
            if visible.contains(candidate) { return candidate }
        }
        return original
    }

    private func layoutCapsuleContents(animated: Bool) {
        guard let panel, let shadowWrapper = capsuleShadowView else { return }

        let targetWidth = Self.capsuleWidth(isComposerOpen: isComposerOpen, state: currentState)
        let height = Self.capsuleHeight
        let capsuleSize = CGSize(width: targetWidth, height: height)

        let screenOrigin: CGPoint
        if let customOrigin = customCapsuleScreenOrigin {
            let anchorMidX = customCapsuleAnchorMidX ?? (customOrigin.x + targetWidth / 2.0)
            let targetVisible = screenVisibleFrame(for: CGPoint(x: anchorMidX, y: customOrigin.y + height / 2.0))
            screenOrigin = Self.clampedCapsuleOrigin(
                origin: CGPoint(x: anchorMidX - targetWidth / 2.0, y: customOrigin.y),
                capsuleSize: capsuleSize,
                visibleBounds: targetVisible
            )
            customCapsuleScreenOrigin = screenOrigin
        } else if let anchor = currentAnchor, let primaryH = NSScreen.screens.first?.frame.height {
            let appAnchor = OverlayCoordinateHelper.cgPointToAppKitScreen(
                CGPoint(x: anchor.x, y: anchor.y),
                primaryScreenHeight: primaryH
            )
            let targetVisible = screenVisibleFrame(for: appAnchor)
            screenOrigin = Self.clampedCapsuleOrigin(
                origin: CGPoint(x: appAnchor.x - targetWidth / 2.0, y: appAnchor.y + 12.0),
                capsuleSize: capsuleSize,
                visibleBounds: targetVisible
            )
        } else {
            let screenVisible = screenVisibleFrame(for: nil)
            screenOrigin = CGPoint(
                x: screenVisible.midX - targetWidth / 2.0,
                y: screenVisible.minY + 24.0
            )
        }

        var frame = CGRect(origin: screenOrigin, size: capsuleSize)
        if let y = capsuleAvoidanceY {
            frame = Self.capsuleFrame(frame, avoidingY: y, in: screenVisibleFrame(for: screenOrigin))
        }
        let desiredHUDDisplay = Self.selectDisplayFrame(
            containing: CGPoint(x: frame.midX, y: frame.midY),
            screenFrames: NSScreen.screens.map(\.frame)
        )
        if panel.frame != desiredHUDDisplay {
            panel.setFrame(desiredHUDDisplay, display: false)
            rootView?.frame = NSRect(origin: .zero, size: desiredHUDDisplay.size)
            syncPanelFrameToScreens()
        }
        let targetFrame = panel.convertFromScreen(frame)

        let applyFrames: (Bool) -> Void = { useAnimator in
            if useAnimator {
                shadowWrapper.animator().frame = targetFrame
                self.capsuleView?.animator().frame = NSRect(origin: .zero, size: targetFrame.size)
            } else {
                shadowWrapper.frame = targetFrame
                self.capsuleView?.frame = shadowWrapper.bounds
            }

            // Right-to-left cluster inside the single 42pt Codex-style capsule
            var rightCursor = targetWidth - 7.0
            let showStop = Self.shouldShowStopButton(for: self.currentState)
            let showSend = Self.shouldShowSendButton(
                composerOpen: self.isComposerOpen,
                text: self.composerField?.stringValue ?? ""
            )

            self.stopButton?.isHidden = !showStop
            if showStop {
                rightCursor -= 28.0
                self.stopButton?.frame = NSRect(x: rightCursor, y: 7.0, width: 28.0, height: 28.0)
                rightCursor -= 8.0
            }

            self.sendButton?.isHidden = !showSend || showStop
            if showSend && !showStop {
                rightCursor -= 28.0
                self.sendButton?.frame = NSRect(x: rightCursor, y: 7.0, width: 28.0, height: 28.0)
                rightCursor -= 8.0
            }

            let showMic = !showStop && !showSend
            self.micButton?.isHidden = !showMic
            if showMic {
                rightCursor -= 28.0
                self.micButton?.frame = NSRect(x: rightCursor, y: 7.0, width: 28.0, height: 28.0)
                rightCursor -= 6.0
            }

            let showDots = showStop || self.isMicActive || self.isSpeaking
            self.activityDotsView?.isHidden = !showDots
            if showDots {
                rightCursor -= 22.0
                self.activityDotsView?.frame = NSRect(x: rightCursor, y: 13.0, width: 22.0, height: 16.0)
                rightCursor -= 8.0
            }

            let centerX: CGFloat = 18.0
            let centerWidth = max(60.0, rightCursor - centerX)
            self.stateLabel?.frame = NSRect(x: centerX, y: 12.0, width: centerWidth, height: 18.0)
            self.composerField?.frame = NSRect(x: centerX, y: 11.0, width: centerWidth, height: 20.0)
        }

        if animated && !NSWorkspace.shared.accessibilityDisplayShouldReduceMotion {
            NSAnimationContext.runAnimationGroup { ctx in
                ctx.duration = 0.26
                ctx.timingFunction = CAMediaTimingFunction(controlPoints: 0.22, 1.0, 0.36, 1.0)
                ctx.allowsImplicitAnimation = true
                applyFrames(true)
            }
        } else {
            applyFrames(false)
        }

        repositionConfirmPill()
        repositionReplyBubble()
        repositionBanner()
        refreshMousePassthrough(screenPoint: NSEvent.mouseLocation)
        refreshCachedOverlayRectsOnMain()
    }

    private func computeReplyOrigin(forSize replySize: CGSize) -> CGPoint? {
        guard let panel, let capsule = capsuleShadowView else { return nil }
        let capsuleMidScreen = CGPoint(
            x: panel.frame.origin.x + capsule.frame.midX,
            y: panel.frame.origin.y + capsule.frame.midY
        )
        let screenVisible = screenVisibleFrame(for: capsuleMidScreen)
        let localVisible = CGRect(
            x: screenVisible.origin.x - panel.frame.origin.x,
            y: screenVisible.origin.y - panel.frame.origin.y,
            width: screenVisible.width,
            height: screenVisible.height
        )
        return Self.clampedReplyOrigin(
            capsuleFrame: capsule.frame,
            replySize: replySize,
            visibleBounds: localVisible
        )
    }

    private func repositionReplyBubble() {
        guard let reply = replyShadowView,
              let origin = computeReplyOrigin(forSize: reply.frame.size) else { return }
        reply.setFrameOrigin(origin)
    }

    private func repositionConfirmPill() {
        guard let panel, let capsule = capsuleShadowView, let confirm = confirmShadowView else { return }
        let capsuleMidScreen = CGPoint(
            x: panel.frame.origin.x + capsule.frame.midX,
            y: panel.frame.origin.y + capsule.frame.midY
        )
        let screenVisible = screenVisibleFrame(for: capsuleMidScreen)
        let localVisible = CGRect(
            x: screenVisible.origin.x - panel.frame.origin.x,
            y: screenVisible.origin.y - panel.frame.origin.y,
            width: screenVisible.width,
            height: screenVisible.height
        )
        let origin = Self.clampedConfirmOrigin(
            capsuleFrame: capsule.frame,
            confirmSize: confirm.frame.size,
            visibleBounds: localVisible
        )
        confirm.setFrameOrigin(origin)
    }

    private func repositionBanner() {
        guard let panel, let banner = bannerView else { return }
        let screenVisible = (NSScreen.main ?? NSScreen.screens.first)?.visibleFrame
            ?? NSRect(x: 0, y: 0, width: 1440, height: 900)
        let sx = screenVisible.midX - banner.frame.width / 2
        let sy = screenVisible.maxY - banner.frame.height - 18
        banner.setFrameOrigin(NSPoint(x: sx - panel.frame.origin.x, y: sy - panel.frame.origin.y))
    }

    private func cgPointToOverlayView(_ cgPoint: CGPoint) -> CGPoint? {
        guard let panel, let primaryH = NSScreen.screens.first?.frame.height else { return nil }
        let appPt = OverlayCoordinateHelper.cgPointToAppKitScreen(cgPoint, primaryScreenHeight: primaryH)
        return CGPoint(x: appPt.x - panel.frame.origin.x, y: appPt.y - panel.frame.origin.y)
    }

    private func installMouseMonitors() {
        globalMouseMonitor = NSEvent.addGlobalMonitorForEvents(
            matching: [.mouseMoved, .leftMouseDown, .rightMouseDown, .otherMouseDown]
        ) { [weak self] event in
            guard let self else { return }
            let pt = NSEvent.mouseLocation
            self.refreshMousePassthrough(screenPoint: pt)
            if event.type != .mouseMoved && self.isComposerOpen {
                if let panel = self.panel, let capsule = self.capsuleShadowView, !capsule.isHidden {
                    let localPt = NSPoint(x: pt.x - panel.frame.origin.x, y: pt.y - panel.frame.origin.y)
                    if !capsule.frame.contains(localPt) {
                        self.setComposerOpen(false)
                    }
                } else {
                    self.setComposerOpen(false)
                }
            }
        }
        localMouseMonitor = NSEvent.addLocalMonitorForEvents(matching: [.mouseMoved, .leftMouseDown]) { [weak self] event in
            self?.refreshMousePassthrough(screenPoint: NSEvent.mouseLocation)
            return event
        }
        workspaceActivateObserver = NSWorkspace.shared.notificationCenter.addObserver(
            forName: NSWorkspace.didActivateApplicationNotification,
            object: nil,
            queue: .main
        ) { [weak self] _ in
            guard let self, self.isComposerOpen else { return }
            self.setComposerOpen(false)
        }
        if let panel = self.panel {
            panelResignKeyObserver = NotificationCenter.default.addObserver(
                forName: NSWindow.didResignKeyNotification,
                object: panel,
                queue: .main
            ) { [weak self] _ in
                guard let self, self.isComposerOpen else { return }
                self.setComposerOpen(false)
            }
        }
        screenParamsObserver = NotificationCenter.default.addObserver(
            forName: NSApplication.didChangeScreenParametersNotification,
            object: nil,
            queue: .main
        ) { [weak self] _ in
            guard let self else { return }
            self.syncPanelFrameToScreens()
            self.layoutCapsuleContents(animated: false)
        }
    }

    private func refreshMousePassthrough(screenPoint: NSPoint) {
        guard let panel else { return }
        if isDraggingCapsule {
            panel.ignoresMouseEvents = false
            return
        }
        let localPt = NSPoint(
            x: screenPoint.x - panel.frame.origin.x,
            y: screenPoint.y - panel.frame.origin.y
        )
        var interactive = false
        for view in [capsuleShadowView, confirmShadowView] {
            if let view, !view.isHidden, view.frame.contains(localPt) {
                interactive = true
                break
            }
        }
        let hoveredCapsule = (capsuleShadowView != nil && capsuleShadowView?.isHidden == false && capsuleShadowView!.frame.contains(localPt))
        if hoveredCapsule != isCapsuleHovered {
            isCapsuleHovered = hoveredCapsule
            updateCapsuleElevation()
        }
        if let confirmShadowView, !confirmShadowView.isHidden {
            isConfirmHovered = confirmShadowView.frame.contains(localPt)
        }
        panel.ignoresMouseEvents = !interactive
    }

    private func tickConfirmCountdown() {
        guard !isConfirmHovered else { return }
        confirmRemainingSeconds -= 1
        if confirmRemainingSeconds <= 0 {
            dismissConfirmPill(sendResponse: true, approved: false)
        } else {
            confirmCountdownLabel?.stringValue = "\(confirmRemainingSeconds)s"
        }
    }

    private func dismissConfirmPill(sendResponse: Bool, approved: Bool = false) {
        confirmTimer?.invalidate()
        confirmTimer = nil
        confirmShadowView?.isHidden = true
        let id = activeConfirmId
        activeConfirmId = nil
        panel?.allowsKeyWindow = (isComposerOpen && !isComposerVirtualMode)
        if !isComposerOpen || isComposerVirtualMode {
            panel?.makeFirstResponder(nil)
            panel?.resignKey()
        }
        refreshMousePassthrough(screenPoint: NSEvent.mouseLocation)
        refreshCachedOverlayRectsOnMain()
        if sendResponse, let id {
            onConfirmResponse?(id, approved)
        }
    }

    private func colorForState(_ state: BuddyState) -> NSColor {
        switch state {
        case .idle: return NSColor.systemPurple.withAlphaComponent(0.75)
        case .listening: return .systemBlue
        case .thinking: return .systemPurple
        case .working: return .systemGreen
        case .waiting, .paused: return .systemOrange
        case .error: return .systemRed
        case .done: return .systemTeal
        }
    }

    // MARK: - Actions

    @objc private func onMicClicked() {
        onToggleMic?()
    }

    @objc private func onStopClicked() {
        onStop?()
    }

    @objc private func onComposerSubmitClicked() {
        submitComposerText()
    }

    @objc private func onConfirmCancel() {
        dismissConfirmPill(sendResponse: true, approved: false)
    }

    @objc private func onConfirmNow() {
        dismissConfirmPill(sendResponse: true, approved: true)
    }

    public func controlTextDidChange(_ obj: Notification) {
        updateSendButtonVisibility()
    }

    public func control(_ control: NSControl, textView: NSTextView, doCommandBy commandSelector: Selector) -> Bool {
        if commandSelector == #selector(NSResponder.insertNewline(_:)) {
            if textView.hasMarkedText() {
                return false
            }
            submitComposerText()
            return true
        }
        if commandSelector == #selector(NSResponder.cancelOperation(_:)) {
            if !Self.shouldShowStopButton(for: currentState), let dismiss = onRequestDismissCapsule {
                dismiss()
            } else {
                setComposerOpen(false)
            }
            return true
        }
        return false
    }

    private func submitComposerText() {
        guard let field = composerField else { return }
        let text = field.stringValue.trimmingCharacters(in: .whitespacesAndNewlines)
        guard !text.isEmpty else { return }
        field.stringValue = ""
        virtualComposerBuffer.clear()
        capsuleAvoidanceY = nil
        hideReplyBubbleImmediate()
        setComposerOpen(false)
        onSubmitText?(text)
    }
}
