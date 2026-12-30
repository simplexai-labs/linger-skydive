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
    private(set) var turnActive = false
    private var lastSegment: String?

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
        turnActive = false
        lastSegment = nil
    }

    var hasExplicitReply: Bool { lastSegment != nil }
    var canAutoHide: Bool { (isError || !turnActive) && !targetText.isEmpty && !hasMoreToReveal }

    func startsNewTurn(on state: BuddyState) -> Bool {
        state == .thinking && !turnActive
    }

    mutating func beginTurn() {
        reset()
        turnActive = true
    }

    mutating func endTurn() {
        turnActive = false
    }

    // Both say and ink.draw(answer) may extend a previous fragment or
    // contribute a new paragraph. Keep the same reveal and scroll position.
    mutating func updateSegment(_ text: String) -> UpdateAction {
        let part = text.trimmingCharacters(in: .whitespacesAndNewlines)
        guard !part.isEmpty else { return .unchanged }
        guard turnActive else { return updateTarget(part, isError: false) }
        var next = part
        if let lastSegment, !part.hasPrefix(targetText) {
            if part == lastSegment { return .unchanged }
            if part.hasPrefix(lastSegment) {
                next = String(targetText.dropLast(lastSegment.count)) + part
            } else {
                next = targetText + "\n" + part
            }
        }
        lastSegment = part
        return updateTarget(next, isError: false)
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
        if isError || self.isError != isError {
            lastSegment = nil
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

private extension BuddyState {
    func isTerminalPause(detail: String?) -> Bool {
        self == .paused && (detail == "stagnant_ui_loop" || detail == "action_mode_required")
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

        // The planner has already ended these turns. Keep the original label
        // for the reply while returning the launcher to an editable state.
        var taskState: BuddyState {
            state.isTerminalPause(detail: detail) ? .idle : state
        }

        func forDisplay(allowText: Bool) -> Self {
            allowText ? self : Self(state: taskState, label: taskState.rawValue.capitalized, detail: nil)
        }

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
private final class AnnotationPanel: NSPanel {
    override var canBecomeKey: Bool { false }
    override var canBecomeMain: Bool { false }
    override func constrainFrameRect(_ frameRect: NSRect, to screen: NSScreen?) -> NSRect { frameRect }
}

/// Keep input in a local window. The full desktop can receive drawing and
/// pointer feedback, but must never receive a mouse event or keyboard focus.
public final class OverlayPanel: NSPanel {
    let canvas: NSPanel = AnnotationPanel(contentRect: .zero,
        styleMask: [.borderless, .nonactivatingPanel], backing: .buffered, defer: false)
    let controls = NSView(frame: .zero)
    private var fittingControls = false
    private var flightBounds: CGRect?

    func resizeCanvas(_ rect: CGRect) {
        if canvas.frame != rect { canvas.setFrame(rect, display: false) }
        controls.setFrameSize(rect.size)
    }

    func fitControls(_ anchor: CGRect) {
        guard !fittingControls, !anchor.isEmpty else { return }
        fittingControls = true
        defer { fittingControls = false }
        // Leave room for the animated transition to the 429-point editor,
        // including the 40-point shadow, without resizing at every keystroke.
        let width = max(anchor.width, OverlayWindowController.expandedComposerWidth)
        var area = CGRect(x: (anchor.midX - width / 2).rounded(), y: anchor.minY,
                          width: width, height: anchor.height)
        for view in controls.subviews where !view.isHidden && !view.frame.isEmpty {
            area = area.union(view.frame)
        }
        if let flightBounds { area = area.union(flightBounds) }
        let box = area.insetBy(dx: -40, dy: -40).integral.intersection(controls.bounds)
        guard !box.isEmpty else { return }
        let screen = canvas.convertToScreen(box)
        guard frame != screen || controls.frame.origin != CGPoint(x: -box.minX, y: -box.minY) else { return }
        CATransaction.begin()
        CATransaction.setDisableActions(true)
        controls.setFrameOrigin(CGPoint(x: -box.minX, y: -box.minY))
        if frame != screen { setFrame(screen, display: false) }
        CATransaction.commit()
    }

    func includeFlight(_ point: CGPoint?, anchor: CGRect) {
        flightBounds = point.map { CGRect(x: $0.x - 48, y: $0.y - 48, width: 96, height: 96) }
        fitControls(anchor)
    }

    public override func orderOut(_ sender: Any?) {
        canvas.orderOut(sender)
        flightBounds = nil
        super.orderOut(sender)
    }

    public var allowsKeyWindow: Bool = false
    var virtualFocus = false
    public override var isKeyWindow: Bool { virtualFocus || super.isKeyWindow }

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
        GlassBackdrop(frame: frame, cornerRadius: cornerRadius, showBorder: showBorder)
    }
}

final class GlassBackdrop: NSView {
    private let effect: NSView
    private let showBorder: Bool
    private var reduced = false

    init(frame: CGRect, cornerRadius: CGFloat, showBorder: Bool, effectOpacity: CGFloat = 1) {
        effect = Self.makeEffect(cornerRadius: cornerRadius)
        self.showBorder = showBorder
        super.init(frame: frame)
        autoresizingMask = [.width, .height]
        wantsLayer = true
        layer?.cornerRadius = cornerRadius
        layer?.masksToBounds = true
        effect.frame = bounds
        effect.alphaValue = effectOpacity
        effect.autoresizingMask = [.width, .height]
        addSubview(effect)
        NSWorkspace.shared.notificationCenter.addObserver(self, selector: #selector(displayChanged),
            name: NSWorkspace.accessibilityDisplayOptionsDidChangeNotification, object: nil)
        displayChanged()
        applySurfaceContrast()
    }

    required init?(coder: NSCoder) { nil }

    @objc private func displayChanged() {
        setReducedTransparency(NSWorkspace.shared.accessibilityDisplayShouldReduceTransparency)
    }

    func setReducedTransparency(_ enabled: Bool) {
        reduced = enabled
        effect.isHidden = enabled
        applySurfaceContrast()
        needsDisplay = true
    }

    override func viewDidMoveToWindow() {
        super.viewDidMoveToWindow()
        applySurfaceContrast()
    }

    override func viewDidChangeEffectiveAppearance() {
        super.viewDidChangeEffectiveAppearance()
        applySurfaceContrast()
        needsDisplay = true
    }

    private func applySurfaceContrast() {
        let dark = effectiveAppearance.bestMatch(from: [.darkAqua, .aqua]) == .darkAqua
        let surface = dark
            ? NSColor(srgbRed: 0.11, green: 0.12, blue: 0.15, alpha: reduced ? 0.96 : 0.78)
            : NSColor(srgbRed: 0.985, green: 0.985, blue: 0.992, alpha: reduced ? 0.98 : 0.84)
        layer?.backgroundColor = surface.cgColor
        if showBorder {
            layer?.borderWidth = 1
            layer?.borderColor = (dark
                ? NSColor.white.withAlphaComponent(0.18)
                : NSColor.black.withAlphaComponent(0.10)).cgColor
        }
        #if canImport(AppKit, _version: 2600)
        if #available(macOS 26.0, *), let glass = effect as? NSGlassEffectView {
            glass.tintColor = dark
                ? NSColor(srgbRed: 0.11, green: 0.12, blue: 0.15, alpha: 0.72)
                : NSColor(srgbRed: 0.985, green: 0.985, blue: 0.992, alpha: 0.76)
        }
        #endif
    }

    override func draw(_ dirtyRect: NSRect) {
        guard reduced, let radius = layer?.cornerRadius else { return }
        let dark = effectiveAppearance.bestMatch(from: [.darkAqua, .aqua]) == .darkAqua
        (dark
            ? NSColor(srgbRed: 0.11, green: 0.12, blue: 0.15, alpha: 1)
            : NSColor(srgbRed: 0.985, green: 0.985, blue: 0.992, alpha: 1)).setFill()
        NSBezierPath(roundedRect: bounds, xRadius: radius, yRadius: radius).fill()
    }

    private static func makeEffect(cornerRadius: CGFloat) -> NSView {
        #if canImport(AppKit, _version: 2600)
        if #available(macOS 26.0, *) {
            let glass = NSGlassEffectView(frame: .zero)
            glass.cornerRadius = cornerRadius
            return glass
        }
        #endif
        let fx = NSVisualEffectView(frame: .zero)
        fx.blendingMode = .behindWindow
        fx.material = .hudWindow
        fx.state = .active
        return fx
    }
}

@available(macOS 14.0, *)
public final class InkLayerView: NSView {
    private struct StreamingAnnotation {
        let container: CALayer
        let shapeLayer: CAShapeLayer
        let textLayer: CATextLayer
        var points: [CGPoint]
        var text: String
    }

    private let annotations = InkPresentation()
    var onReplyFramesChanged: (() -> Void)? {
        didSet { annotations.onReplyFramesChanged = onReplyFramesChanged }
    }
    var onActiveAnnotationsChanged: (() -> Void)? {
        didSet { annotations.onActiveAnnotationsChanged = onActiveAnnotationsChanged }
    }
    var replyFrames: [CGRect] { annotations.replyFrames }
    public var activeAnnotationCount: Int { annotations.activeAnnotationCount + streaming.count }
    var suppressesCloseButton: Bool {
        get { annotations.suppressesCloseButton }
        set { annotations.suppressesCloseButton = newValue }
    }
    var isCloseButtonVisibleForTesting: Bool { annotations.isCloseButtonVisibleForTesting }

    func hideCloseButtonForActuation() {
        annotations.hideCloseButtonForActuation()
    }

    func refreshCloseButtonForTesting(cursorOverride: CGPoint? = nil) {
        annotations.refreshCloseButtonForTesting(cursorOverride: cursorOverride)
    }

    /// A completed short answer belongs to its underlying window, just as a
    /// circle does. Keep it vector-backed, non-interactive and out of capture.
    func keepReply(_ text: String, frame: CGRect, owner: InkTracking) {
        guard let window, let primary = NSScreen.screens.first,
              let windows = InkWindow.visible() else { return }
        let center = window.convertPoint(toScreen: NSPoint(x: frame.midX, y: frame.midY))
        let anchor = CGPoint(x: center.x, y: primary.frame.height - center.y)
        guard let screen = NSScreen.screens.first(where: { $0.frame.contains(center) }),
              owner.sharesSurface(with: InkTracking(anchor: anchor, windows: windows)),
              owner.translation(in: windows) == .zero else { return }
        let display = window.convertFromScreen(screen.frame)
        annotations.makeRoomForReply(in: display)
        let container = CALayer()
        container.name = "compactReply"
        container.frame = frame
        let light = effectiveAppearance.bestMatch(from: [.aqua, .darkAqua]) == .aqua
        let shape = CAShapeLayer()
        let radius = frame.height * 0.5
        shape.path = CGPath(roundedRect: container.bounds, cornerWidth: radius, cornerHeight: radius, transform: nil)
        shape.fillColor = (light ? NSColor.white : .black).cgColor
        shape.shadowColor = NSColor.black.cgColor
        shape.shadowOpacity = 0.14
        shape.shadowRadius = 8
        shape.shadowOffset = CGSize(width: 0, height: -2)
        let label = CATextLayer()
        label.contentsScale = screen.backingScaleFactor
        label.string = NSAttributedString(string: text, attributes: [
            .font: NSFont.systemFont(ofSize: 20, weight: .medium), .foregroundColor: light ? NSColor.black : .white
        ])
        label.alignmentMode = .center
        label.frame = container.bounds.insetBy(dx: 3, dy: 8)
        container.addSublayer(shape)
        container.addSublayer(label)
        annotations.present(container, in: self, anchor: anchor, ttl: 300, display: display)
        onReplyFramesChanged?()
    }
    private var streaming: [String: StreamingAnnotation] = [:]

    public override init(frame frameRect: NSRect) {
        super.init(frame: frameRect)
        wantsLayer = true
        layer?.masksToBounds = false
    }

    public required init?(coder: NSCoder) { nil }

    public func addAnnotation(payload: InkDrawPayload, viewRect: CGRect, endPoint: CGPoint?,
                              clipRect: CGRect?, viewPoints: [CGPoint] = []) {
        guard payload.rect.count == 4, payload.rect.allSatisfy(\.isFinite) else { return }
        let shape = payload.shape.lowercased()
        let ttl = Double(payload.ttlMs) / 1000
        var anchor = CGPoint(x: payload.rect[0] + payload.rect[2] / 2, y: payload.rect[1] + payload.rect[3] / 2)
        if let end = payload.end, end.count == 2, (shape == "arrow" || shape == "line") {
            anchor = CGPoint(x: end[0], y: end[1])
        } else if let first = payload.points?.first, first.count == 2 {
            anchor = CGPoint(x: first[0], y: first[1])
        }
        let container = CALayer()
        container.frame = bounds
        if let clipRect {
            let mask = CAShapeLayer()
            mask.frame = container.bounds
            mask.path = CGPath(rect: clipRect, transform: nil)
            container.mask = mask
        }

        let strokeColor = parseHexColor(payload.color) ?? (shape == "circle"
            ? NSColor(srgbRed: 1, green: 214 / 255, blue: 68 / 255, alpha: 1)
            : NSColor.systemPurple)
        let shapeLayer = CAShapeLayer()
        shapeLayer.strokeColor = strokeColor.cgColor
        shapeLayer.lineWidth = 3.0
        shapeLayer.lineCap = .round
        shapeLayer.lineJoin = .round

        switch shape {
        case "ink":
            guard let tool = payload.tool else { return }
            let display = (clipRect ?? bounds).intersection(bounds)
            guard !display.isEmpty else { return }
            if tool == "bg" {
                annotations.background(in: self, display: display, enabled: payload.gesture == "on",
                                       color: parseHexColor(payload.color), ttl: ttl)
                return
            }
            if tool == "selection" {
                annotations.editSelection(in: self, gesture: payload.gesture, points: viewPoints, display: display, ttl: ttl)
                return
            }
            let points = annotations.stroke(viewPoints, tool: tool, phase: payload.gesture, display: display)
            guard !points.isEmpty else { return }
            if tool == "eraser" {
                annotations.erase(points, anchor: anchor)
                return
            }
            guard let raster = RasterInkSurface(tool: tool, points: points, text: payload.text,
                                                color: parseHexColor(payload.color), clip: display,
                                                backingScale: window?.backingScaleFactor ?? 2) else { return }
            container.addSublayer(raster.layer)
            annotations.present(container, in: self, anchor: anchor, ttl: ttl, raster: raster, display: display)
            return
        case "platter":
            guard let text = payload.text, !text.isEmpty else { return }
            annotations.present(container, in: self, anchor: anchor, ttl: ttl, platterText: text, display: clipRect)
            return
        case "fill":
            shapeLayer.strokeColor = nil
            shapeLayer.fillColor = strokeColor.withAlphaComponent(0.32).cgColor
            shapeLayer.path = CGPath(rect: viewRect, transform: nil)
        case "line", "polyline", "arc", "circle":
            let path = CGMutablePath()
            shapeLayer.fillColor = nil
            if shape == "circle" {
                shapeLayer.lineWidth = 2
                if viewRect.width > 1.25 * viewRect.height {
                    // Trace the line in a single stroke, leaving room for
                    // the first and last glyphs and a slight overlap.
                    let r = min(viewRect.width * 0.31, viewRect.height * 0.78)
                    func point(_ x: CGFloat, _ y: CGFloat) -> CGPoint {
                        CGPoint(x: viewRect.minX + x, y: viewRect.minY + y * viewRect.height)
                    }
                    let w = viewRect.width
                    path.move(to: point(r * 0.05, 0.48))
                    path.addCurve(to: point(r, 0.92), control1: point(0.05 * r, 0.72), control2: point(0.4 * r, 0.88))
                    path.addCurve(to: point(w - r, 0.96), control1: point(w * 0.38, 0.98), control2: point(w * 0.59, 1.02))
                    path.addCurve(to: point(w, 0.53), control1: point(w - r / 3, 0.91), control2: point(w, 0.76))
                    path.addCurve(to: point(w - r, 0.08), control1: point(w, 0.25), control2: point(w - r / 3, 0.11))
                    path.addCurve(to: point(r, 0.06), control1: point(w * 0.61, -0.01), control2: point(w * 0.39, 0.01))
                    path.addCurve(to: point(0, 0.56), control1: point(r / 4, 0.14), control2: point(0, 0.30))
                } else {
                    path.addEllipse(in: viewRect)
                }
            } else if shape == "arc" {
                guard let angles = payload.angles, angles.count == 2, angles.allSatisfy({ abs($0) <= 360 }) else { return }
                let transform = CGAffineTransform(translationX: viewRect.midX, y: viewRect.midY)
                    .scaledBy(x: viewRect.width / 2, y: viewRect.height / 2)
                path.addArc(center: .zero, radius: 1, startAngle: -angles[0] * .pi / 180,
                            endAngle: -angles[1] * .pi / 180, clockwise: true, transform: transform)
            } else if shape == "line", let endPoint {
                path.move(to: CGPoint(x: viewRect.minX, y: viewRect.maxY))
                path.addLine(to: endPoint)
            } else if viewPoints.count >= 2 {
                path.addLines(between: viewPoints)
            } else { return }
            shapeLayer.path = path
            let animation = CABasicAnimation(keyPath: "strokeEnd")
            animation.fromValue = 0
            animation.toValue = 1
            animation.duration = min(0.8, max(0.15, hypot(path.boundingBox.width, path.boundingBox.height) / 1100))
            animation.timingFunction = CAMediaTimingFunction(name: .easeInEaseOut)
            shapeLayer.add(animation, forKey: "inkMotion")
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
        case "label" where payload.tool == "no_bg":
            shapeLayer.strokeColor = nil
            shapeLayer.fillColor = nil
            shapeLayer.path = CGPath(ellipseIn: viewRect, transform: nil)
        default: // label / point
            shapeLayer.fillColor = strokeColor.withAlphaComponent(0.10).cgColor
            shapeLayer.path = CGPath(ellipseIn: viewRect, transform: nil)
        }

        container.addSublayer(shapeLayer)

        let backing = window?.backingScaleFactor ?? 2
        var caption = payload.text ?? ""
        if shape == "step" {
            let parts = caption.split(separator: ".", maxSplits: 1, omittingEmptySubsequences: false)
            if let number = parts.first, Int(number) != nil {
                let badge = CGRect(x: viewRect.midX - 14, y: viewRect.midY - 9, width: 28, height: 18)
                container.addSublayer(InkCaption.text(String(number), in: badge, color: .white, scale: backing, badge: true))
                caption = parts.count == 2 ? parts[1].trimmingCharacters(in: .whitespaces) : ""
            }
        }
        if !caption.isEmpty {
            let pill = CALayer()
            let captionTarget: CGRect
            if (shape == "arrow" || shape == "line"), let endPoint {
                captionTarget = CGRect(x: endPoint.x, y: endPoint.y, width: 1, height: 1)
            } else {
                captionTarget = viewRect
            }
            let frame = InkCaption.frame(text: caption, target: captionTarget, display: clipRect ?? bounds)
            let noBgLabel = (shape == "label" && payload.tool == "no_bg")
            pill.frame = frame
            pill.backgroundColor = noBgLabel ? NSColor.clear.cgColor : strokeColor.withAlphaComponent(0.94).cgColor
            pill.cornerRadius = min(12, frame.height / 2)
            pill.cornerCurve = .continuous
            pill.addSublayer(InkCaption.text(caption, in: pill.bounds.insetBy(dx: 8, dy: 4),
                                             color: noBgLabel ? strokeColor : .white, scale: backing))
            container.addSublayer(pill)
        }
        annotations.present(container, in: self, anchor: anchor, ttl: ttl, display: clipRect)
    }

    public func clearAll() {
        annotations.clear()
        clearPreviews()
    }

    fileprivate func clearPreviews() {
        let hadStreaming = !streaming.isEmpty
        for item in streaming.values {
            item.container.removeFromSuperlayer()
        }
        streaming.removeAll()
        if hadStreaming {
            onActiveAnnotationsChanged?()
        }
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
            current.textLayer.isWrapped = true
            current.textLayer.frame = InkCaption.frame(
                text: current.text, target: CGRect(origin: anchor, size: CGSize(width: 1, height: 1)), display: bounds
            )
        } else if commandType == "label" && !current.text.isEmpty {
            current.textLayer.isHidden = false
        }

        streaming[commandId] = current
        onActiveAnnotationsChanged?()
    }

    public func cancelStreamingAnnotation(commandId: String) {
        if let entry = streaming.removeValue(forKey: commandId) {
            entry.container.removeFromSuperlayer()
            onActiveAnnotationsChanged?()
        }
    }

    public func finalizeStreamingAnnotation(commandId: String, ttlSeconds: TimeInterval = 3.5) {
        guard let entry = streaming.removeValue(forKey: commandId) else { return }
        var anchor: CGPoint?
        if let point = entry.points.last, let window, let h = NSScreen.screens.first?.frame.height {
            let screen = window.convertPoint(toScreen: convert(point, to: nil))
            anchor = CGPoint(x: screen.x, y: h - screen.y)
        }
        annotations.present(entry.container, in: self, anchor: anchor, ttl: ttlSeconds)
        onActiveAnnotationsChanged?()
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

/// Keep the hit area fixed while the face changes on hover and press.
private final class ComposerActionButton: NSButton {
    enum Glyph { case send, stop }
    private let glyph: Glyph
    private var hovered = false { didSet { needsDisplay = true } }

    init(_ glyph: Glyph, target: AnyObject, action: Selector) {
        self.glyph = glyph
        super.init(frame: NSRect(x: 0, y: 0, width: 24, height: 24))
        self.target = target
        self.action = action
        isBordered = false
        title = ""
        imagePosition = .imageOnly
        setAccessibilityLabel(glyph == .send ? "Send" : "Stop")
        if glyph == .send {
            image = NSImage(systemSymbolName: "arrow.up", accessibilityDescription: nil)?
                .withSymbolConfiguration(.init(pointSize: 12, weight: .bold))
            contentTintColor = .textBackgroundColor
        }
        addTrackingArea(NSTrackingArea(rect: .zero, options: [.activeAlways, .mouseEnteredAndExited,
            .inVisibleRect], owner: self, userInfo: nil))
    }

    required init?(coder: NSCoder) { nil }
    override func acceptsFirstMouse(for event: NSEvent?) -> Bool { true }
    override func hitTest(_ point: NSPoint) -> NSView? {
        guard !isHidden, frame.contains(point) else { return nil }
        return self
    }
    override func mouseEntered(with event: NSEvent) { hovered = true }
    override func mouseExited(with event: NSEvent) { hovered = false }
    override func viewDidChangeEffectiveAppearance() {
        super.viewDidChangeEffectiveAppearance()
        needsDisplay = true
    }

    override func draw(_ dirtyRect: NSRect) {
        let dark = effectiveAppearance.bestMatch(from: [.darkAqua, .aqua]) == .darkAqua
        let alpha: CGFloat = !isEnabled ? 0.4 : (isHighlighted ? 0.68 : (hovered ? 0.86 : 1))
        NSColor(calibratedWhite: dark ? 1 : 0.04, alpha: alpha).setFill()
        let path = NSBezierPath(ovalIn: bounds)
        if glyph == .stop {
            // The middle of the stop sign shows the same glass as its surroundings.
            path.windingRule = .evenOdd
            path.append(NSBezierPath(roundedRect: bounds.insetBy(dx: 7.5, dy: 7.5), xRadius: 2, yRadius: 2))
        }
        path.fill()
        if glyph == .send { super.draw(dirtyRect) }
    }
}

/// Interactive left-side recording indicator replacing the "Control computer"
/// placeholder during live voice capture. Displays a subtle active-mic indicator
/// + 3 placeholder-gray sequentially flashing dots while active, and freezes
/// the dots with a `mic.slash` glyph when muted. Clicking toggles mute/unmute.
private final class RecordingDotsButton: NSButton {
    enum Mode: Equatable {
        case active
        case connecting
        case muted
    }

    private let layerHostView = NSView()
    private let liveHaloLayer = CALayer()
    private let liveDotLayer = CALayer()
    private let mutedIconView = NSImageView()
    private var dotLayers: [CALayer] = []
    private var currentMode: Mode = .muted
    private var currentReducedMotion = true

    private static let placeholderGray = NSColor(srgbRed: 0.44, green: 0.46, blue: 0.50, alpha: 1.0)
    private static let liveGreen = NSColor(srgbRed: 0.13, green: 0.77, blue: 0.37, alpha: 1.0)
    private static let connectingGray = NSColor(srgbRed: 0.55, green: 0.58, blue: 0.63, alpha: 0.85)
    private static let activeWaveOpacities: [Float] = [0.95, 0.56, 0.28]

    init(target: AnyObject, action: Selector) {
        super.init(frame: NSRect(x: 0, y: 0, width: 58, height: 28))
        self.target = target
        self.action = action
        isBordered = false
        title = ""
        setAccessibilityIdentifier("skydive.recording.indicator")

        // Use a dedicated layer-hosting child NSView so NSButtonCell never
        // discards or delays creation of the dot/halo CALayers.
        layerHostView.frame = bounds
        layerHostView.autoresizingMask = [.width, .height]
        let hostLayer = CALayer()
        layerHostView.layer = hostLayer
        layerHostView.wantsLayer = true
        addSubview(layerHostView)

        liveHaloLayer.bounds = CGRect(x: 0, y: 0, width: 12, height: 12)
        liveHaloLayer.cornerRadius = 6
        liveHaloLayer.backgroundColor = Self.liveGreen.withAlphaComponent(0.28).cgColor
        liveHaloLayer.position = CGPoint(x: 6, y: 14)
        hostLayer.addSublayer(liveHaloLayer)

        liveDotLayer.bounds = CGRect(x: 0, y: 0, width: 6, height: 6)
        liveDotLayer.cornerRadius = 3
        liveDotLayer.backgroundColor = Self.liveGreen.cgColor
        liveDotLayer.position = CGPoint(x: 6, y: 14)
        hostLayer.addSublayer(liveDotLayer)

        mutedIconView.frame = NSRect(x: 0, y: 7, width: 14, height: 14)
        mutedIconView.imageScaling = .scaleProportionallyDown
        mutedIconView.image = NSImage(systemSymbolName: "mic.slash", accessibilityDescription: "Microphone muted")?
            .withSymbolConfiguration(.init(pointSize: 11.5, weight: .medium))
        mutedIconView.contentTintColor = Self.placeholderGray
        mutedIconView.isHidden = true
        addSubview(mutedIconView)

        for idx in 0..<3 {
            let dot = CALayer()
            dot.bounds = CGRect(x: 0, y: 0, width: 4.5, height: 4.5)
            dot.cornerRadius = 2.25
            dot.backgroundColor = Self.placeholderGray.cgColor
            dot.position = CGPoint(x: 19.0 + CGFloat(idx) * 7.5, y: 14.0)
            hostLayer.addSublayer(dot)
            dotLayers.append(dot)
        }
    }

    required init?(coder: NSCoder) { nil }
    override func acceptsFirstMouse(for event: NSEvent?) -> Bool { true }
    override func hitTest(_ point: NSPoint) -> NSView? {
        guard !isHidden, frame.contains(point) else { return nil }
        return self
    }

    var isAnimatingDotsForTesting: Bool {
        dotLayers.contains { $0.animation(forKey: "skydiveRecordingDotPulse") != nil }
    }

    var isMutedGlyphVisibleForTesting: Bool {
        !mutedIconView.isHidden
    }

    var isLiveIndicatorVisibleForTesting: Bool {
        !liveDotLayer.isHidden
    }

    func update(mode: Mode, audioLevel: CGFloat, reducedMotion: Bool) {
        let modeChanged = (mode != currentMode) || (reducedMotion != currentReducedMotion)
        currentMode = mode
        currentReducedMotion = reducedMotion

        let dotsOriginX: CGFloat = (mode == .muted) ? 21.0 : 18.5
        CATransaction.begin()
        CATransaction.setDisableActions(true)
        for (idx, dot) in dotLayers.enumerated() {
            dot.position = CGPoint(x: dotsOriginX + CGFloat(idx) * 7.5, y: 14.0)
            dot.backgroundColor = Self.placeholderGray.cgColor
        }

        switch mode {
        case .active:
            mutedIconView.isHidden = true
            liveDotLayer.isHidden = false
            liveDotLayer.backgroundColor = Self.liveGreen.cgColor
            liveHaloLayer.isHidden = false
            let clamped = max(0, min(1, audioLevel))
            let haloScale = 1.0 + clamped * 0.72
            liveHaloLayer.transform = CATransform3DMakeScale(haloScale, haloScale, 1.0)
            liveHaloLayer.opacity = Float(0.30 + clamped * 0.45)
        case .connecting:
            mutedIconView.isHidden = true
            liveDotLayer.isHidden = false
            liveDotLayer.backgroundColor = Self.connectingGray.cgColor
            liveHaloLayer.isHidden = true
        case .muted:
            mutedIconView.isHidden = false
            liveDotLayer.isHidden = true
            liveHaloLayer.isHidden = true
        }
        CATransaction.commit()

        if mode == .muted {
            CATransaction.begin()
            CATransaction.setDisableActions(true)
            for dot in dotLayers {
                dot.removeAnimation(forKey: "skydiveRecordingDotPulse")
                dot.removeAnimation(forKey: "skydiveRecordingDotScale")
                dot.transform = CATransform3DIdentity
                dot.opacity = 0.36
            }
            CATransaction.commit()
            return
        }

        // Active / connecting: sequential flashing wave across the 3 dots.
        CATransaction.begin()
        CATransaction.setDisableActions(true)
        for (idx, dot) in dotLayers.enumerated() {
            dot.opacity = Self.activeWaveOpacities[min(idx, Self.activeWaveOpacities.count - 1)]
            if reducedMotion {
                dot.removeAnimation(forKey: "skydiveRecordingDotPulse")
                dot.removeAnimation(forKey: "skydiveRecordingDotScale")
                dot.transform = CATransform3DIdentity
            }
        }
        CATransaction.commit()

        guard !reducedMotion else { return }
        if modeChanged || dotLayers.first?.animation(forKey: "skydiveRecordingDotPulse") == nil {
            let now = CACurrentMediaTime()
            for (idx, dot) in dotLayers.enumerated() {
                dot.removeAnimation(forKey: "skydiveRecordingDotPulse")
                dot.removeAnimation(forKey: "skydiveRecordingDotScale")

                let pulse = CAKeyframeAnimation(keyPath: "opacity")
                pulse.values = [0.24, 1.0, 0.46, 0.24]
                pulse.keyTimes = [0.0, 0.26, 0.56, 1.0]
                pulse.duration = 0.96
                pulse.beginTime = now + Double(idx) * 0.20
                pulse.repeatCount = .infinity
                pulse.isRemovedOnCompletion = false
                pulse.timingFunction = CAMediaTimingFunction(name: .easeInEaseOut)
                dot.add(pulse, forKey: "skydiveRecordingDotPulse")

                let scale = CAKeyframeAnimation(keyPath: "transform.scale")
                scale.values = [0.88, 1.16, 0.94, 0.88]
                scale.keyTimes = [0.0, 0.26, 0.56, 1.0]
                scale.duration = 0.96
                scale.beginTime = now + Double(idx) * 0.20
                scale.repeatCount = .infinity
                scale.isRemovedOnCompletion = false
                scale.timingFunction = CAMediaTimingFunction(name: .easeInEaseOut)
                dot.add(scale, forKey: "skydiveRecordingDotScale")
            }
        }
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
public final class OverlayWindowController: NSObject, OverlayCommandVisuals, ClickReviewDisplay {
    public var onSubmitText: ((String) -> Void)?
    var canSubmitText: (@MainActor (String) -> Bool)?
    public var onToggleMic: (() -> Void)?
    var onMicrophoneAction: ((MicButtonAction) -> Void)?
    private var displayedMicAction = MicButtonAction.start
    var onEditing: ((Bool) -> Void)?
    var onComposing: ((Bool) -> Void)?
    private var isComposing = false

    private func updateComposition() {
        let composing = editorFocused && (hasLauncherDraft || composerField?.hasMarkedText() == true)
        guard composing != isComposing else { return }
        isComposing = composing
        if composing { awaitingFirstAction = false }
        onComposing?(composing)
    }
    private var micStatus: MicAudioState = .off
    private var stopShortcutAvailable = false
    private var closeButton: NSButton?
    public var onToggleMode: (() -> Void)?
    public var onOpenSettings: (() -> Void)?
    public var onStop: (() -> Void)?
    public var onCancelConfirmation: ((String) -> Void)?
    public var onSpeakText: ((String) -> Void)?
    public var onComposerCaptureStateChanged: ((Bool) -> Void)?
    var onNativeEditorEscape: ((TimeInterval) -> Void)?
    public var onRequestDismissCapsule: (() -> Void)?
    var onAutoRevealedForConfirmation: (() -> Void)?
    var onFinishedHiding: (() -> Void)?
    public var canUseVirtualComposerInput: (() -> Bool)?
    private var isDrivingActuationActive = false

    private var panel: OverlayPanel?
    private var rootView: NSView?
    private var cursorView: AgentCursorView?
    private var inkView: InkLayerView?

    // Unified Minimal Floating Capsule HUD
    private var capsuleShadowView: NSView?
    private var capsuleOutline: NSView?
    private var capsuleView: DraggableCapsuleView?
    private var dotContainerView: NSView?
    private var statusDot: NSView?
    private var audioRingLayer: CAShapeLayer?
    private var stateLabel: NSTextField?
    private var composerField: ComposerEditor?
    private var composerViewport: NSScrollView?
    private weak var submittedInk: CALayer?
    private var reopenLauncherOnFinish = false
    private var sendButton: NSButton?
    private var micButton: NSButton?
    private var stopButton: NSButton?
    private var recordingStatusButton: RecordingDotsButton?
    private var isComposerOpen = false
    private var userOpenedComposerDuringActiveState = false
    private var editorFocused = false
    private var awaitingFirstAction = false
    var inputForVoice: LauncherInput { isComposerOpen ? .voiceWithEditor : .voice }
    var hasLauncherDraft: Bool { composerField?.string.isEmpty == false }

    private func setEditorFocused(_ focused: Bool) {
        if !focused { awaitingFirstAction = false }
        guard focused != editorFocused else { return }
        editorFocused = focused
        onEditing?(focused)
        updateComposition()
    }

    func leaveEditorForVoice() {
        if isComposerOpen { setComposerOpen(true, focus: false) }
    }

    /// An empty virtual editor may accept a follow-up until the first real
    /// input. Explicit edits made since Return always keep ownership.
    func releaseSubmittedEditorForAction() {
        if !Thread.isMainThread {
            DispatchQueue.main.sync { self.releaseSubmittedEditorForAction() }
            return
        }
        guard awaitingFirstAction, isComposerOpen,
              editorFocused, !isComposing, !hasLauncherDraft, menuPauses.isEmpty else { return }
        let reopen = reopenLauncherOnFinish
        setComposerOpen(true, focus: false)
        reopenLauncherOnFinish = reopen
    }
    private var isComposerVirtualMode = false
    private var focusGeneration: UInt64 = 0
    private var inputSourceObserver: NSObjectProtocol?
    var needsInputMethod: () -> Bool = ComposerFocus.needsInputMethod
    enum MenuPause { case host, native }
    private var menuPauses = Set<MenuPause>()
    var onMenuOccupied: ((Bool) -> Void)?
    private var lastRawLabel: String = ""
    private var lastRawDetail: String?
    private var customCapsuleScreenOrigin: CGPoint?
    private var customCapsuleAnchorMidX: CGFloat?
    private var dragStartCapsuleScreenOrigin: CGPoint?
    private var dragStartMouseScreenPoint: CGPoint?
    private var isDraggingCapsule = false

    // Confirm Pill
    private var confirmShadowView: GuardianCard?
    private var safetyCheckID: String?
    private var showingSafetyWait = false
    private var activeConfirmId: String?
    private var confirmRemainingSeconds: Int = 0
    private var confirmTimer: Timer?
    private var confirmAnchor: CGPoint?
    private var clickReviewPill: ClickPausePill?

    // Floating User-Input Subtitle / Caption Bar
    private var userCaptionView: UserCaptionBarView?

    // Floating Reply Bubble (rendered OUTSIDE the capsule, Codex-style)
    private var replyShadowView: NSView?
    private var replyBubbleView: NSView?
    private var replyIconView: NSImageView?
    private var replyLabel: NSTextField?
    private var replyReader: ReplyReader?
    private var replyHideWorkItem: DispatchWorkItem?
    private var replyRevealTimer: DispatchSourceTimer?
    private var replyRevealState = StreamingReplyRevealState()
    private var replyIsPresented = false
    private var currentReplyText: String?
    private var currentErrorPresentation: ConciseErrorPresentation?
    private var completedReplyOwner: InkTracking?

    private let overlayRectsLock = NSLock()
    private var cachedVisibleOverlayRects: [CGRect] = []
    private var cachedCapsuleCGRect: CGRect?
    private var cachedHasActiveInk: Bool = false
    private var workspaceActivateObserver: NSObjectProtocol?
    private var panelResignKeyObserver: NSObjectProtocol?
    private var screenParamsObserver: NSObjectProtocol?

    private final class SecondaryScreenCanvas {
        let displayID: CGDirectDisplayID
        let panel: AnnotationPanel
        let rootView: NSView
        let inkView: InkLayerView
        let cursorView: AgentCursorView

        init(displayID: CGDirectDisplayID, frame: NSRect, sharingType: NSWindow.SharingType) {
            self.displayID = displayID
            let p = AnnotationPanel(
                contentRect: frame,
                styleMask: [.borderless, .nonactivatingPanel],
                backing: .buffered,
                defer: false
            )
            p.level = NSWindow.Level(rawValue: Int(CGWindowLevelForKey(.popUpMenuWindow)) + 1)
            p.becomesKeyOnlyIfNeeded = false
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
    private var deferredReplyAutoHideCharCount: Int?
    private var smoothedAudioLevel: CGFloat = 0.0

    /// Port C rollback flag (defaults to `true`): prevents non-terminal `.working` / `.thinking` / `.waiting`
    /// captions (>26 chars or multiline) from being duplicated into the top `ReplyBubble`.
    public var suppressNonTerminalReplyBubble: Bool = true
    /// Port C rollback flag (defaults to `true`): pauses/defers `ReplyBubble` auto-hide while TTS `isSpeaking == true`,
    /// rescheduling the hide timer once `isSpeaking` transitions back to `false`.
    public var deferReplyAutoHideWhileSpeaking: Bool = true
    /// Optional deterministic auto-hide duration override for XCTest timing verification (`nil` uses length-scaled 6.5–14s).
    public var replyAutoHideOverrideSeconds: TimeInterval? = nil

    /// Port D rollback flag (defaults to `true`): enables `FocusCoordinator` focus-lease tracking,
    /// transient context-menu/popover preservation on summon, external app-switch lease invalidation,
    /// and prior-app focus restoration on dismiss within this unified `OverlayWindowController`.
    public var enableFocusLeaseRestore: Bool = true
    public private(set) lazy var focusCoordinator: FocusCoordinator = FocusCoordinator(
        canExclusivelySwallowKeys: { [weak self] in
            guard let self else { return false }
            return self.isVisible && self.menuPauses.isEmpty && self.canUseVirtualComposerInput?() == true
        }
    )
    public var frontmostAppProvider: (() -> (pid: pid_t?, bundleID: String?))?
    public var transientPopupDetector: ((pid_t?) -> (windowID: UInt32?, hasTransientPopup: Bool))?
    public var onRestorePriorAppFocus: ((pid_t) -> Void)?
    public var lastSummonTarget: TargetFocusSnapshot? {
        enableFocusLeaseRestore ? focusCoordinator.snapshot : nil
    }

    // Shared control status banner
    private var bannerView: NSVisualEffectView?
    private var bannerLabel: NSTextField?
    private var bannerHideWorkItem: DispatchWorkItem?
    private let bannerTestLock = NSLock()
    private var lastRequestedBannerForTestingStorage: String?

    var lastRequestedBannerForTesting: String? {
        bannerTestLock.lock()
        defer { bannerTestLock.unlock() }
        return lastRequestedBannerForTestingStorage
    }

    func clearLastRequestedBannerForTesting() {
        bannerTestLock.lock()
        lastRequestedBannerForTestingStorage = nil
        bannerTestLock.unlock()
    }

    private var globalMouseMonitor: Any?
    private var localMouseMonitor: Any?
    private var currentState: BuddyState = .idle
    private var currentMode: SkydiveMode = .drive
    private var currentAnchor: SkydiveAnchor?
    private var flightAnchor: SkydiveAnchor?
    private var workingPill: WorkingPill?
    let composerMenu = ComposerMenu()
    func setFlightAnchor(_ anchor: SkydiveAnchor?) {
        DispatchQueue.main.async { [weak self] in self?.flightAnchor = anchor }
    }
    private var isVisible = false
    // Keep the displaced position through pause and completion. The user may be
    // reaching for Stop or taking over at the last target.
    private var capsuleAvoidanceY: CGFloat?
    private var isMicActive: Bool { micStatus == .listening }
    private let allowDemoCapture: Bool

    public static let capsuleHeight: CGFloat = 36
    public static let compactIdleWidth: CGFloat = 240
    public static let compactActiveWidth: CGFloat = 114
    public static let compactRecordingWidth: CGFloat = 94
    public static let compactMutedWidth: CGFloat = 102
    public static let expandedComposerWidth: CGFloat = 429
    public static let showsModeChip: Bool = false
    public static let dragThresholdPt: CGFloat = 3.5

    public struct ConciseErrorPresentation: Equatable, Sendable {
        public let symbolName: String
        public let message: String

        public init(symbolName: String, message: String) {
            self.symbolName = symbolName
            self.message = message
        }
    }

    /// Maps raw internal provider/runtime/network exceptions to a concise
    /// 2–5 word plain-language pill message plus an appropriate SF Symbol.
    public static func conciseErrorDisplay(for rawText: String) -> ConciseErrorPresentation {
        let cleaned = rawText
            .replacingOccurrences(of: "\\s+", with: " ", options: .regularExpression)
            .replacingOccurrences(of: "^error:\\s*", with: "", options: [.regularExpression, .caseInsensitive])
            .trimmingCharacters(in: .whitespacesAndNewlines)
        guard !cleaned.isEmpty else {
            return ConciseErrorPresentation(symbolName: "exclamationmark.circle", message: "Action failed")
        }
        let lower = cleaned.lowercased()
        func hasWordToken(_ pattern: String) -> Bool {
            lower.range(of: pattern, options: .regularExpression) != nil
        }

        // Check OS permissions before voice keywords so "Microphone permission denied"
        // points to permissions rather than generic "Voice unavailable".
        if lower.contains("permission") || lower.contains("accessibility") || lower.contains("screen recording") ||
            cleaned.contains("权限") || cleaned.contains("需要授权") {
            let msg = cleaned.count <= 24 ? cleaned : "Permissions needed"
            return ConciseErrorPresentation(symbolName: "lock.shield", message: msg)
        }
        if lower.contains("no baseurl configured") ||
            lower.contains("model_not_configured") ||
            lower.contains("no model configured") ||
            lower.contains("model not configured") ||
            lower.contains("missing api key") ||
            lower.contains("no api key") ||
            lower.contains("api key not configured") ||
            lower.contains("provider not configured") {
            return ConciseErrorPresentation(symbolName: "exclamationmark.circle", message: "No model configured")
        }
        if lower.contains("invalid voice key") ||
            (lower.contains("voice") && (hasWordToken("\\b(401|403)\\b") || lower.contains("rejected") || lower.contains("invalid"))) {
            return ConciseErrorPresentation(symbolName: "exclamationmark.circle", message: "Invalid voice key")
        }
        if hasWordToken("\\b(401|403)\\b") ||
            lower.contains("unauthorized") ||
            lower.contains("invalid api key") ||
            lower.contains("invalid_api_key") ||
            lower.contains("key was rejected") ||
            lower.contains("authentication failed") {
            return ConciseErrorPresentation(symbolName: "exclamationmark.circle", message: "Invalid API key")
        }
        if hasWordToken("\\b429\\b") ||
            lower.contains("rate limit") ||
            lower.contains("rate_limit") ||
            lower.contains("too many requests") ||
            lower.contains("insufficient_quota") ||
            lower.contains("quota") {
            return ConciseErrorPresentation(symbolName: "exclamationmark.circle", message: "Rate limit reached")
        }
        if lower.contains("timed out") ||
            lower.contains("timeout") ||
            lower.contains("etimedout") ||
            lower.contains("slow connection") ||
            lower.contains("deadline exceeded") {
            return ConciseErrorPresentation(symbolName: "wifi.exclamationmark", message: "Slow connection")
        }
        if lower.contains("econnrefused") ||
            lower.contains("enotfound") ||
            lower.contains("econnreset") ||
            lower.contains("fetch failed") ||
            lower.contains("network error") ||
            lower.contains("could not reach") ||
            lower.contains("connection failed") ||
            lower.contains("socket hang up") ||
            lower.contains("offline") {
            return ConciseErrorPresentation(symbolName: "wifi.exclamationmark", message: "Connection failed")
        }
        if hasWordToken("\\b(500|502|503|504)\\b") ||
            lower.contains("overloaded") ||
            lower.contains("service unavailable") ||
            lower.contains("model unavailable") ||
            lower.contains("bad gateway") ||
            lower.contains("internal server error") {
            return ConciseErrorPresentation(symbolName: "exclamationmark.circle", message: "Model unavailable")
        }
        if hasWordToken("\\b404\\b") || lower.contains("model not found") {
            return ConciseErrorPresentation(symbolName: "exclamationmark.circle", message: "Model not found")
        }
        if lower.contains("recording too long") ||
            lower.contains("recording cancelled") ||
            lower.contains("request too long") ||
            lower.contains("voice_hold_too_long") ||
            lower.contains("voice_request_too_long") {
            return ConciseErrorPresentation(symbolName: "mic.slash", message: "Recording too long")
        }
        if lower.contains("voice not configured") ||
            lower.contains("ptt_stt_unconfigured") ||
            lower.contains("speech provider") {
            return ConciseErrorPresentation(symbolName: "mic.slash", message: "Voice not configured")
        }
        if lower.contains("voice") || lower.contains("speech") || lower.contains("transcription") || lower.contains("microphone") {
            return ConciseErrorPresentation(symbolName: "mic.slash", message: "Voice unavailable")
        }

        let looksTechnical =
            cleaned.contains("\"") ||
            cleaned.contains("{") ||
            cleaned.contains("http://") ||
            cleaned.contains("https://") ||
            hasWordToken("\\b(baseurl|apikey|statuscode|provider|http|stack|trace|econn|etimedout)\\b")
        if !looksTechnical && cleaned.count <= 32 {
            return ConciseErrorPresentation(symbolName: "exclamationmark.circle", message: cleaned)
        }
        return ConciseErrorPresentation(symbolName: "exclamationmark.circle", message: "Action failed")
    }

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

    public static func shouldShowStopButton(for state: BuddyState, micStatus: MicAudioState) -> Bool {
        if shouldShowStopButton(for: state) { return true }
        switch micStatus {
        case .starting, .listening, .muted, .paused:
            return true
        case .off, .unavailable:
            return false
        }
    }

    public static func capsuleWidth(isComposerOpen: Bool, state: BuddyState) -> CGFloat {
        if isComposerOpen {
            return expandedComposerWidth
        }
        if state == .listening {
            return compactRecordingWidth
        }
        return shouldShowStopButton(for: state) ? compactActiveWidth : compactIdleWidth
    }

    private var isRecordingMicState: Bool {
        switch micStatus {
        case .starting, .listening, .muted, .paused:
            return true
        case .off, .unavailable:
            return currentState == .listening
        }
    }

    private var isWorkingTaskState: Bool {
        switch currentState {
        case .thinking, .working, .waiting, .paused:
            return true
        case .idle, .listening, .done, .error:
            return false
        }
    }

    private var hasTypedDraft: Bool {
        !(composerField?.string.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty ?? true)
            || (composerField?.hasMarkedText() == true)
    }

    private var isCompactRecordingMode: Bool {
        isRecordingMicState && !isWorkingTaskState && !hasTypedDraft && !userOpenedComposerDuringActiveState
    }

    private var isCompactWorkingMode: Bool {
        isWorkingTaskState && !hasTypedDraft && !userOpenedComposerDuringActiveState
    }

    private var isEditorEffectivelyVisible: Bool {
        isComposerOpen && !isCompactRecordingMode && !isCompactWorkingMode
    }

    private func recordingIndicatorMode() -> RecordingDotsButton.Mode {
        switch micStatus {
        case .listening:
            return .active
        case .starting, .off, .unavailable:
            return .connecting
        case .muted, .paused:
            return .muted
        }
    }

    /// Releases virtual/native composer focus whenever the capsule collapses into
    /// a compact non-editor pill (recording/working), preventing invisible
    /// keystroke swallowing or stale blue focus rings.
    private func releaseEditorFocusForCompactMode() {
        guard editorFocused || isComposerVirtualMode else { return }
        focusGeneration &+= 1
        isComposerVirtualMode = false
        panel?.virtualFocus = false
        onComposerCaptureStateChanged?(false)
        setEditorFocused(false)
        let confirmVisible = (confirmShadowView?.isHidden == false)
        panel?.allowsKeyWindow = confirmVisible
        panel?.makeFirstResponder(nil)
        if !confirmVisible { panel?.resignKey() }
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

    public static func shouldShowSendButton(composerOpen: Bool, text: String,
                                            state: BuddyState = .idle, hasMarkedText: Bool = false) -> Bool {
        composerOpen && !shouldShowStopButton(for: state) && !hasMarkedText
            && !text.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty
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
        minWidth: CGFloat = 48.0,
        maxHeight: CGFloat = 240.0
    ) -> CGSize {
        let single = compactReply(text)
        let horizontalPad: CGFloat = single ? 12 : 18
        let verticalPad: CGFloat = single ? 8 : 13
        let clean = text.trimmingCharacters(in: .whitespacesAndNewlines)
        guard !clean.isEmpty else {
            return CGSize(width: minWidth, height: 42.0)
        }
        let font = NSFont.systemFont(ofSize: single ? 20 : 14.5, weight: single ? .medium : .regular)
        let innerMaxWidth = max(80.0, maxWidth - horizontalPad * 2.0)
        let bounding = (clean as NSString).boundingRect(
            with: NSSize(width: innerMaxWidth, height: maxHeight - verticalPad * 2.0),
            options: [.usesLineFragmentOrigin, .usesFontLeading],
            attributes: [.font: font]
        )
        let width = max(minWidth, min(maxWidth, ceil(bounding.width) + horizontalPad * 2.0 + 4.0))
        // AppKit reserves horizontal insets and rounds each line's height.
        // Measuring the string at the maximum width can lose the final line
        // when the label is narrower, especially with CJK punctuation.
        if single { return CGSize(width: width, height: 42) }
        let cell = NSTextFieldCell(textCell: clean)
        cell.font = font
        cell.isBordered = false
        cell.isBezeled = false
        cell.isScrollable = false
        cell.wraps = true
        cell.lineBreakMode = .byWordWrapping
        let available = NSRect(x: 0, y: 0, width: width - horizontalPad * 2, height: maxHeight)
        let required = ceil(cell.cellSize(forBounds: available).height)
        let height = max(42, min(maxHeight, required + verticalPad * 2 + 2))
        return CGSize(width: width, height: height)
    }

    private static func compactReply(_ text: String) -> Bool {
        guard text.utf16.count <= 48, text.rangeOfCharacter(from: .newlines) == nil else { return false }
        return (text as NSString).size(withAttributes: [.font: NSFont.systemFont(ofSize: 20, weight: .medium)]).width <= 360
    }

    /// Extracts an external model reply sentence when a terminal status carries
    /// conversational text (`done`/`error`), keeping user speech/input and active
    /// working captions out of the top Reply Bubble.
    public static func externalReplyText(
        for state: BuddyState,
        label: String,
        detail: String?,
        suppressNonTerminalReplyBubble: Bool = true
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
        case .working, .thinking, .waiting:
            if suppressNonTerminalReplyBubble {
                return nil
            }
            if !labelIsGeneric && (cleanLabel.count > 26 || cleanLabel.contains("\n")) {
                return cleanLabel
            }
            return nil
        case .paused:
            if suppressNonTerminalReplyBubble {
                return (!labelIsGeneric && state.isTerminalPause(detail: detail)) ? cleanLabel : nil
            }
            if !labelIsGeneric && (state.isTerminalPause(detail: detail) || cleanLabel.count > 26 || cleanLabel.contains("\n")) {
                return cleanLabel
            }
            return nil
        }
    }

    public static func compactStatusDisplay(
        for state: BuddyState,
        label: String,
        detail: String?,
        suppressNonTerminalReplyBubble: Bool = true
    ) -> (text: String, isPlaceholder: Bool) {
        if state == .idle {
            return ("Talk or type", true)
        }
        let cleanLabel = label.trimmingCharacters(in: .whitespacesAndNewlines)
        let cleanDetail = detail?.trimmingCharacters(in: .whitespacesAndNewlines) ?? ""
        let hasExternal = externalReplyText(
            for: state,
            label: label,
            detail: detail,
            suppressNonTerminalReplyBubble: suppressNonTerminalReplyBubble
        ) != nil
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
        if suppressNonTerminalReplyBubble && (state == .working || state == .thinking || state == .waiting) && !hasExternal && !cleanLabel.isEmpty {
            let firstLine = cleanLabel
                .components(separatedBy: .newlines)
                .map { $0.trimmingCharacters(in: .whitespaces) }
                .first(where: { !$0.isEmpty }) ?? ""
            let lowerFirst = firstLine.lowercased()
            if !firstLine.isEmpty && !genericActive.contains(lowerFirst) && !lowerFirst.hasPrefix("planning (") {
                let compact = firstLine.count <= 28 ? firstLine : "\(firstLine.prefix(27))…"
                return (compact, false)
            }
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
        replyRevealTimer?.cancel()
        confirmTimer?.invalidate()
        bannerHideWorkItem?.cancel()
        // The final command receipt may release the coordinator on its
        // worker queue. Keep windows alive until AppKit can retire them.
        let teardown = DispatchWorkItem { [panel, secondaryCanvases, globalMouseMonitor, localMouseMonitor] in
            if let g = globalMouseMonitor { NSEvent.removeMonitor(g) }
            if let l = localMouseMonitor { NSEvent.removeMonitor(l) }
            for canvas in secondaryCanvases.values { canvas.panel.orderOut(nil) }
            panel?.orderOut(nil)
        }
        if Thread.isMainThread { teardown.perform() }
        else { DispatchQueue.main.async(execute: teardown) }
        if let observer = inputSourceObserver { DistributedNotificationCenter.default().removeObserver(observer) }
        if let w = workspaceActivateObserver {
            NSWorkspace.shared.notificationCenter.removeObserver(w)
        }
        if let r = panelResignKeyObserver {
            NotificationCenter.default.removeObserver(r)
        }
        if let s = screenParamsObserver {
            NotificationCenter.default.removeObserver(s)
        }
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

    func restoreHistory(_ prompts: [String]) {
        DispatchQueue.main.async { [weak self] in
            self?.buildPanelIfNeeded()
            self?.composerField?.restoreHistory(prompts)
        }
    }

    public func setVisibility(visible: Bool, openComposer: Bool = false, anchor: SkydiveAnchor? = nil,
                              focusComposer: Bool = true, userInitiated: Bool = false) {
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
            if !visible {
                self.clearBanner()
                self.cancelSubmitMotion()
                self.reopenLauncherOnFinish = false
                self.safetyCheckID = nil
                self.showingSafetyWait = false
            }
            self.updateWorkingPill()
            if visible {
                self.syncPanelFrameToScreens()
                self.capsuleAvoidanceY = nil
                self.panel?.alphaValue = 1.0
                NSApp?.unhideWithoutActivation()
                self.capsuleShadowView?.alphaValue = 1.0
                if openComposer && Self.shouldAllowComposerFocus(
                    mode: self.currentMode,
                    state: self.currentState,
                    userInitiated: userInitiated
                ) {
                    self.setComposerOpen(true, focus: focusComposer)
                } else {
                    self.refreshStatusAppearance()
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
                self.userCaptionView?.hideImmediate()
                self.clearAllCanvasesInkAndCursor()
                self.dismissConfirmPill(sendResponse: true)
                self.invalidateReview()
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
        refreshCachedActiveInkOnMain()
    }

    private func canvasTarget(forAppKitPoint appPt: CGPoint) -> (panel: NSPanel, ink: InkLayerView, cursor: AgentCursorView)? {
        if let panel, let inkView, let cursorView, panel.canvas.frame.contains(appPt) {
            return (panel.canvas, inkView, cursorView)
        }
        for canvas in secondaryCanvases.values where canvas.panel.frame.contains(appPt) {
            return (canvas.panel, canvas.inkView, canvas.cursorView)
        }
        if let panel, let inkView, let cursorView {
            return (panel.canvas, inkView, cursorView)
        }
        return nil
    }

    private func syncPanelFrameToScreens(hudAnchor: CGPoint? = nil) {
        guard let panel else { return }
        let screens = NSScreen.screens
        let hudFrame = Self.selectDisplayFrame(
            containing: hudAnchor ?? preferredHUDAppKitAnchorPoint(),
            screenFrames: screens.map(\.frame)
        )
        if panel.canvas.frame != hudFrame {
            clearAllCanvasesInkAndCursor()
            invalidateReview()
            panel.resizeCanvas(hudFrame)
        }
        if isVisible && !panel.canvas.isVisible { panel.canvas.orderFrontRegardless() }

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
                let created = SecondaryScreenCanvas(
                    displayID: id,
                    frame: screen.frame,
                    sharingType: sharing
                )
                created.inkView.suppressesCloseButton = shouldSuppressInkClosePanel
                created.inkView.onActiveAnnotationsChanged = { [weak self] in
                    self?.refreshCachedActiveInkOnMain()
                }
                secondaryCanvases[id] = created
            }
        }
        for staleID in secondaryCanvases.keys where !activeSecondaryIDs.contains(staleID) {
            secondaryCanvases[staleID]?.panel.orderOut(nil)
            secondaryCanvases.removeValue(forKey: staleID)
        }
        refreshCachedActiveInkOnMain()
    }

    public func toggleComposer() {
        DispatchQueue.main.async { [weak self] in
            guard let self else { return }
            self.buildPanelIfNeeded()
            self.visibilityGeneration &+= 1
            let gen = self.visibilityGeneration
            if !self.isVisible {
                self.isVisible = true
                self.syncPanelFrameToScreens()
                self.capsuleAvoidanceY = nil
                self.panel?.alphaValue = 1.0
                NSApp?.unhideWithoutActivation()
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
                self.reopenLauncherOnFinish = false
                self.setComposerOpen(false)
                self.isVisible = false
                self.clearBanner()
                self.hideReplyBubbleImmediate()
                self.clearAllCanvasesInkAndCursor()
                self.dismissConfirmPill(sendResponse: true)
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
            // Consume the turn boundary in wire order, before the capsule
            // debouncer can delay a planning label past the first reply.
            if self.replyRevealState.startsNewTurn(on: state) {
                self.finishPreviousReply()
                self.replyRevealState.beginTurn()
            }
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
        let state = snap.taskState
        let label = snap.label
        let detail = state == snap.state ? snap.detail : nil
        self.currentState = state
        if SkydiveCoordinator.isTerminalTurnState(state) {
            awaitingFirstAction = false
            userOpenedComposerDuringActiveState = false
        }
        if isCompactWorkingMode || isCompactRecordingMode {
            releaseEditorFocusForCompactMode()
        }
        syncInkCloseButtonSuppressionOnMain()
        if micStatus != .listening && (state == .idle || state == .error || state == .done) {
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
        if reopenLauncherOnFinish, SkydiveCoordinator.isTerminalTurnState(state) {
            reopenLauncherOnFinish = false
            if isVisible && activeConfirmId == nil { setComposerOpen(true) }
        }
        // Activity labels never steal focus from a follow-up being composed.
        if (state == .thinking || state == .working) && !isComposerOpen {
            let confirmVisible = confirmShadowView?.isHidden == false
            panel?.allowsKeyWindow = confirmVisible
            if !confirmVisible {
                panel?.makeFirstResponder(nil)
                panel?.resignKey()
            }
            refreshMousePassthrough(screenPoint: NSEvent.mouseLocation)
        }
        self.refreshStatusAppearance()
        self.layoutCapsuleContents(animated: self.isVisible)
        // Append the reason before endTurn so a preceding answer survives.
        if state != snap.state,
           let reason = Self.externalReplyText(
               for: snap.state,
               label: label,
               detail: snap.detail,
               suppressNonTerminalReplyBubble: self.suppressNonTerminalReplyBubble
           ) {
            presentReplyBubble(reason, isError: false, segment: true)
        }
        if SkydiveCoordinator.isTerminalTurnState(state), replyRevealState.turnActive {
            replyRevealState.endTurn()
            if let text = currentReplyText { scheduleReplyAutoHide(forLength: text.count) }
        }
        if (state == .error || !replyRevealState.hasExplicitReply),
           let replyText = Self.externalReplyText(
               for: state,
               label: label,
               detail: detail,
               suppressNonTerminalReplyBubble: self.suppressNonTerminalReplyBubble
           ) {
            self.presentReplyBubble(replyText, isError: state == .error)
        }
        if state == .done, replyIsPresented, let text = currentReplyText, Self.compactReply(text),
           !replyRevealState.isError, let frame = replyShadowView?.frame, let panel,
           let height = NSScreen.screens.first?.frame.height, let windows = InkWindow.visible() {
            let center = panel.canvas.convertPoint(toScreen: NSPoint(x: frame.midX, y: frame.midY))
            completedReplyOwner = InkTracking(anchor: CGPoint(x: center.x, y: height - center.y), windows: windows)
        }
    }

    public func updateSpeakingState(_ speaking: Bool) {
        DispatchQueue.main.async { [weak self] in
            guard let self else { return }
            guard self.isSpeaking != speaking else { return }
            self.isSpeaking = speaking
            if self.deferReplyAutoHideWhileSpeaking {
                if speaking {
                    if self.replyHideWorkItem != nil || self.replyIsPresented {
                        self.replyHideWorkItem?.cancel()
                        self.replyHideWorkItem = nil
                        if let text = self.currentReplyText, self.replyIsPresented {
                            self.deferredReplyAutoHideCharCount = text.count
                        }
                    }
                } else if self.replyIsPresented {
                    let count = self.deferredReplyAutoHideCharCount ?? self.currentReplyText?.count
                    self.deferredReplyAutoHideCharCount = nil
                    if let count, !self.replyRevealState.turnActive {
                        self.scheduleReplyAutoHide(forLength: count)
                    }
                }
            }
            self.refreshStatusAppearance()
            self.layoutCapsuleContents(animated: self.isVisible)
        }
    }

    public func hideReplyBubble() {
        DispatchQueue.main.async { [weak self] in
            self?.pendingStateWorkItem?.cancel()
            self?.pendingStateWorkItem = nil
            self?.stateDebouncer.reset()
            self?.hideReplyBubbleImmediate()
        }
    }

    public func showReplyBubble(_ text: String, isError: Bool = false) {
        DispatchQueue.main.async { [weak self] in
            guard let self, self.isVisible else { return }
            self.buildPanelIfNeeded()
            self.presentReplyBubble(text, isError: isError, segment: !isError)
        }
    }

    public func clearReplyBubble() {
        DispatchQueue.main.async { [weak self] in
            self?.hideReplyBubbleImmediate()
        }
    }

    func beginFollowUp() {
        // A late fragment between submission and the next planning label
        // must not become the first paragraph of the new turn.
        DispatchQueue.main.async { [weak self] in
            self?.pendingStateWorkItem?.cancel()
            self?.pendingStateWorkItem = nil
            self?.stateDebouncer.reset()
            self?.finishPreviousReply()
        }
    }

    public func updateMode(_ mode: SkydiveMode) {
        DispatchQueue.main.async { [weak self] in
            guard let self else { return }
            self.buildPanelIfNeeded()
            self.currentMode = mode
            self.syncInkCloseButtonSuppressionOnMain()
        }
    }

    public func setDrivingActuationActive(_ active: Bool) {
        let apply = {
            self.isDrivingActuationActive = active
            self.syncInkCloseButtonSuppressionOnMain()
        }
        if Thread.isMainThread {
            apply()
        } else {
            DispatchQueue.main.async(execute: apply)
        }
    }

    private var shouldSuppressInkClosePanel: Bool {
        isDrivingActuationActive ||
            (currentMode == .drive && (currentState == .thinking || currentState == .working))
    }

    private func syncInkCloseButtonSuppressionOnMain() {
        let suppress = shouldSuppressInkClosePanel
        inkView?.suppressesCloseButton = suppress
        if suppress { inkView?.hideCloseButtonForActuation() }
        for canvas in secondaryCanvases.values {
            canvas.inkView.suppressesCloseButton = suppress
            if suppress { canvas.inkView.hideCloseButtonForActuation() }
        }
    }

    private func revealHUDForConfirmationOnMain() {
        guard !isVisible else { return }
        buildPanelIfNeeded()
        visibilityGeneration &+= 1
        isVisible = true
        syncPanelFrameToScreens()
        capsuleAvoidanceY = nil
        panel?.alphaValue = 1.0
        NSApp?.unhideWithoutActivation()
        capsuleShadowView?.layer?.removeAllAnimations()
        capsuleShadowView?.isHidden = false
        capsuleShadowView?.alphaValue = 1.0
        layoutCapsuleContents(animated: false)
        panel?.orderFrontRegardless()
        onAutoRevealedForConfirmation?()
    }

    func updateMicrophone(_ state: MicAudioState) {
        DispatchQueue.main.async { [weak self] in
            guard let self else { return }
            self.micStatus = state
            if state == .starting || state == .listening || state == .muted || state == .paused {
                self.userOpenedComposerDuringActiveState = false
            }
            if self.isCompactRecordingMode {
                self.releaseEditorFocusForCompactMode()
            }
            if !self.isMicActive {
                self.smoothedAudioLevel = 0
                self.audioRingLayer?.opacity = 0
            }
            self.refreshStatusAppearance()
            self.layoutCapsuleContents(animated: self.isVisible)
        }
    }

    func setStopShortcutAvailable(_ available: Bool) {
        DispatchQueue.main.async { [weak self] in
            self?.stopShortcutAvailable = available
            self?.updateButtonLabels()
        }
    }

    /// A short stem without a baseline keeps the resting icon centered in
    /// the 28 pt microphone target. The active tint follows the audio state.
    private static let restingMicrophone: NSImage = {
        let icon = NSImage(size: NSSize(width: 16, height: 16), flipped: true) { _ in
            NSColor.black.setStroke()
            let line = NSBezierPath(roundedRect: CGRect(x: 5.4, y: 1.5, width: 5.2, height: 8.4),
                                    xRadius: 2.6, yRadius: 2.6)
            line.lineWidth = 1.15
            line.lineCapStyle = .round
            line.move(to: CGPoint(x: 3.05, y: 9.0))
            line.curve(to: CGPoint(x: 12.95, y: 9.0), controlPoint1: CGPoint(x: 4.25, y: 13.9),
                       controlPoint2: CGPoint(x: 11.75, y: 13.9))
            line.move(to: CGPoint(x: 8, y: 12.7))
            line.line(to: CGPoint(x: 8, y: 14.5))
            line.stroke()
            return true
        }
        icon.isTemplate = true
        return icon
    }()

    private func updateButtonLabels() {
        let showStop = Self.shouldShowStopButton(for: currentState, micStatus: micStatus)
        displayedMicAction = micStatus.buttonAction(showsStop: showStop)
        let action = displayedMicAction.rawValue
        if let button = micButton {
            button.toolTip = action
            button.setAccessibilityLabel(action)
            button.setAccessibilityValue(micStatus.accessibilityValue)
            // Keep resting microphone glyph clean; never show ellipsis or mic.slash inside the idle mic slot.
            button.image = Self.restingMicrophone
            button.contentTintColor = NSColor(srgbRed: 0.14, green: 0.15, blue: 0.18, alpha: 0.92)
            button.layer?.backgroundColor = NSColor.clear.cgColor
        }
        if let recBtn = recordingStatusButton {
            let recAction = micStatus.buttonAction(showsStop: true).rawValue
            recBtn.toolTip = recAction
            recBtn.setAccessibilityLabel(recAction)
            recBtn.setAccessibilityValue(micStatus.accessibilityValue)
        }
        stopButton?.toolTip = stopShortcutAvailable ? "Command Shift Period to stop" : "Press Escape twice to stop"
    }

    private var lastAudioLevelRedrawMs: Double = 0
    private var lastAudioLevelMicActive: Bool = false

    public func updateAudioLevel(_ level: Double, micActive: Bool) {
        DispatchQueue.main.async { [weak self] in
            guard let self else { return }
            // Meter samples can be delivered after mute or pause. Only the state event can open the gate.
            let micActive = micActive && self.isMicActive
            let nowMs = ProcessInfo.processInfo.systemUptime * 1000.0
            let micActiveChanged = micActive != self.lastAudioLevelMicActive
            if !micActiveChanged && (nowMs - self.lastAudioLevelRedrawMs) < 60.0 {
                return
            }
            self.lastAudioLevelRedrawMs = nowMs
            self.lastAudioLevelMicActive = micActive

            let clamped = CGFloat(max(0.0, min(1.0, level)))
            // Smooth attack / gentle release envelope for organic mic waveform response.
            if micActive {
                let alpha: CGFloat = clamped > self.smoothedAudioLevel ? 0.52 : 0.24
                self.smoothedAudioLevel = self.smoothedAudioLevel + (clamped - self.smoothedAudioLevel) * alpha
            } else {
                self.smoothedAudioLevel = 0.0
            }

            if let ring = self.audioRingLayer, !ring.isHidden {
                CATransaction.begin()
                CATransaction.setDisableActions(true)
                ring.strokeColor = (micActive ? NSColor.systemRed : self.colorForState(self.currentState)).cgColor
                ring.transform = CATransform3DMakeScale(1.0 + clamped * 0.65, 1.0 + clamped * 0.65, 1.0)
                ring.opacity = micActive ? Float(0.35 + clamped * 0.65) : 0.0
                CATransaction.commit()
            }

            if self.isVisible && self.isCompactRecordingMode {
                self.recordingStatusButton?.update(
                    mode: self.recordingIndicatorMode(),
                    audioLevel: self.smoothedAudioLevel,
                    reducedMotion: NSWorkspace.shared.accessibilityDisplayShouldReduceMotion
                )
            }

            self.workingPill?.soundLevel(self.smoothedAudioLevel)
        }
    }

    private func invalidateReview() {
        clickReviewPill?.review.finish(tab: false)
        clickReviewPill?.removeFromSuperview()
        clickReviewPill = nil
        refreshCachedOverlayRectsOnMain()
    }

    func showReview(_ review: ClickReview) {
        DispatchQueue.main.async { [weak self] in
            guard let self else {
                review.finish(tab: false)
                return
            }
            self.buildPanelIfNeeded()
            if !self.isVisible {
                self.revealHUDForConfirmationOnMain()
            }
            self.syncPanelFrameToScreens()
            guard let panel = self.panel, panel.isVisible,
                  self.activeConfirmId == nil, !self.editorFocused, self.clickReviewPill == nil,
                  let primaryH = NSScreen.screens.first?.frame.height ?? (panel.canvas.frame.height > 0 ? panel.canvas.frame.height : nil) else {
                review.finish(tab: false)
                return
            }
            let appPt = OverlayCoordinateHelper.cgPointToAppKitScreen(review.anchor, primaryScreenHeight: primaryH)
            let matchedScreen = NSScreen.screens.first(where: { $0.frame.contains(appPt) })
                ?? NSScreen.screens.first(where: { $0.frame.insetBy(dx: -2, dy: -2).contains(appPt) })
            guard (matchedScreen != nil || NSScreen.screens.isEmpty),
                  let target = self.canvasTarget(forAppKitPoint: appPt),
                  let root = target.panel.contentView else {
                review.finish(tab: false)
                return
            }
            let localPoint = target.panel.convertPoint(fromScreen: appPt)
            let visibleFrame = matchedScreen?.visibleFrame ?? target.panel.frame
            let localVisible = target.panel.convertFromScreen(visibleFrame)
            let pill = ClickPausePill(review: review, at: localPoint, visible: localVisible)
            target.panel.orderFrontRegardless()
            root.addSubview(pill)
            guard review.presented() else { pill.removeFromSuperview(); return }
            self.clickReviewPill = pill
            pill.start()
            self.refreshCachedOverlayRectsOnMain()
        }
    }

    func hideReview(_ review: ClickReview, dismissed: @escaping @Sendable () -> Void) {
        DispatchQueue.main.async { [weak self] in
            if self?.clickReviewPill?.review === review { self?.invalidateReview() }
            dismissed()
        }
    }

    func startSafetyCheck(_ id: String) {
        DispatchQueue.main.async { [weak self] in
            guard let self, self.isVisible else { return }
            self.safetyCheckID = id
            self.showingSafetyWait = false
            if self.activeConfirmId == nil && self.confirmShadowView?.isHidden == false {
                self.dismissConfirmPill(sendResponse: false)
            }
            // Fast, purely local checks finish in the same run-loop iteration.
            DispatchQueue.main.asyncAfter(deadline: .now() + 0.18) { [weak self] in
                guard let self, self.safetyCheckID == id, self.isVisible,
                      self.activeConfirmId == nil else { return }
                self.showingSafetyWait = true
                self.updateWorkingPill()
            }
        }
    }

    func finishSafetyCheck(_ id: String, outcome: String, reason: String) {
        DispatchQueue.main.async { [weak self] in
            guard let self, self.safetyCheckID == id else { return }
            self.safetyCheckID = nil
            self.showingSafetyWait = false
            defer { self.updateWorkingPill() }
            guard self.isVisible, self.activeConfirmId == nil,
                  ["blocked", "block", "unavailable"].contains(outcome) else { return }
            self.confirmAnchor = nil
            self.hideReplyBubbleImmediate()
            self.confirmShadowView?.deny(reason: reason, unavailable: outcome == "unavailable")
            self.repositionConfirmPill()
            self.confirmShadowView?.isHidden = false
            self.refreshMousePassthrough(screenPoint: NSEvent.mouseLocation)
            self.refreshCachedOverlayRectsOnMain()
        }
    }

    func clearSafetyCheck() {
        DispatchQueue.main.async { [weak self] in
            guard let self else { return }
            self.safetyCheckID = nil
            self.showingSafetyWait = false
            self.updateWorkingPill()
        }
    }

    public func showConfirmRequest(_ payload: ConfirmRequestPayload, onShown: @escaping @Sendable (Bool) -> Void) {
        DispatchQueue.main.async { [weak self] in
            guard let self, self.menuPauses.isEmpty else { onShown(false); return }
            self.buildPanelIfNeeded()
            if !self.isVisible {
                self.revealHUDForConfirmationOnMain()
            }
            guard self.isVisible else { onShown(false); return }
            self.invalidateReview()
            self.buildPanelIfNeeded()
            self.confirmTimer?.invalidate()
            self.setComposerOpen(false)
            self.activeConfirmId = payload.confirmId
            self.confirmRemainingSeconds = max(1, Int(payload.countdownS.rounded()))
            self.confirmAnchor = payload.command.target.map { CGPoint(x: $0.x, y: $0.y) } ?? CGEvent(source: nil)?.location
            self.showingSafetyWait = false
            self.confirmShadowView?.ask(payload.summary, seconds: self.confirmRemainingSeconds)
            self.hideReplyBubbleImmediate()
            self.repositionConfirmPill()
            self.confirmShadowView?.isHidden = false
            self.updateWorkingPill()
            self.panel?.allowsKeyWindow = false
            self.panel?.orderFrontRegardless()
            self.refreshMousePassthrough(screenPoint: NSEvent.mouseLocation)
            self.refreshCachedOverlayRectsOnMain()

            guard self.panel?.isVisible == true, self.confirmShadowView?.isHidden == false else {
                self.dismissConfirmPill(sendResponse: false)
                onShown(false)
                return
            }
            onShown(true)
            self.confirmTimer = Timer.scheduledTimer(withTimeInterval: 1.0, repeats: true) { [weak self] _ in
                self?.tickConfirmCountdown()
            }
        }
    }

    public func cancelPendingConfirm(id: String) {
        DispatchQueue.main.async { [weak self] in
            if self?.activeConfirmId == id { self?.dismissConfirmPill(sendResponse: false) }
        }
    }

    private func clearBanner() {
        bannerHideWorkItem?.cancel()
        bannerHideWorkItem = nil
        bannerView?.isHidden = true
    }

    public func showBanner(_ text: String, duration: TimeInterval = 2.8) {
        bannerTestLock.lock()
        lastRequestedBannerForTestingStorage = text
        bannerTestLock.unlock()
        DispatchQueue.main.async { [weak self] in
            guard let self, self.isVisible else { return }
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
        inkView?.hideCloseButtonForActuation()
        for canvas in secondaryCanvases.values {
            canvas.inkView.hideCloseButtonForActuation()
        }
        guard !isDraggingCapsule, !editorFocused, activeConfirmId == nil else { return false }
        guard let panel, panel.isVisible else { return true }
        guard let height = NSScreen.screens.first?.frame.height else { return false }
        let target = OverlayCoordinateHelper.cgPointToAppKitScreen(point, primaryScreenHeight: height)
        let obstacle = workingPill?.standalone == true ? workingPill : capsuleShadowView
        if let capsule = obstacle, !capsule.isHidden,
           panel.canvas.convertToScreen(capsule.frame).insetBy(dx: -4, dy: -4).contains(target) {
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

    public var hasActiveAnnotationsThreadSafe: Bool {
        overlayRectsLock.withLock { cachedHasActiveInk }
    }

    private func refreshCachedActiveInkOnMain() {
        let hasInk = totalActiveAnnotationCount > 0
        overlayRectsLock.withLock {
            cachedHasActiveInk = hasInk
        }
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
        if let capsule = capsuleShadowView, isVisible { panel?.fitControls(capsule.frame) }
        var rects: [CGRect] = []
        var capsuleCG: CGRect?
        if let panel = self.panel, panel.isVisible,
           let primaryH = NSScreen.screens.first?.frame.height {
            for frame in inkView?.replyFrames ?? [] {
                let appRect = panel.canvas.convertToScreen(frame)
                rects.append(CGRect(x: appRect.minX, y: primaryH - appRect.maxY,
                                    width: appRect.width, height: appRect.height))
            }
            let candidates: [NSView?] = [
                self.capsuleShadowView,
                self.workingPill,
                self.userCaptionView,
                self.replyShadowView,
                self.confirmShadowView,
                self.bannerView,
                self.clickReviewPill,
            ]
            for view in candidates {
                guard let view, !view.isHidden, view.alphaValue > 0.01,
                      view.frame.width > 1, view.frame.height > 1 else { continue }
                let hostWindow = (view === self.clickReviewPill) ? (view.window ?? panel.canvas) : panel.canvas
                let appRect = hostWindow.convertToScreen(view.frame)
                let cgY = primaryH - appRect.origin.y - appRect.height
                let cgRect = CGRect(x: appRect.origin.x, y: cgY, width: appRect.width, height: appRect.height)
                rects.append(cgRect)
                if view === self.capsuleShadowView || (view === self.workingPill && self.workingPill?.standalone == true) {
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
            guard let self, self.isVisible else { return }
            self.buildPanelIfNeeded()
            self.syncPanelFrameToScreens()
            guard let primaryH = NSScreen.screens.first?.frame.height else { return }
            let appPt = OverlayCoordinateHelper.cgPointToAppKitScreen(point, primaryScreenHeight: primaryH)
            guard let target = self.canvasTarget(forAppKitPoint: appPt) else { return }
            for canvas in self.secondaryCanvases.values where canvas.panel !== target.panel {
                canvas.cursorView.hideCursor()
            }
            if self.panel?.canvas !== target.panel {
                self.cursorView?.hideCursor()
            }
            let viewPt = CGPoint(x: appPt.x - target.panel.frame.origin.x, y: appPt.y - target.panel.frame.origin.y)
            target.panel.orderFrontRegardless()
            target.cursor.move(to: viewPt, duration: duration)
        }
    }

    public func animateCursorClick(at point: CGPoint) {
        DispatchQueue.main.async { [weak self] in
            guard let self, self.isVisible else { return }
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
            guard let self, self.isVisible else { return }
            self.buildPanelIfNeeded()
            // Older models may send an answer before done. Both belong to
            // the same reply view and must not produce overlapping cards.
            if payload.shape.lowercased() == "answer" {
                if let text = payload.text { self.presentReplyBubble(text, isError: false, segment: true) }
                return
            }
            self.syncPanelFrameToScreens()
            guard payload.rect.count >= 4,
                  let primaryH = NSScreen.screens.first?.frame.height ?? (self.panel.map { $0.canvas.frame.height > 0 ? $0.canvas.frame.height : 900.0 }) else { return }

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
            let points = payload.points ?? []
            guard points.count <= 256, points.allSatisfy({ $0.count == 2 && $0.allSatisfy(\.isFinite) }) else { return }
            let viewPoints = points.map {
                targetPanel.convertPoint(fromScreen: OverlayCoordinateHelper.cgPointToAppKitScreen(
                    CGPoint(x: $0[0], y: $0[1]), primaryScreenHeight: primaryH))
            }
            target.ink.addAnnotation(payload: payload, viewRect: viewRect, endPoint: endPt,
                                        clipRect: clipViewRect, viewPoints: viewPoints)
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
            guard let self, self.isVisible else { return }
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

    // The tap runs on the main run loop. Discard queued keys when the editor
    // loses focus, a native menu opens or another input session replaces it.
    func receiveEditorKey(_ key: ComposerKey) -> Bool {
        guard Thread.isMainThread, isComposerVirtualMode, editorFocused, isVisible,
              isEditorEffectivelyVisible, panel?.isVisible == true, menuPauses.isEmpty,
              canUseVirtualComposerInput?() == true else { return false }
        let generation = focusGeneration
        DispatchQueue.main.async { [weak self] in
            guard let self, self.focusGeneration == generation, self.isComposerVirtualMode,
                  self.editorFocused, self.isVisible, self.isEditorEffectivelyVisible,
                  self.panel?.isVisible == true,
                  self.menuPauses.isEmpty, self.canUseVirtualComposerInput?() == true else { return }
            let flags = CGEventFlags(rawValue: UInt64(key.flags))
            if flags.contains(.maskCommand), key.plain.lowercased() == "v",
               !Self.shouldReadPasteboardForVirtualKey(keyCode: key.code, flags: flags) { return }
            self.composerField?.accept(key)
        }
        return true
    }

    public func receiveVirtualKey(keyCode: CGKeyCode, characters: String?, flags: CGEventFlags) {
        let key = ComposerKey(code: keyCode, flags: UInt(flags.rawValue), text: characters ?? "",
                              plain: characters ?? "", repeated: false)
        if Thread.isMainThread { _ = receiveEditorKey(key) }
        else { DispatchQueue.main.async { [weak self] in _ = self?.receiveEditorKey(key) } }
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
        p.level = NSWindow.Level(rawValue: Int(CGWindowLevelForKey(.popUpMenuWindow)) + 3)
        p.becomesKeyOnlyIfNeeded = true
        p.hidesOnDeactivate = false
        p.collectionBehavior = [.canJoinAllSpaces, .fullScreenAuxiliary, .stationary, .ignoresCycle, .fullScreenDisallowsTiling]
        p.sharingType = Self.resolveSharingType(allowDemoCapture: allowDemoCapture)
        p.isOpaque = false
        p.backgroundColor = .clear
        p.hasShadow = false
        p.hidesOnDeactivate = false
        p.ignoresMouseEvents = true

        p.canvas.level = NSWindow.Level(rawValue: p.level.rawValue - 2)
        p.canvas.hidesOnDeactivate = false
        p.canvas.collectionBehavior = p.collectionBehavior
        p.canvas.sharingType = p.sharingType
        p.canvas.isOpaque = false
        p.canvas.backgroundColor = .clear
        p.canvas.hasShadow = false
        p.canvas.ignoresMouseEvents = true
        p.resizeCanvas(targetFrame)
        let drawing = NSView(frame: p.controls.bounds)
        p.canvas.contentView = drawing
        let root = p.controls

        let ink = InkLayerView(frame: root.bounds)
        ink.onReplyFramesChanged = { [weak self] in self?.refreshCachedOverlayRectsOnMain() }
        ink.onActiveAnnotationsChanged = { [weak self] in self?.refreshCachedActiveInkOnMain() }
        ink.autoresizingMask = [.width, .height]

        let cursor = AgentCursorView(frame: root.bounds)
        cursor.autoresizingMask = [.width, .height]

        drawing.addSubview(ink)
        drawing.addSubview(cursor)

        let pill = WorkingPill(frame: NSRect(x: 0, y: 0, width: 280, height: WorkingPill.captionHeight))
        pill.onEdit = { [weak self] in self?.setComposerOpen(true) }
        pill.onStop = { [weak self] in self?.onStop?() }
        root.addSubview(pill)
        self.workingPill = pill
        let capsuleContainer = buildUnifiedCapsuleHUD()
        capsuleContainer.isHidden = true
        root.addSubview(capsuleContainer)

        let confirmContainer = buildConfirmPill()
        confirmContainer.isHidden = true
        root.addSubview(confirmContainer)

        let replyContainer = buildReplyBubble()
        replyContainer.isHidden = true
        root.addSubview(replyContainer)

        let captionBar = UserCaptionBarView(frame: NSRect(x: 0, y: 0, width: 280, height: 36))
        root.addSubview(captionBar)
        self.userCaptionView = captionBar

        let banner = buildBannerView()
        banner.isHidden = true
        root.addSubview(banner)

        let viewport = NSView(frame: root.bounds)
        viewport.autoresizesSubviews = false
        viewport.clipsToBounds = true
        viewport.addSubview(root)
        p.contentView = viewport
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
        shadowWrapper.clipsToBounds = false
        shadowWrapper.layer?.masksToBounds = false
        shadowWrapper.layer?.shadowColor = NSColor.black.cgColor
        shadowWrapper.layer?.shadowOpacity = 0.16
        shadowWrapper.layer?.shadowRadius = 18
        shadowWrapper.layer?.shadowOffset = CGSize(width: 0, height: -4)

        // Keep the accent outside the glass. The inner surface and all input
        // hit targets keep the same geometry when the accent appears.
        let outline = NSView(frame: shadowWrapper.bounds.insetBy(dx: -2, dy: -2))
        outline.autoresizingMask = [.width, .height]
        outline.wantsLayer = true
        outline.layer?.cornerRadius = height / 2 + 2
        outline.layer?.borderWidth = 2
        outline.layer?.borderColor = NSColor(srgbRed: 0.18, green: 0.48, blue: 1, alpha: 0.64).cgColor
        outline.layer?.opacity = 0
        shadowWrapper.addSubview(outline)
        capsuleOutline = outline

        let capsule = DraggableCapsuleView(frame: shadowWrapper.bounds)
        composerMenu.settings = { [weak self] in self?.onOpenSettings?() }
        composerMenu.stop = { [weak self] in self?.onStop?() }
        composerMenu.resetPosition = { [weak self] in
            guard let self else { return }
            self.currentAnchor = nil
            self.customCapsuleScreenOrigin = nil
            self.customCapsuleAnchorMidX = nil
            self.capsuleAvoidanceY = nil
            self.layoutCapsuleContents(animated: true)
        }
        capsule.menu = composerMenu.menu
        capsule.appearance = NSAppearance(named: .aqua)
        capsule.autoresizingMask = [.width, .height]
        capsule.wantsLayer = true
        capsule.layer?.cornerRadius = height / 2.0
        capsule.layer?.masksToBounds = true
        capsule.layer?.backgroundColor = NSColor(srgbRed: 0.985, green: 0.985, blue: 0.992, alpha: 0.92).cgColor
        capsule.layer?.borderWidth = 1.0
        capsule.layer?.borderColor = NSColor.black.withAlphaComponent(0.12).cgColor
        let backdrop = OverlayGlassHelper.makeLiquidGlassBackdrop(
            frame: capsule.bounds,
            cornerRadius: height / 2.0,
            showBorder: false
        )
        backdrop.alphaValue = 1.0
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

        // Compact center status slot (tap opens inline composer; drag moves capsule anywhere on screen)
        let label = NSTextField(labelWithString: "Talk or type")
        label.font = NSFont.systemFont(ofSize: 13, weight: .regular)
        label.textColor = NSColor(calibratedWhite: 0.48, alpha: 1.0)
        label.lineBreakMode = .byTruncatingTail
        label.maximumNumberOfLines = 1

        let field = ComposerEditor(frame: NSRect(x: 0, y: 0, width: 300, height: 20))
        let viewport = field.makeViewport()
        field.focusGained = { [weak self] in
            guard let self, self.isComposerOpen, self.isVisible else { return }
            guard self.isComposerVirtualMode || self.panel?.isKeyWindow == true else { return }
            self.setEditorFocused(true)
        }
        field.clicked = { [weak self] in
            guard let self, self.isComposerOpen, self.isVisible, self.menuPauses.isEmpty else { return }
            self.awaitingFirstAction = false
            if !self.isComposerVirtualMode { self.setComposerOpen(true) }
        }
        field.submit = { [weak self] reopen in
            // keyDown is synchronous on AppKit's main thread. Finish the whole
            // submission there, including taking and releasing the editor image.
            MainActor.assumeIsolated { self?.submitComposerText(reopen: reopen) }
        }
        field.resized = { [weak self] in
            self?.updateComposition()
            self?.refreshStatusAppearance()
            self?.layoutCapsuleContents(animated: false)
        }
        field.onEscape = { [weak self] time in self?.onNativeEditorEscape?(time) }
        field.dismiss = { [weak self] in
            guard let self else { return }
            if !Self.shouldShowStopButton(for: self.currentState, micStatus: self.micStatus),
               let dismiss = self.onRequestDismissCapsule {
                dismiss()
            } else {
                self.setComposerOpen(false)
            }
        }

        // Keep the Send target stable when the pointer crosses the editor.
        let sendBtn = ComposerActionButton(.send, target: self, action: #selector(onComposerSubmitClicked))
        sendBtn.isHidden = true

        // Minimal icon-only mic button
        let micBtn = NSButton(image: Self.restingMicrophone, target: self, action: #selector(onMicClicked))
        micBtn.isBordered = false
        micBtn.contentTintColor = NSColor(srgbRed: 0.14, green: 0.15, blue: 0.18, alpha: 0.92)
        micBtn.setAccessibilityLabel("Speak to Skydive")
        micBtn.wantsLayer = true
        micBtn.layer?.cornerRadius = 14

        let stopBtn = ComposerActionButton(.stop, target: self, action: #selector(onStopClicked))
        stopBtn.isHidden = true

        let recBtn = RecordingDotsButton(target: self, action: #selector(onRecordingToggleMuteClicked))
        recBtn.isHidden = true

        let close = makeSymbolIconButton(symbolName: "xmark", accessibilityTitle: "Stop and hide composer",
                                          pointSize: 10, weight: .medium, tint: .secondaryLabelColor,
                                          action: #selector(onCloseClicked))
        close.toolTip = "Stop and hide composer"
        close.isHidden = true
        closeButton = close
        close.wantsLayer = true
        close.layer?.cornerRadius = 10
        close.layer?.backgroundColor = NSColor.windowBackgroundColor.withAlphaComponent(0.96).cgColor
        capsule.isInteractiveSubview = { [weak self] view in
            guard let self else { return false }
            if view === self.micButton || view === self.stopButton || view === self.sendButton ||
                view === self.closeButton || view === self.recordingStatusButton {
                return !view.isHidden
            }
            if view === self.composerField || view === self.composerViewport {
                return self.isComposerOpen && !view.isHidden
            }
            return false
        }
        capsule.onDragBegan = { [weak self] mouseScreenPt in
            guard let self, let panel = self.panel, let shadow = self.capsuleShadowView else { return }
            self.isDraggingCapsule = true
            self.dragStartMouseScreenPoint = mouseScreenPt
            self.dragStartCapsuleScreenOrigin = CGPoint(
                x: panel.canvas.frame.origin.x + shadow.frame.origin.x,
                y: panel.canvas.frame.origin.y + shadow.frame.origin.y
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
                x: clamped.x - panel.canvas.frame.origin.x,
                y: clamped.y - panel.canvas.frame.origin.y
            ))
            CATransaction.commit()
            self.repositionConfirmPill()
            self.repositionReplyBubble()
            self.repositionUserCaptionBar()
            self.positionWorkingPill()
            self.refreshCachedOverlayRectsOnMain()
        }
        capsule.onDragEnded = { [weak self] end, didDrag in
            guard let self else { return }
            self.isDraggingCapsule = false
            if didDrag, let start = self.dragStartMouseScreenPoint,
               let screen = NSScreen.screens.first(where: { $0.frame.contains(end) }),
               let frame = self.capsuleShadowView?.frame, let panel = self.panel {
                let snapped = ComposerMotion.snapped(panel.canvas.convertToScreen(frame), in: screen.visibleFrame)
                self.customCapsuleScreenOrigin = snapped
                self.customCapsuleAnchorMidX = snapped.x + frame.width / 2
                if ComposerMotion.dockSwipe(start: start, end: end, screen: screen.frame, visible: screen.visibleFrame),
                   !Self.shouldShowStopButton(for: self.currentState, micStatus: self.micStatus) {
                    self.onRequestDismissCapsule?()
                } else {
                    self.layoutCapsuleContents(animated: true)
                }
            }
            self.dragStartCapsuleScreenOrigin = nil
            self.dragStartMouseScreenPoint = nil
            if !didDrag && !self.isEditorEffectivelyVisible {
                self.setComposerOpen(true)
            }
            self.refreshMousePassthrough(screenPoint: NSEvent.mouseLocation)
        }

        capsule.addSubview(dotContainer)
        capsule.addSubview(recBtn)
        capsule.addSubview(label)
        capsule.addSubview(viewport)
        capsule.addSubview(sendBtn)
        capsule.addSubview(micBtn)
        capsule.addSubview(stopBtn)
        shadowWrapper.addSubview(capsule)
        shadowWrapper.addSubview(close)

        self.capsuleView = capsule
        self.dotContainerView = dotContainer
        self.statusDot = dot
        self.audioRingLayer = ring
        self.recordingStatusButton = recBtn
        self.stateLabel = label
        self.composerField = field
        self.composerViewport = viewport
        self.sendButton = sendBtn
        self.micButton = micBtn
        self.stopButton = stopBtn
        updateButtonLabels()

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

    private func buildConfirmPill() -> GuardianCard {
        let card = GuardianCard()
        card.onDismiss = { [weak self] in self?.dismissConfirmPill(sendResponse: true) }
        return card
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

        // A single tint tracks the container even as streaming text retargets the resize.
        bubble.layer?.backgroundColor = NSColor.black.cgColor

        let iconView = NSImageView(frame: NSRect(x: 14, y: 10, width: 16, height: 16))
        iconView.imageScaling = .scaleProportionallyDown
        iconView.isHidden = true
        bubble.addSubview(iconView)

        let label = NSTextField(wrappingLabelWithString: "")
        label.setAccessibilityIdentifier("skydive.reply.bubble")
        label.font = NSFont.systemFont(ofSize: 14.5, weight: .regular)
        label.textColor = .white
        label.lineBreakMode = .byWordWrapping
        label.maximumNumberOfLines = 10
        label.frame = NSRect(x: 18, y: 13, width: initialSize.width - 36, height: initialSize.height - 26)

        bubble.addSubview(label)
        let reader = ReplyReader(frame: .zero)
        reader.changed = { [weak self, weak reader] in
            guard let self, self.isVisible, let reader, self.replyIsPresented else { return }
            guard reader.expanded else { self.hideReplyBubbleImmediate(); return }
            self.replyHideWorkItem?.cancel()
            self.cancelReplyRevealTimer()
            let full = self.replyRevealState.revealAllImmediately()
            self.applyReplyDisplayedText(full, newlyRevealedRange: nil,
                isError: self.replyRevealState.isError, animatedResize: false)
            self.refreshCachedOverlayRectsOnMain()
            self.refreshMousePassthrough(screenPoint: NSEvent.mouseLocation)
        }
        bubble.addSubview(reader)
        self.replyReader = reader
        shadowWrapper.addSubview(bubble)

        self.replyBubbleView = bubble
        self.replyIconView = iconView
        self.replyLabel = label
        return shadowWrapper
    }

    private func presentReplyBubble(_ text: String, isError: Bool, segment: Bool = false) {
        guard isVisible else { return }
        guard !text.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty else { return }
        guard confirmShadowView?.isHidden != false else { return }
        guard let shadow = replyShadowView, let bubble = replyBubbleView, replyLabel != nil else { return }

        let resolvedError = isError ? Self.conciseErrorDisplay(for: text) : nil
        let displayInput = resolvedError?.message ?? text
        let action = segment
            ? replyRevealState.updateSegment(displayInput)
            : replyRevealState.updateTarget(displayInput, isError: isError)
        let trimmed = replyRevealState.targetText
        switch action {
        case .clear:
            hideReplyBubbleImmediate()
            return
        case .unchanged:
            scheduleReplyAutoHide(forLength: trimmed.count)
            return
        case .start:
            completedReplyOwner = nil
            replyReader?.reset()
        case .extend:
            break
        }

        currentErrorPresentation = resolvedError
        replyHideWorkItem?.cancel()
        currentReplyText = trimmed
        let wasHidden = shadow.isHidden || !replyIsPresented
        let reduceMotion = NSWorkspace.shared.accessibilityDisplayShouldReduceMotion

        if isError {
            // Concise light-frosted error pill appears crisp and immediately (no typewriter stutter).
            cancelReplyRevealTimer()
            let full = replyRevealState.revealAllImmediately()
            applyReplyDisplayedText(full, newlyRevealedRange: nil, isError: true, animatedResize: false)
            shadow.isHidden = false
            replyIsPresented = true
            updateWorkingPill()
            panel?.orderFrontRegardless()
            if wasHidden {
                animateReplyPlatterEntrance()
            }
            refreshCachedOverlayRectsOnMain()
            scheduleReplyAutoHide(forLength: full.count)
            return
        }

        bubble.layer?.borderColor = NSColor.white.withAlphaComponent(0.10).cgColor

        if reduceMotion || replyReader?.expanded == true || trimmed.utf16.count > 1200 {
            cancelReplyRevealTimer()
            let full = replyRevealState.revealAllImmediately()
            applyReplyDisplayedText(full, newlyRevealedRange: nil, isError: false, animatedResize: !wasHidden)
            shadow.isHidden = false
            replyIsPresented = true
            updateWorkingPill()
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
            isError: false,
            animatedResize: !wasHidden
        )
        shadow.isHidden = false
        replyIsPresented = true
        updateWorkingPill()
        panel?.orderFrontRegardless()
        if wasHidden {
            animateReplyPlatterEntrance()
        }
        refreshCachedOverlayRectsOnMain()

        if replyRevealState.hasMoreToReveal {
            startReplyRevealTimer()
        } else {
            cancelReplyRevealTimer()
            scheduleReplyAutoHide(forLength: trimmed.count)
        }
    }

    private func cancelReplyRevealTimer() {
        replyRevealTimer?.cancel()
        replyRevealTimer = nil
    }

    private func startReplyRevealTimer() {
        if replyRevealTimer != nil { return }
        let timer = DispatchSource.makeTimerSource(flags: .strict, queue: .main)
        timer.schedule(deadline: .now() + .milliseconds(20), repeating: .milliseconds(20), leeway: .milliseconds(2))
        timer.setEventHandler { [weak self] in
            self?.tickReplyReveal()
        }
        timer.resume()
        replyRevealTimer = timer
    }

    private func tickReplyReveal() {
        guard let shadow = replyShadowView, !shadow.isHidden else {
            cancelReplyRevealTimer()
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
            cancelReplyRevealTimer()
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
        if isError {
            let presentation = currentErrorPresentation ?? Self.conciseErrorDisplay(for: displayed)
            let dark = bubble.effectiveAppearance.bestMatch(from: [.darkAqua, .aqua]) == .darkAqua
            let pillHeight: CGFloat = Self.capsuleHeight
            bubble.layer?.backgroundColor = (dark
                ? NSColor(srgbRed: 0.16, green: 0.17, blue: 0.20, alpha: 0.94)
                : NSColor(srgbRed: 0.985, green: 0.985, blue: 0.992, alpha: 0.96)).cgColor
            bubble.layer?.cornerRadius = pillHeight / 2.0
            bubble.layer?.borderWidth = 1.0
            bubble.layer?.borderColor = (dark
                ? NSColor.white.withAlphaComponent(0.14)
                : NSColor.black.withAlphaComponent(0.08)).cgColor
            shadow.layer?.shadowOpacity = 0.14
            shadow.layer?.shadowRadius = 12
            shadow.layer?.shadowOffset = CGSize(width: 0, height: -3)

            let textColor: NSColor = dark
                ? NSColor.white.withAlphaComponent(0.94)
                : NSColor(srgbRed: 0.14, green: 0.15, blue: 0.18, alpha: 0.95)
            let iconTint: NSColor = dark
                ? NSColor.white.withAlphaComponent(0.75)
                : NSColor(srgbRed: 0.34, green: 0.36, blue: 0.40, alpha: 0.92)
            let font = NSFont.systemFont(ofSize: 13.5, weight: .medium)
            let style = NSMutableParagraphStyle()
            style.alignment = .left
            style.lineBreakMode = .byTruncatingTail
            label.font = font
            label.usesSingleLineMode = true
            label.maximumNumberOfLines = 1
            label.lineBreakMode = .byTruncatingTail
            label.isHidden = false
            label.attributedStringValue = NSAttributedString(
                string: presentation.message,
                attributes: [.font: font, .foregroundColor: textColor, .paragraphStyle: style]
            )
            if replyReader?.isHidden == false { replyReader?.reset() }

            // Use AppKit's intrinsic width (which includes NSTextFieldCell internal
            // padding) plus safety headroom so short phrases never truncate with "...".
            let measuredAttrW = ceil((presentation.message as NSString).size(withAttributes: [.font: font]).width)
            let textWidth = max(measuredAttrW + 8, ceil(label.intrinsicContentSize.width) + 4)
            let leftPad: CGFloat = 14
            let iconSize: CGFloat = 16
            let iconGap: CGFloat = 7
            let rightPad: CGFloat = 16
            let targetWidth = max(124, min(340, leftPad + iconSize + iconGap + textWidth + rightPad))
            let targetSize = CGSize(width: targetWidth, height: pillHeight)
            let targetOrigin = computeReplyOrigin(forSize: targetSize, preferBelow: true) ?? shadow.frame.origin
            shadow.frame = NSRect(origin: targetOrigin, size: targetSize)
            bubble.frame = NSRect(origin: .zero, size: targetSize)

            if let iconView = replyIconView {
                iconView.image = NSImage(systemSymbolName: presentation.symbolName, accessibilityDescription: nil)?
                    .withSymbolConfiguration(.init(pointSize: 13.5, weight: .medium))
                iconView.contentTintColor = iconTint
                iconView.frame = NSRect(x: leftPad, y: floor((pillHeight - iconSize) / 2.0), width: iconSize, height: iconSize)
                iconView.isHidden = false
            }
            let labelHeight = max(
                ceil(font.ascender - font.descender + font.leading),
                ceil(label.intrinsicContentSize.height)
            )
            label.frame = NSRect(
                x: leftPad + iconSize + iconGap,
                y: floor((pillHeight - labelHeight) / 2.0),
                width: max(20, targetWidth - leftPad - iconSize - iconGap - rightPad),
                height: labelHeight
            )
            repositionUserCaptionBar()
            refreshCachedOverlayRectsOnMain()
            return
        }

        replyIconView?.isHidden = true
        let single = Self.compactReply(displayed)
        let light = single && bubble.effectiveAppearance.bestMatch(from: [.aqua, .darkAqua]) == .aqua
        bubble.layer?.backgroundColor = (light ? NSColor.white : .black).cgColor
        shadow.layer?.shadowOpacity = single ? 0.14 : 0.24
        shadow.layer?.shadowRadius = single ? 8 : 18
        shadow.layer?.shadowOffset = CGSize(width: 0, height: single ? -2 : -5)
        let baseColor: NSColor = light ? .black : .white
        let font = NSFont.systemFont(ofSize: single ? 20 : 14.5, weight: single ? .medium : .regular)
        label.font = font
        bubble.layer?.cornerRadius = single ? 21 : 18
        bubble.layer?.borderWidth = 0
        // A wrapping NSTextField reserves extra horizontal space. For short
        // replies this could put the last glyph on an invisible second line.
        label.usesSingleLineMode = single
        label.maximumNumberOfLines = single ? 1 : 10
        let style = NSMutableParagraphStyle()
        style.alignment = single ? .center : .natural
        style.lineBreakMode = single ? .byClipping : .byWordWrapping
        label.lineBreakMode = style.lineBreakMode
        let attr = NSMutableAttributedString(
            string: displayed,
            attributes: [.font: font, .foregroundColor: baseColor, .paragraphStyle: style]
        )
        if let range = newlyRevealedRange, range.location >= 0, range.location + range.length <= attr.length {
            // Subtle feather alpha on newly revealed trailing token(s) for organic streaming feel.
            attr.addAttribute(.foregroundColor, value: baseColor.withAlphaComponent(0.76), range: range)
        }
        label.attributedStringValue = attr

        var targetSize = Self.replyBubbleSize(for: displayed)
        let overflow = targetSize.height > 191 || replyReader?.expanded == true
        label.isHidden = replyReader?.expanded == true
        if overflow {
            let full = replyReader?.expanded == true
            targetSize = CGSize(width: 396, height: full ? 340 : 228)
            replyReader?.update(attr, size: targetSize)
        } else if replyReader?.isHidden == false {
            replyReader?.reset()
        }
        let sizeChanged = abs(shadow.frame.width - targetSize.width) > 0.5 || abs(shadow.frame.height - targetSize.height) > 0.5
        guard sizeChanged || overflow else { return }

        let targetOrigin = computeReplyOrigin(forSize: targetSize) ?? shadow.frame.origin
        let targetFrame = NSRect(origin: targetOrigin, size: targetSize)
        let top: CGFloat = single ? 9 : 13
        let inset: CGFloat = overflow ? 39 : top
        let pad: CGFloat = single ? 6 : 18
        let labelHeight = single ? ceil(font.ascender - font.descender + font.leading) : max(18, targetSize.height - top - inset)
        let labelFrame = NSRect(x: pad, y: single ? floor((targetSize.height - labelHeight) / 2) : inset,
                                width: max(1, targetSize.width - 2 * pad), height: labelHeight)

        if animatedResize && !single && !overflow && !NSWorkspace.shared.accessibilityDisplayShouldReduceMotion {
            NSAnimationContext.runAnimationGroup { ctx in
                ctx.duration = 0.22
                ctx.timingFunction = CAMediaTimingFunction(controlPoints: 0.22, 1.0, 0.36, 1.0)
                ctx.allowsImplicitAnimation = true
                shadow.animator().frame = targetFrame
                label.animator().frame = labelFrame
            }
        } else {
            shadow.frame = targetFrame
            bubble.frame = NSRect(origin: .zero, size: targetSize)
            label.frame = labelFrame
        }
        // The expansion control is interactive before the last token arrives.
        if !shadow.isHidden {
            repositionUserCaptionBar()
            refreshCachedOverlayRectsOnMain()
        }
    }

    private func scheduleReplyAutoHide(forLength charCount: Int) {
        replyHideWorkItem?.cancel()
        replyHideWorkItem = nil
        guard replyReader?.expanded != true, replyRevealState.canAutoHide else {
            deferredReplyAutoHideCharCount = nil
            return
        }
        if deferReplyAutoHideWhileSpeaking && isSpeaking {
            deferredReplyAutoHideCharCount = charCount
            return
        }
        deferredReplyAutoHideCharCount = nil
        let duration = replyAutoHideOverrideSeconds ?? (replyRevealState.isError ? 5.0 : max(6.5, min(14.0, Double(charCount) * 0.08 + 5.0)))
        let item = DispatchWorkItem { [weak self] in
            guard let self, self.replyReader?.expanded != true, self.replyRevealState.canAutoHide else { return }
            if self.deferReplyAutoHideWhileSpeaking && self.isSpeaking {
                self.deferredReplyAutoHideCharCount = charCount
                self.replyHideWorkItem = nil
                return
            }
            self.finishPreviousReply()
        }
        replyHideWorkItem = item
        DispatchQueue.main.asyncAfter(deadline: .now() + duration, execute: item)
    }

    private func finishPreviousReply() {
        if let owner = completedReplyOwner, let text = currentReplyText, Self.compactReply(text),
           let shadow = replyShadowView, !shadow.isHidden, isVisible, !replyRevealState.isError {
            let size = Self.replyBubbleSize(for: text)
            if let origin = computeReplyOrigin(forSize: size) {
                inkView?.keepReply(text, frame: CGRect(origin: origin, size: size), owner: owner)
            }
        }
        hideReplyBubbleImmediate()
    }

    private func hideReplyBubbleImmediate() {
        completedReplyOwner = nil
        deferredReplyAutoHideCharCount = nil
        replyHideWorkItem?.cancel()
        replyHideWorkItem = nil
        cancelReplyRevealTimer()
        replyRevealState.reset()
        replyReader?.reset()
        replyLabel?.stringValue = ""
        replyIsPresented = false
        currentReplyText = nil
        currentErrorPresentation = nil
        repositionUserCaptionBar()
        replyShadowView?.layer?.removeAllAnimations()
        replyShadowView?.isHidden = true
        refreshMousePassthrough(screenPoint: NSEvent.mouseLocation)
        updateWorkingPill()
        refreshCachedOverlayRectsOnMain()
    }

    private func flight(opening: Bool) -> CAKeyframeAnimation? {
        guard let anchor = flightAnchor, let panel, let capsuleShadowView,
              let primary = NSScreen.screens.first else { return nil }
        let point = OverlayCoordinateHelper.cgPointToAppKitScreen(
            CGPoint(x: anchor.x, y: anchor.y), primaryScreenHeight: primary.frame.height)
        guard point.x.isFinite, point.y.isFinite, NSScreen.screens.contains(where: { $0.frame.contains(point) })
        else { return nil }
        let target = panel.canvas.convertPoint(fromScreen: point)
        let motion = ComposerMotion.flight(to: target, diameter: anchor.diameter ?? 56,
                                           from: capsuleShadowView.frame, opening: opening)
        panel.includeFlight(target, anchor: capsuleShadowView.frame)
        let generation = visibilityGeneration
        if opening {
            DispatchQueue.main.asyncAfter(deadline: .now() + motion.duration) { [weak self] in
                guard let self, self.visibilityGeneration == generation, let capsule = self.capsuleShadowView else { return }
                self.panel?.includeFlight(nil, anchor: capsule.frame)
            }
        }
        return motion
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
        if let path = flight(opening: true) { layer.add(path, forKey: "skydiveCapsuleEnter") }
        else { layer.add(springTransform, forKey: "skydiveCapsuleEnter") }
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
            self.onFinishedHiding?()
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
        let path: CAAnimation = flight(opening: false) ?? shrink
        path.fillMode = .forwards
        path.isRemovedOnCompletion = false
        layer.add(path, forKey: "skydiveCapsuleExit")

        NSAnimationContext.runAnimationGroup({ ctx in
            ctx.duration = path.duration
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
        if isEditorEffectivelyVisible {
            (opacity, radius, borderAlpha) = (0.34, 15.0, 0.22)
        } else if isCapsuleHovered {
            (opacity, radius, borderAlpha) = (0.21, 21.0, 0.14)
        } else {
            (opacity, radius, borderAlpha) = (0.16, 18.0, 0.08)
        }
        CATransaction.begin()
        CATransaction.setAnimationDuration(0.18)
        shadowLayer.shadowOpacity = opacity
        shadowLayer.shadowRadius = radius
        let accent = editorFocused && isEditorEffectivelyVisible
        capsuleOutline?.layer?.opacity = accent ? 1 : 0
        capsuleLayer.borderColor = (accent
            ? NSColor.white.withAlphaComponent(0.28)
            : NSColor.black.withAlphaComponent(borderAlpha)).cgColor
        capsuleLayer.borderWidth = accent ? 0.5 : 1
        CATransaction.commit()
    }

    private func stopActivityAnimations() {
        recordingStatusButton?.update(mode: .muted, audioLevel: 0, reducedMotion: true)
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

    func pauseEditorForMenu(_ reason: MenuPause, active: Bool) {
        let previouslyFree = menuPauses.isEmpty
        let changed = active ? menuPauses.insert(reason).inserted : menuPauses.remove(reason) != nil
        guard changed else { return }
        if previouslyFree != menuPauses.isEmpty { onMenuOccupied?(!menuPauses.isEmpty) }
        guard isComposerVirtualMode else { return }
        focusGeneration &+= 1
        let canResume = menuPauses.isEmpty && editorFocused && isVisible && isComposerOpen
        if canResume && (needsInputMethod() || canUseVirtualComposerInput?() != true) {
            acquireNativeFocus()
        } else {
            onComposerCaptureStateChanged?(canResume)
        }
    }

    private func acquireNativeFocus() {
        if enableFocusLeaseRestore {
            _ = focusCoordinator.upgradeToNativeFocus()
        }
        focusGeneration &+= 1
        isComposerVirtualMode = false
        panel?.virtualFocus = false
        onComposerCaptureStateChanged?(false)
        panel?.allowsKeyWindow = true
        panel?.makeKeyAndOrderFront(nil)
        if let field = composerField { panel?.makeFirstResponder(field) }
    }

    public func handleExternalApplicationActivated(pid: pid_t?) {
        guard enableFocusLeaseRestore else { return }
        focusCoordinator.handleExternalApplicationActivated(activatedPID: pid)
    }

    func setComposerOpen(_ open: Bool, focus: Bool = true) {
        awaitingFirstAction = false
        if open {
            guard activeConfirmId == nil else { return }
            cancelSubmitMotion()
            if confirmShadowView?.isHidden == false { dismissConfirmPill(sendResponse: false) }
            reopenLauncherOnFinish = false
            invalidateReview()
        }
        let wasOpen = isComposerOpen
        isComposerOpen = open
        userOpenedComposerDuringActiveState = open && focus && (isWorkingTaskState || isRecordingMicState)
        let canRouteVirtual = open && focus && isVisible && menuPauses.isEmpty && canUseVirtualComposerInput?() == true
        let usingIME = open && focus && needsInputMethod()

        let route: ComposerFocus
        if enableFocusLeaseRestore {
            if open && focus {
                let front: (pid: pid_t?, bundleID: String?) = frontmostAppProvider?() ?? (
                    pid: NSWorkspace.shared.frontmostApplication?.processIdentifier,
                    bundleID: NSWorkspace.shared.frontmostApplication?.bundleIdentifier
                )
                let popup = transientPopupDetector?(front.pid)
                    ?? FocusCoordinator.detectTransientMenuOrPopover(forPID: front.pid)
                let leaseDecision = focusCoordinator.beginSummonSession(
                    frontmostPID: front.pid,
                    frontmostBundleID: front.bundleID,
                    frontmostWindowID: popup.windowID,
                    hasTransientMenuOrPopover: popup.hasTransientPopup,
                    preferNativeForIMEOrClick: usingIME
                )
                switch leaseDecision.mode {
                case .virtual:
                    route = canRouteVirtual && !usingIME ? .virtual : (popup.hasTransientPopup ? .none : .native)
                case .native:
                    route = .native
                case .none:
                    route = .none
                }
            } else {
                route = .none
            }
        } else {
            route = ComposerFocus.resolve(
                requested: open && focus,
                canRoute: canRouteVirtual,
                usingInputMethod: usingIME
            )
        }

        setEditorFocused(open && focus && route != .none)
        composerViewport?.isHidden = !open
        stateLabel?.isHidden = open

        let confirmVisible = (confirmShadowView?.isHidden == false)
        focusGeneration &+= 1
        isComposerVirtualMode = route == .virtual
        panel?.virtualFocus = isComposerVirtualMode
        updateCapsuleElevation()
        if open { panel?.ignoresMouseEvents = false }
        switch route {
        case .virtual:
            // Keep the target application key while TextKit owns selection and undo.
            panel?.allowsKeyWindow = false
            panel?.orderFrontRegardless()
            if let field = composerField, panel?.makeFirstResponder(field) == true,
               panel?.firstResponder === field, panel?.isVisible == true {
                onComposerCaptureStateChanged?(true)
            } else {
                acquireNativeFocus()
            }
        case .native:
            acquireNativeFocus()
        case .none:
            onComposerCaptureStateChanged?(false)
            panel?.allowsKeyWindow = (open && !enableFocusLeaseRestore) || confirmVisible
            panel?.makeFirstResponder(nil)
            if !confirmVisible { panel?.resignKey() }
            if !open && wasOpen && enableFocusLeaseRestore {
                let released = focusCoordinator.releaseFocus()
                if released.wasNative, let returnPID = released.returnTargetPID {
                    onRestorePriorAppFocus?(returnPID)
                }
            }
        }
        updateSendButtonVisibility()
        refreshStatusAppearance()
        layoutCapsuleContents(animated: isVisible)
        refreshMousePassthrough(screenPoint: NSEvent.mouseLocation)
    }

    private func compactWorkingCapsuleTitle() -> String {
        switch currentState {
        case .thinking: return "Thinking"
        case .working: return "Working"
        case .waiting: return "Waiting"
        case .paused: return "Paused"
        default: return "Control computer"
        }
    }

    private func refreshStatusAppearance() {
        updateButtonLabels()
        let showStop = Self.shouldShowStopButton(for: currentState, micStatus: micStatus)
        if isCompactWorkingMode {
            stateLabel?.stringValue = compactWorkingCapsuleTitle()
            stateLabel?.font = NSFont.systemFont(ofSize: 13.5, weight: .medium)
            stateLabel?.textColor = NSColor(srgbRed: 0.14, green: 0.15, blue: 0.18, alpha: 0.95)
        } else {
            let display = Self.compactStatusDisplay(for: currentState, label: lastRawLabel, detail: lastRawDetail)
            let status = display.isPlaceholder || Self.shouldShowStopButton(for: currentState) ? "Control computer" : display.text
            stateLabel?.stringValue = status
            stateLabel?.font = NSFont.systemFont(ofSize: 13, weight: .regular)
            stateLabel?.textColor = NSColor(srgbRed: 0.44, green: 0.46, blue: 0.50, alpha: 1.0)
        }
        updateWorkingPill()

        let reduceMotion = NSWorkspace.shared.accessibilityDisplayShouldReduceMotion
        if isVisible && isCompactRecordingMode {
            recordingStatusButton?.update(
                mode: recordingIndicatorMode(),
                audioLevel: smoothedAudioLevel,
                reducedMotion: reduceMotion
            )
        } else {
            recordingStatusButton?.update(mode: .muted, audioLevel: 0, reducedMotion: true)
        }

        stopButton?.isHidden = !showStop
        micButton?.isHidden = showStop
    }

    private var showsMouseSubmit: Bool {
        !Self.shouldShowStopButton(for: currentState, micStatus: micStatus) &&
            Self.shouldShowSendButton(composerOpen: isComposerOpen, text: composerField?.string ?? "",
                                      state: currentState, hasMarkedText: composerField?.hasMarkedText() == true)
    }

    private func updateSendButtonVisibility() {
        if sendButton?.isHidden == showsMouseSubmit { layoutCapsuleContents(animated: false) }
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

    private func layoutCapsuleContents(animated: Bool, refreshPointer: Bool = true) {
        guard let panel, let shadowWrapper = capsuleShadowView else { return }
        updateCapsuleElevation()

        let showStop = Self.shouldShowStopButton(for: currentState, micStatus: micStatus)
        let showSend = showsMouseSubmit
        let compactRecording = isCompactRecordingMode
        let compactWorking = isCompactWorkingMode
        let showEditor = isEditorEffectivelyVisible
        let showClose = isCapsuleHovered
        let centerX: CGFloat = (compactRecording || compactWorking) ? 16 : 13
        let limit = max(1, screenVisibleFrame(for: customCapsuleScreenOrigin).width - 104)
        let compact = min(Self.compactIdleWidth, limit)
        let lineSpace = compact - centerX - 68
        let expanded = showEditor && composerField?.needsExpansion(available: lineSpace) == true

        let targetWidth: CGFloat
        if compactRecording {
            let isMuted = (micStatus == .muted || micStatus == .paused)
            targetWidth = min(limit, isMuted ? Self.compactMutedWidth : Self.compactRecordingWidth)
        } else if compactWorking {
            let font = NSFont.systemFont(ofSize: 13.5, weight: .medium)
            let textW = ceil((compactWorkingCapsuleTitle() as NSString).size(withAttributes: [.font: font]).width)
            let fitWidth = max(Self.compactActiveWidth, min(188, 16 + textW + 14 + 24 + 6))
            targetWidth = min(limit, fitWidth)
        } else if expanded {
            targetWidth = min(limit, Self.expandedComposerWidth)
        } else {
            targetWidth = compact
        }

        // Single fixed right-side action slot: Mic (idle) OR Stop (recording/working) — never both.
        let trailing: CGFloat = 38 + (showSend ? 30 : 0)
        let singleLineWidth = max(1, targetWidth - centerX - trailing)
        let multiline = expanded && (composerField?.visibleHeight(width: singleLineWidth) ?? 20) > 20
        let centerWidth = multiline ? max(1, targetWidth - centerX * 2) : singleLineWidth
        let inputHeight = showEditor ? composerField?.visibleHeight(width: centerWidth) ?? 20 : 20
        let height = Self.capsuleHeight + (multiline ? inputHeight + 6 : max(0, inputHeight - 20))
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
                y: screenVisible.maxY - height - 12.0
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
        if panel.canvas.frame != desiredHUDDisplay {
            syncPanelFrameToScreens(hudAnchor: CGPoint(x: frame.midX, y: frame.midY))
        }
        let targetFrame = panel.canvas.convertFromScreen(frame)

        let applyFrames: (Bool) -> Void = { useAnimator in
            if useAnimator {
                shadowWrapper.animator().frame = targetFrame
                self.capsuleView?.animator().frame = NSRect(origin: .zero, size: targetFrame.size)
            } else {
                shadowWrapper.frame = targetFrame
                self.capsuleView?.frame = shadowWrapper.bounds
            }

            let iconY: CGFloat = 6
            self.closeButton?.isHidden = !showClose
            self.closeButton?.frame = NSRect(x: -4, y: height - 15, width: 20, height: 20)

            // Fixed right-side action slot centered at (targetWidth - 18, 18):
            // Stop (■) when recording/working, Mic (🎤) when idle — strictly mutually exclusive.
            self.stopButton?.isHidden = !showStop
            self.stopButton?.frame = NSRect(x: targetWidth - 30, y: iconY, width: 24, height: 24)
            self.micButton?.isHidden = showStop
            self.micButton?.frame = NSRect(x: targetWidth - 32, y: 4, width: 28, height: 28)

            self.sendButton?.isHidden = !showSend
            if showSend {
                self.sendButton?.frame = NSRect(x: targetWidth - 60, y: iconY, width: 24, height: 24)
            }

            self.recordingStatusButton?.isHidden = !compactRecording
            if compactRecording {
                let recW = max(44, targetWidth - 30 - 14 - 8)
                self.recordingStatusButton?.frame = NSRect(x: 14, y: 4, width: recW, height: 28)
            }

            self.composerViewport?.isHidden = !showEditor
            self.stateLabel?.isHidden = showEditor || compactRecording
            let labelHeight: CGFloat = compactWorking ? 19 : 18
            let labelY: CGFloat = floor((Self.capsuleHeight - labelHeight) / 2.0)
            self.stateLabel?.frame = NSRect(x: centerX, y: labelY, width: centerWidth, height: labelHeight)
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

        // The editor and its clip view must agree on the text width immediately.
        // Animating the scroll view independently also breaks marked-text ranges.
        if showEditor {
            let editorFrame = NSRect(x: centerX, y: height - inputHeight - 8,
                                     width: centerWidth, height: inputHeight)
            if composerViewport?.frame != editorFrame { composerViewport?.frame = editorFrame }
        }

        repositionConfirmPill()
        repositionReplyBubble()
        repositionUserCaptionBar()
        positionWorkingPill(frame: targetFrame)
        repositionBanner()
        if refreshPointer { refreshMousePassthrough(screenPoint: NSEvent.mouseLocation) }
        refreshCachedOverlayRectsOnMain()
    }

    private func updateWorkingPill() {
        let status = Self.compactStatusDisplay(
            for: currentState,
            label: lastRawLabel,
            detail: lastRawDetail,
            suppressNonTerminalReplyBubble: self.suppressNonTerminalReplyBubble
        )
        let genericCompactLabels: Set<String> = [
            "working", "working…", "working...",
            "thinking", "thinking…", "thinking...",
            "waiting", "waiting…", "waiting...",
            "paused",
        ]
        let isGenericWorkingText = status.isPlaceholder || genericCompactLabels.contains(status.text.lowercased())
        // Avoid repeating generic "Working"/"Thinking" underneath the compact
        // "Working [■]" capsule; only show WorkingPill for specific step details,
        // safety checks, or when the composer editor is open during a task.
        let caption: String
        switch currentState {
        case .thinking:
            caption = isGenericWorkingText ? (isCompactWorkingMode ? "" : "Thinking") : status.text
        case .working:
            caption = isGenericWorkingText ? (isCompactWorkingMode ? "" : "Working") : status.text
        case .waiting:
            caption = isGenericWorkingText ? (isCompactWorkingMode ? "" : "Waiting") : status.text
        case .paused:
            caption = isGenericWorkingText ? (isCompactWorkingMode ? "" : "Paused") : status.text
        default:
            caption = ""
        }
        let available = isVisible && !replyIsPresented && confirmShadowView?.isHidden != false
        // Always keep the main capsule HUD visible (do not swap to the blue blossom orb).
        if isVisible { capsuleShadowView?.isHidden = false }
        let text = showingSafetyWait ? "Checking this action for safety…" : caption
        workingPill?.display(showingSafetyWait ? .waiting : currentState, caption: text,
            visible: available && (showingSafetyWait || !text.isEmpty),
            level: smoothedAudioLevel, standalone: false)
        positionWorkingPill()
        repositionUserCaptionBar()
    }

    private func positionWorkingPill(frame: CGRect? = nil) {
        guard let panel, let pill = workingPill, let target = frame ?? capsuleShadowView?.frame else { return }
        let screen = panel.canvas.convertToScreen(target)
        let visible = screenVisibleFrame(for: CGPoint(x: screen.midX, y: screen.midY))
        let height: CGFloat = WorkingPill.captionHeight
        let gap: CGFloat = 6
        let width = min(280, visible.width - 32)
        let x = min(visible.maxX - width - 16, max(visible.minX + 16, screen.midX - width / 2))
        let below = screen.minY - height - gap
        let y = below < visible.minY + 12 ? screen.maxY + gap : below
        pill.frame = panel.canvas.convertFromScreen(CGRect(x: x, y: y, width: width, height: height))
        if isVisible, !pill.isHidden { panel.fitControls(target) }
    }

    public func showUserCaption(_ text: String, isFinal: Bool, source: String = "voice") {
        // Show floating transcript captions ONLY for voice input (never for typed text).
        guard source == "voice" else { return }
        DispatchQueue.main.async { [weak self] in
            guard let self else { return }
            let trimmed = text.trimmingCharacters(in: .whitespacesAndNewlines)
            guard !trimmed.isEmpty else {
                self.userCaptionView?.hideImmediate()
                self.refreshCachedOverlayRectsOnMain()
                return
            }
            if !self.isVisible { return }
            guard let caption = self.userCaptionView else { return }
            caption.update(text: trimmed, isFinal: isFinal, source: source, autoHideAfter: 5.5) { [weak self] in
                self?.refreshCachedOverlayRectsOnMain()
            }
            self.repositionUserCaptionBar()
            self.refreshCachedOverlayRectsOnMain()
        }
    }

    public func hideUserCaption() {
        DispatchQueue.main.async { [weak self] in
            guard let self else { return }
            self.userCaptionView?.hideImmediate()
            self.refreshCachedOverlayRectsOnMain()
        }
    }

    private func repositionUserCaptionBar() {
        guard let panel, let caption = userCaptionView, !caption.isHidden,
              let target = capsuleShadowView?.frame else { return }
        let screen = panel.canvas.convertToScreen(target)
        let visible = screenVisibleFrame(for: CGPoint(x: screen.midX, y: screen.midY))
        let size = caption.preferredSize(for: caption.currentText, maxAvailableWidth: visible.width - 48)
        let x = min(visible.maxX - size.width - 16, max(visible.minX + 16, screen.midX - size.width / 2))
        let gap: CGFloat = 10

        // Never overlap the model's Reply Bubble or WorkingPill.
        let capsuleInUpperHalf = screen.midY > visible.midY
        let y: CGFloat
        if capsuleInUpperHalf {
            var lowestEdge = screen.minY
            if let pill = workingPill, !pill.isHidden {
                let pillScreen = panel.canvas.convertToScreen(pill.frame)
                if pillScreen.minY < lowestEdge { lowestEdge = pillScreen.minY }
            }
            if let reply = replyShadowView, !reply.isHidden, reply.alphaValue > 0.01 {
                let replyScreen = panel.canvas.convertToScreen(reply.frame)
                if replyScreen.minY < lowestEdge { lowestEdge = replyScreen.minY }
            }
            y = max(visible.minY + 12, lowestEdge - size.height - gap)
        } else {
            var highestEdge = screen.maxY
            if let pill = workingPill, !pill.isHidden {
                let pillScreen = panel.canvas.convertToScreen(pill.frame)
                if pillScreen.maxY > highestEdge { highestEdge = pillScreen.maxY }
            }
            if let reply = replyShadowView, !reply.isHidden, reply.alphaValue > 0.01 {
                let replyScreen = panel.canvas.convertToScreen(reply.frame)
                if replyScreen.maxY > highestEdge { highestEdge = replyScreen.maxY }
            }
            let above = highestEdge + gap
            y = above + size.height <= visible.maxY - 12
                ? above
                : max(visible.minY + 12, screen.minY - size.height - gap)
        }
        caption.frame = panel.canvas.convertFromScreen(CGRect(x: x, y: y, width: size.width, height: size.height))
        if isVisible { panel.fitControls(target) }
    }

    private func computeReplyOrigin(forSize replySize: CGSize, preferBelow: Bool = false) -> CGPoint? {
        guard let panel, let capsule = capsuleShadowView else { return nil }
        let capsuleMidScreen = CGPoint(
            x: panel.canvas.frame.origin.x + capsule.frame.midX,
            y: panel.canvas.frame.origin.y + capsule.frame.midY
        )
        let screenVisible = screenVisibleFrame(for: capsuleMidScreen)
        let localVisible = CGRect(
            x: screenVisible.origin.x - panel.canvas.frame.origin.x,
            y: screenVisible.origin.y - panel.canvas.frame.origin.y,
            width: screenVisible.width,
            height: screenVisible.height
        )
        let base: CGPoint
        if preferBelow {
            let gap: CGFloat = 8
            let margin: CGFloat = 16
            let minX = localVisible.minX + margin
            let maxX = max(minX, localVisible.maxX - replySize.width - margin)
            let clampedX = max(minX, min(maxX, capsule.frame.midX - replySize.width / 2.0))
            let belowY = capsule.frame.minY - replySize.height - gap
            let chosenY = belowY >= localVisible.minY + margin
                ? belowY
                : min(localVisible.maxY - replySize.height - margin, capsule.frame.maxY + gap)
            base = CGPoint(x: clampedX, y: max(localVisible.minY + margin, chosenY))
        } else {
            base = Self.clampedReplyOrigin(
                capsuleFrame: capsule.frame,
                replySize: replySize,
                visibleBounds: localVisible,
                gap: replySize.height <= 44 && customCapsuleScreenOrigin == nil && currentAnchor == nil
                    ? 43 : 10
            )
        }
        var rect = CGRect(origin: base, size: replySize)
        for other in (inkView?.replyFrames ?? []).sorted(by: { $0.maxY > $1.maxY }) {
            guard rect.insetBy(dx: -5, dy: -10).intersects(other) else { continue }
            let next = other.minY - 11 - rect.height
            guard next >= localVisible.minY + 12 else { break }
            rect.origin.y = next
        }
        return rect.origin
    }

    private func repositionReplyBubble() {
        guard let reply = replyShadowView,
              let origin = computeReplyOrigin(forSize: reply.frame.size, preferBelow: replyRevealState.isError) else { return }
        reply.setFrameOrigin(origin)
    }

    private func repositionConfirmPill() {
        guard let panel, let capsule = capsuleShadowView, let confirm = confirmShadowView else { return }
        let localAnchor: CGRect = {
            guard let rawAnchor = confirmAnchor, let localPt = cgPointToOverlayView(rawAnchor) else {
                return capsule.frame
            }
            let canvasBounds = CGRect(origin: .zero, size: panel.canvas.frame.size)
            guard canvasBounds.contains(localPt) else {
                return capsule.frame
            }
            return CGRect(x: localPt.x - 8, y: localPt.y - 8, width: 16, height: 16)
        }()
        let capsuleMidScreen = CGPoint(
            x: panel.canvas.frame.origin.x + localAnchor.midX,
            y: panel.canvas.frame.origin.y + localAnchor.midY
        )
        let screenVisible = screenVisibleFrame(for: capsuleMidScreen)
        let localVisible = CGRect(
            x: screenVisible.origin.x - panel.canvas.frame.origin.x,
            y: screenVisible.origin.y - panel.canvas.frame.origin.y,
            width: screenVisible.width,
            height: screenVisible.height
        )
        let origin = Self.clampedConfirmOrigin(
            capsuleFrame: localAnchor,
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
        banner.setFrameOrigin(NSPoint(x: sx - panel.canvas.frame.origin.x, y: sy - panel.canvas.frame.origin.y))
    }

    private func cgPointToOverlayView(_ cgPoint: CGPoint) -> CGPoint? {
        guard let panel, let primaryH = NSScreen.screens.first?.frame.height else { return nil }
        let appPt = OverlayCoordinateHelper.cgPointToAppKitScreen(cgPoint, primaryScreenHeight: primaryH)
        return CGPoint(x: appPt.x - panel.canvas.frame.origin.x, y: appPt.y - panel.canvas.frame.origin.y)
    }

    private func installMouseMonitors() {
        globalMouseMonitor = NSEvent.addGlobalMonitorForEvents(
            matching: [.mouseMoved, .leftMouseDown, .rightMouseDown, .otherMouseDown]
        ) { [weak self] event in
            guard let self else { return }
            if event.type == .mouseMoved &&
                !self.isVisible &&
                !self.isDraggingCapsule &&
                self.workingPill == nil &&
                self.replyReader == nil &&
                self.activeConfirmId == nil {
                return
            }
            let pt = NSEvent.mouseLocation
            self.refreshMousePassthrough(screenPoint: pt)
            if event.type != .mouseMoved && self.isComposerOpen && self.editorFocused {
                if let panel = self.panel, let capsule = self.capsuleShadowView, !capsule.isHidden {
                    let localPt = NSPoint(x: pt.x - panel.canvas.frame.origin.x, y: pt.y - panel.canvas.frame.origin.y)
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
        inputSourceObserver = DistributedNotificationCenter.default().addObserver(
            forName: Notification.Name(kTISNotifySelectedKeyboardInputSourceChanged as String),
            object: nil, queue: .main
        ) { [weak self] _ in
            guard let self, self.isVisible, self.isComposerVirtualMode, self.editorFocused,
                  self.menuPauses.isEmpty, self.needsInputMethod() else { return }
            self.acquireNativeFocus()
        }
        workspaceActivateObserver = NSWorkspace.shared.notificationCenter.addObserver(
            forName: NSWorkspace.didActivateApplicationNotification,
            object: nil,
            queue: .main
        ) { [weak self] note in
            guard let self else { return }
            let activatedPID = (note.userInfo?[NSWorkspace.applicationUserInfoKey] as? NSRunningApplication)?.processIdentifier
            self.handleExternalApplicationActivated(pid: activatedPID)
            guard self.isComposerOpen else { return }
            self.setComposerOpen(false)
        }
        if let panel = self.panel {
            panelResignKeyObserver = NotificationCenter.default.addObserver(
                forName: NSWindow.didResignKeyNotification,
                object: panel,
                queue: .main
            ) { [weak self] _ in
                guard let self, self.isComposerOpen, self.editorFocused else { return }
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

    func refreshMousePassthrough(screenPoint: NSPoint) {
        guard let panel else { return }
        if isDraggingCapsule {
            if panel.ignoresMouseEvents {
                panel.ignoresMouseEvents = false
            }
            return
        }
        let localPt = NSPoint(
            x: screenPoint.x - panel.canvas.frame.origin.x,
            y: screenPoint.y - panel.canvas.frame.origin.y
        )
        var interactive = workingPill?.containsControl(localPt) == true
        if let rootView, replyReader?.containsControl(localPt, in: rootView) == true { interactive = true }
        for view in [capsuleShadowView, confirmShadowView] {
            if let view, !view.isHidden, view.frame.contains(localPt) {
                interactive = true
                break
            }
        }
        let hoveredCapsule = (capsuleShadowView != nil && capsuleShadowView?.isHidden == false && capsuleShadowView!.frame.contains(localPt))
        if hoveredCapsule != isCapsuleHovered {
            isCapsuleHovered = hoveredCapsule
            // Hit-testing already has the event point. Re-reading the physical
            // cursor here can immediately undo the hover and hide the close icon.
            layoutCapsuleContents(animated: false, refreshPointer: false)
        }
        let desiredIgnoresMouseEvents = !interactive
        if panel.ignoresMouseEvents != desiredIgnoresMouseEvents {
            panel.ignoresMouseEvents = desiredIgnoresMouseEvents
        }
    }

    private func tickConfirmCountdown() {
        confirmRemainingSeconds -= 1
        if confirmRemainingSeconds <= 0 {
            dismissConfirmPill(sendResponse: true)
        } else {
            confirmShadowView?.expire(in: confirmRemainingSeconds)
        }
    }

    private func dismissConfirmPill(sendResponse: Bool) {
        confirmTimer?.invalidate()
        confirmTimer = nil
        confirmShadowView?.isHidden = true
        updateWorkingPill()
        let id = activeConfirmId
        activeConfirmId = nil
        panel?.allowsKeyWindow = (isComposerOpen && !isComposerVirtualMode)
        if !isComposerOpen {
            panel?.makeFirstResponder(nil)
            panel?.resignKey()
        }
        refreshMousePassthrough(screenPoint: NSEvent.mouseLocation)
        refreshCachedOverlayRectsOnMain()
        if sendResponse, let id {
            onCancelConfirmation?(id)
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

    @objc private func onCloseClicked() {
        onStop?()
        onRequestDismissCapsule?()
    }

    @objc private func onMicClicked() {
        guard composerField?.hasMarkedText() != true else { return }
        if let onMicrophoneAction { onMicrophoneAction(displayedMicAction) }
        else { onToggleMic?() }
    }

    @objc private func onRecordingToggleMuteClicked() {
        let action = micStatus.buttonAction(showsStop: true)
        if let onMicrophoneAction { onMicrophoneAction(action) }
        else { onToggleMic?() }
    }

    @objc private func onStopClicked() {
        onStop?()
    }

    @MainActor @objc private func onComposerSubmitClicked() {
        guard showsMouseSubmit else { return }
        submitComposerText()
    }

    private func cancelSubmitMotion() {
        submittedInk?.removeFromSuperlayer()
        capsuleView?.layer?.removeAnimation(forKey: "submit")
        stateLabel?.layer?.removeAnimation(forKey: "submit")
    }

    @MainActor private func submitComposerText(reopen: Bool = false) {
        // A host setting can still be changing after its menu disappears.
        // Keep the draft intact until the host explicitly releases the pause.
        guard isComposerOpen, activeConfirmId == nil, let field = composerField, !field.hasMarkedText() else { return }
        guard menuPauses.isEmpty else {
            if menuPauses.contains(.host) { composerMenu.refreshHostUI?() }
            showBanner("Close the menu and send again. Draft kept.")
            return
        }
        let text = field.string.trimmingCharacters(in: .whitespacesAndNewlines)
        guard !text.isEmpty, canSubmitText?(text) != false else { return }
        let ink = composerViewport.flatMap { SubmitMotion.capture($0) }
        field.sent(text)
        capsuleAvoidanceY = nil
        finishPreviousReply()
        // Read-only turns keep their caret. Before the first desktop
        // input the coordinator releases an unedited, submitted editor.
        if editorFocused && !reopen {
            awaitingFirstAction = true
            updateComposition()
        } else {
            setComposerOpen(true, focus: false)
        }
        reopenLauncherOnFinish = reopen
        if let ink, let capsule = capsuleView?.layer, let target = composerViewport?.frame,
           capsuleShadowView?.isHidden == false {
            SubmitMotion.play(ink, in: capsule, label: stateLabel?.layer, target: target)
            submittedInk = ink.superlayer
        }
        onSubmitText?(text)
    }

    // MARK: - Port C HUD State Inspection & Snapshot Helpers

    public var isHudVisible: Bool {
        isVisible
    }

    public var isComposerExpanded: Bool {
        isComposerOpen
    }

    public var isReplyBubbleVisible: Bool {
        replyIsPresented && replyShadowView?.isHidden == false
    }

    public var displayedReplyBubbleText: String? {
        guard isReplyBubbleVisible else { return nil }
        return currentReplyText
    }

    public var isWorkingPillVisible: Bool {
        guard let pill = workingPill else { return false }
        return !pill.isHidden && !pill.captionText.isEmpty
    }

    public var displayedWorkingPillCaption: String? {
        guard let pill = workingPill, !pill.isHidden else { return nil }
        return pill.captionText
    }

    public var isUserCaptionVisible: Bool {
        guard let caption = userCaptionView else { return false }
        return !caption.isHidden && !caption.currentText.isEmpty
    }

    public var displayedUserCaptionText: String? {
        guard let caption = userCaptionView, !caption.isHidden, !caption.currentText.isEmpty else { return nil }
        return caption.currentText
    }

    public var isConfirmCardVisible: Bool {
        confirmShadowView?.isHidden == false
    }

    public var isClickReviewPillVisible: Bool {
        clickReviewPill != nil && clickReviewPill?.window?.isVisible == true
    }

    // MARK: - UX Polish Test Inspection Helpers

    public var capsuleFrameForTesting: CGRect {
        capsuleShadowView?.frame ?? .zero
    }

    public var isMicButtonVisibleForTesting: Bool {
        micButton.map { !$0.isHidden } ?? false
    }

    public var isStopButtonVisibleForTesting: Bool {
        stopButton.map { !$0.isHidden } ?? false
    }

    public var micButtonCenterInCapsuleForTesting: CGPoint {
        guard let f = micButton?.frame else { return .zero }
        return CGPoint(x: f.midX, y: f.midY)
    }

    public var stopButtonCenterInCapsuleForTesting: CGPoint {
        guard let f = stopButton?.frame else { return .zero }
        return CGPoint(x: f.midX, y: f.midY)
    }

    public var isRecordingIndicatorVisibleForTesting: Bool {
        recordingStatusButton.map { !$0.isHidden } ?? false
    }

    public var isRecordingDotsAnimatingForTesting: Bool {
        recordingStatusButton?.isAnimatingDotsForTesting ?? false
    }

    public var isRecordingMutedGlyphVisibleForTesting: Bool {
        recordingStatusButton?.isMutedGlyphVisibleForTesting ?? false
    }

    public var isRecordingLiveIndicatorVisibleForTesting: Bool {
        recordingStatusButton?.isLiveIndicatorVisibleForTesting ?? false
    }

    public var isEditorVisibleForTesting: Bool {
        composerViewport.map { !$0.isHidden } ?? false
    }

    func clickRecordingIndicatorForTesting() {
        guard let recBtn = recordingStatusButton, let capsule = capsuleView else { return }
        let midInCapsule = NSPoint(x: recBtn.frame.midX, y: recBtn.frame.midY)
        let hit = capsule.hitTest(midInCapsule)
        if hit === recBtn && recBtn.acceptsFirstMouse(for: nil) {
            recBtn.performClick(nil)
        }
    }

    func recordingIndicatorHitTargetsSelfForTesting() -> Bool {
        guard let recBtn = recordingStatusButton, let capsule = capsuleView, !recBtn.isHidden else { return false }
        let leftInCapsule = NSPoint(x: recBtn.frame.minX + 6, y: recBtn.frame.midY)
        let midInCapsule = NSPoint(x: recBtn.frame.midX, y: recBtn.frame.midY)
        return capsule.hitTest(leftInCapsule) === recBtn &&
            capsule.hitTest(midInCapsule) === recBtn &&
            recBtn.acceptsFirstMouse(for: nil)
    }

    public var isReplyErrorIconVisibleForTesting: Bool {
        replyIconView.map { !$0.isHidden } ?? false
    }

    public var displayedCapsuleStateTextForTesting: String? {
        guard let label = stateLabel, !label.isHidden else { return nil }
        return label.stringValue
    }

    var isInkCloseButtonVisibleForTesting: Bool {
        if inkView?.isCloseButtonVisibleForTesting == true { return true }
        return secondaryCanvases.values.contains { $0.inkView.isCloseButtonVisibleForTesting }
    }

    @MainActor
    func refreshInkCloseButtonsForTesting(cursorOverride: CGPoint? = nil) {
        inkView?.refreshCloseButtonForTesting(cursorOverride: cursorOverride)
        for canvas in secondaryCanvases.values {
            canvas.inkView.refreshCloseButtonForTesting(cursorOverride: cursorOverride)
        }
    }

    public var isReplyAutoHideDeferredForSpeech: Bool {
        deferredReplyAutoHideCharCount != nil && replyHideWorkItem == nil
    }

    public var totalActiveAnnotationCount: Int {
        let primary = inkView?.activeAnnotationCount ?? 0
        let secondary = secondaryCanvases.values.reduce(0) { $0 + $1.inkView.activeAnnotationCount }
        return primary + secondary
    }

    public var secondaryCanvasIgnoreMouseEventsFlags: [Bool] {
        secondaryCanvases.values.map(\.panel.ignoresMouseEvents)
    }

    /// Captures a cropped AppKit PNG of the active HUD region (capsule, working pill,
    /// reply bubble, confirm card, and active canvas annotations) for §02A-C screenshot retention.
    @MainActor
    public func captureHUDRegionSnapshotPNG(padding: CGFloat = 28, minimumScale: CGFloat = 1.0) -> Data? {
        guard let root = rootView, root.bounds.width > 0, root.bounds.height > 0 else { return nil }
        root.layoutSubtreeIfNeeded()
        panel?.canvas.contentView?.layoutSubtreeIfNeeded()
        var union = CGRect.null
        for candidate in [capsuleShadowView, workingPill, replyShadowView, confirmShadowView] {
            if let view = candidate, !view.isHidden, view.frame.width > 0, view.frame.height > 0 {
                union = union.isNull ? view.frame : union.union(view.frame)
            }
        }
        if let ink = inkView, ink.activeAnnotationCount > 0 {
            for layer in ink.layer?.sublayers ?? [] where layer.frame.width > 1 && layer.frame.height > 1 {
                let f = layer.frame.intersection(root.bounds)
                if !f.isNull, !f.isEmpty {
                    union = union.isNull ? f : union.union(f)
                }
            }
        }
        let targetRect: CGRect
        if union.isNull {
            targetRect = CGRect(x: max(0, root.bounds.midX - 240), y: max(0, root.bounds.maxY - 180),
                                width: min(480, root.bounds.width), height: min(180, root.bounds.height))
        } else {
            targetRect = union.insetBy(dx: -padding, dy: -padding).intersection(root.bounds)
        }
        guard !targetRect.isEmpty else { return nil }
        let backingScale = max(minimumScale, panel?.backingScaleFactor ?? 1.0)
        func makeScaledRep() -> NSBitmapImageRep? {
            if backingScale <= 1.01 {
                return root.bitmapImageRepForCachingDisplay(in: targetRect)
            }
            let pw = max(1, Int(ceil(targetRect.width * backingScale)))
            let ph = max(1, Int(ceil(targetRect.height * backingScale)))
            guard let rep = NSBitmapImageRep(
                bitmapDataPlanes: nil,
                pixelsWide: pw,
                pixelsHigh: ph,
                bitsPerSample: 8,
                samplesPerPixel: 4,
                hasAlpha: true,
                isPlanar: false,
                colorSpaceName: .calibratedRGB,
                bytesPerRow: 0,
                bitsPerPixel: 0
            ) else { return nil }
            rep.size = targetRect.size
            return rep
        }
        guard let rootRep = makeScaledRep() else { return nil }
        root.cacheDisplay(in: targetRect, to: rootRep)
        guard let canvasView = panel?.canvas.contentView,
              let canvasRep = makeScaledRep() else {
            return rootRep.representation(using: .png, properties: [:])
        }
        canvasView.cacheDisplay(in: targetRect, to: canvasRep)
        guard let outRep = makeScaledRep() else {
            return rootRep.representation(using: .png, properties: [:])
        }
        NSGraphicsContext.saveGraphicsState()
        if let ctx = NSGraphicsContext(bitmapImageRep: outRep) {
            NSGraphicsContext.current = ctx
            canvasRep.draw(in: CGRect(origin: .zero, size: targetRect.size))
            rootRep.draw(in: CGRect(origin: .zero, size: targetRect.size))
        }
        NSGraphicsContext.restoreGraphicsState()
        return outRep.representation(using: .png, properties: [:])
    }
}
