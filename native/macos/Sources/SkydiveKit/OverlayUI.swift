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
        for (_, item) in streaming {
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
public final class OverlayWindowController: NSObject, NSTextFieldDelegate, OverlayCommandVisuals {
    public var onSubmitText: ((String) -> Void)?
    public var onToggleMic: (() -> Void)?
    public var onToggleMode: (() -> Void)?
    public var onOpenSettings: (() -> Void)?
    public var onStop: (() -> Void)?
    public var onConfirmResponse: ((String, Bool) -> Void)?
    public var onSpeakText: ((String) -> Void)?
    public var onComposerCaptureStateChanged: ((Bool) -> Void)?
    public var canUseVirtualComposerInput: (() -> Bool)?

    private var panel: OverlayPanel?
    private var rootView: NSView?
    private var cursorView: AgentCursorView?
    private var inkView: InkLayerView?

    // Floating Capsule HUD
    private var capsuleView: NSVisualEffectView?
    private var statusDot: NSView?
    private var audioRingLayer: CAShapeLayer?
    private var stateLabel: NSTextField?
    private var modeButton: NSButton?
    private var micButton: NSButton?
    private var composerButton: NSButton?
    private var settingsButton: NSButton?
    private var stopButton: NSButton?

    // Composer drawer
    private var composerView: NSVisualEffectView?
    private var composerField: NSTextField?
    private var isComposerOpen = false
    private var isComposerVirtualMode = false
    private var virtualComposerBuffer = VirtualComposerBuffer()

    // Confirm Pill
    private var confirmView: NSVisualEffectView?
    private var confirmTitleLabel: NSTextField?
    private var confirmCountdownLabel: NSTextField?
    private var activeConfirmId: String?
    private var confirmRemainingSeconds: Int = 0
    private var confirmTimer: Timer?
    private var isConfirmHovered = false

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
    private var isMicActive = false
    private let allowDemoCapture: Bool

    public static func resolveSharingType(allowDemoCapture: Bool) -> NSWindow.SharingType {
        allowDemoCapture ? .readOnly : .none
    }

    public init(allowDemoCapture: Bool = false) {
        self.allowDemoCapture = allowDemoCapture
        super.init()
    }

    deinit {
        if let g = globalMouseMonitor { NSEvent.removeMonitor(g) }
        if let l = localMouseMonitor { NSEvent.removeMonitor(l) }
    }

    public func ensureCreated() {
        DispatchQueue.main.async { [weak self] in
            self?.buildPanelIfNeeded()
        }
    }

    public func setVisibility(visible: Bool, openComposer: Bool = false, anchor: SkydiveAnchor? = nil) {
        DispatchQueue.main.async { [weak self] in
            guard let self else { return }
            self.buildPanelIfNeeded()
            if let anchor {
                self.currentAnchor = anchor
            }
            self.isVisible = visible
            if visible {
                self.repositionCapsule()
                self.capsuleView?.isHidden = false
                if openComposer {
                    self.setComposerOpen(true)
                }
                self.panel?.orderFrontRegardless()
            } else {
                self.setComposerOpen(false)
                self.capsuleView?.isHidden = true
                self.inkView?.clearAll()
                self.cursorView?.hideCursor()
                self.dismissConfirmPill(sendResponse: false)
                self.panel?.orderOut(nil)
            }
            self.refreshMousePassthrough(screenPoint: NSEvent.mouseLocation)
        }
    }

    public func toggleComposer() {
        DispatchQueue.main.async { [weak self] in
            guard let self else { return }
            self.buildPanelIfNeeded()
            if !self.isVisible {
                self.isVisible = true
                self.repositionCapsule()
                self.capsuleView?.isHidden = false
                self.panel?.orderFrontRegardless()
                self.setComposerOpen(true)
            } else {
                self.setComposerOpen(!self.isComposerOpen)
            }
        }
    }

    public func updateState(_ state: BuddyState, label: String, detail: String?) {
        DispatchQueue.main.async { [weak self] in
            guard let self else { return }
            self.buildPanelIfNeeded()
            self.currentState = state
            if state == .thinking || state == .working {
                if self.isComposerOpen {
                    self.setComposerOpen(false)
                } else {
                    let confirmVisible = (self.confirmView?.isHidden == false)
                    self.panel?.allowsKeyWindow = confirmVisible
                    if !confirmVisible {
                        self.panel?.makeFirstResponder(nil)
                        self.panel?.resignKey()
                    }
                    self.refreshMousePassthrough(screenPoint: NSEvent.mouseLocation)
                }
            }
            let displayText = (detail?.isEmpty == false) ? "\(label) · \(detail!)" : label
            self.stateLabel?.stringValue = displayText.isEmpty ? state.rawValue.capitalized : displayText
            self.statusDot?.layer?.backgroundColor = self.colorForState(state).cgColor
        }
    }

    public func updateMode(_ mode: SkydiveMode) {
        DispatchQueue.main.async { [weak self] in
            guard let self else { return }
            self.buildPanelIfNeeded()
            self.currentMode = mode
            self.modeButton?.title = mode.rawValue.capitalized
        }
    }

    public func updateAudioLevel(_ level: Double, micActive: Bool) {
        DispatchQueue.main.async { [weak self] in
            guard let self else { return }
            self.isMicActive = micActive
            self.micButton?.contentTintColor = micActive ? .systemRed : .labelColor
            let clamped = CGFloat(max(0.0, min(1.0, level)))
            CATransaction.begin()
            CATransaction.setDisableActions(true)
            self.audioRingLayer?.transform = CATransform3DMakeScale(1.0 + clamped * 0.65, 1.0 + clamped * 0.65, 1.0)
            self.audioRingLayer?.opacity = micActive ? Float(0.35 + clamped * 0.65) : 0.0
            CATransaction.commit()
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
            self.repositionConfirmPill()
            self.confirmView?.isHidden = false
            self.panel?.allowsKeyWindow = true
            self.panel?.orderFrontRegardless()
            self.refreshMousePassthrough(screenPoint: NSEvent.mouseLocation)

            self.confirmTimer = Timer.scheduledTimer(withTimeInterval: 1.0, repeats: true) { [weak self] _ in
                self?.tickConfirmCountdown()
            }
        }
    }

    public func cancelPendingConfirm(approved: Bool = false) {
        DispatchQueue.main.async { [weak self] in
            self?.dismissConfirmPill(sendResponse: true, approved: approved)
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

            let item = DispatchWorkItem { [weak self] in
                self?.bannerView?.isHidden = true
            }
            self.bannerHideWorkItem = item
            DispatchQueue.main.asyncAfter(deadline: .now() + duration, execute: item)
        }
    }

    // MARK: - OverlayCommandVisuals

    public func animateCursorMove(to point: CGPoint, duration: TimeInterval) {
        DispatchQueue.main.async { [weak self] in
            guard let self else { return }
            self.buildPanelIfNeeded()
            guard let viewPt = self.cgPointToOverlayView(point) else { return }
            self.panel?.orderFrontRegardless()
            self.cursorView?.move(to: viewPt, duration: duration)
        }
    }

    public func animateCursorClick(at point: CGPoint) {
        DispatchQueue.main.async { [weak self] in
            guard let self else { return }
            self.buildPanelIfNeeded()
            guard let viewPt = self.cgPointToOverlayView(point) else { return }
            self.panel?.orderFrontRegardless()
            self.cursorView?.showClickRipple(at: viewPt)
        }
    }

    public func drawInk(payload: InkDrawPayload) {
        DispatchQueue.main.async { [weak self] in
            guard let self else { return }
            self.buildPanelIfNeeded()
            guard payload.rect.count >= 4,
                  let panel = self.panel,
                  let primaryH = NSScreen.screens.first?.frame.height else { return }

            let cgRect = CGRect(x: payload.rect[0], y: payload.rect[1], width: payload.rect[2], height: payload.rect[3])
            let appRect = OverlayCoordinateHelper.cgRectToAppKitScreen(cgRect, primaryScreenHeight: primaryH)
            let viewRect = CGRect(
                x: appRect.origin.x - panel.frame.origin.x,
                y: appRect.origin.y - panel.frame.origin.y,
                width: appRect.width,
                height: appRect.height
            )

            var endPt: CGPoint?
            if let endArr = payload.end, endArr.count >= 2 {
                let appEnd = OverlayCoordinateHelper.cgPointToAppKitScreen(
                    CGPoint(x: endArr[0], y: endArr[1]),
                    primaryScreenHeight: primaryH
                )
                endPt = CGPoint(x: appEnd.x - panel.frame.origin.x, y: appEnd.y - panel.frame.origin.y)
            }

            var clipViewRect: CGRect?
            if let clip = payload.clip, clip.count >= 4 {
                let cgClip = CGRect(x: clip[0], y: clip[1], width: clip[2], height: clip[3])
                let appClip = OverlayCoordinateHelper.cgRectToAppKitScreen(cgClip, primaryScreenHeight: primaryH)
                clipViewRect = CGRect(
                    x: appClip.origin.x - panel.frame.origin.x,
                    y: appClip.origin.y - panel.frame.origin.y,
                    width: appClip.width,
                    height: appClip.height
                )
            }

            panel.orderFrontRegardless()
            if payload.shape.lowercased() == "label" || payload.shape.lowercased() == "step" {
                self.cursorView?.move(to: CGPoint(x: viewRect.midX, y: viewRect.midY), duration: 0.22)
            }
            self.inkView?.addAnnotation(payload: payload, viewRect: viewRect, endPoint: endPt, clipRect: clipViewRect)
        }
    }

    public func clearInk() {
        DispatchQueue.main.async { [weak self] in
            self?.inkView?.clearAll()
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
            let viewPoints: [CGPoint]? = points?.compactMap { pair -> CGPoint? in
                guard pair.count >= 2 else { return nil }
                return self.cgPointToOverlayView(CGPoint(x: pair[0], y: pair[1]))
            }
            self.panel?.orderFrontRegardless()
            self.inkView?.upsertStreamingAnnotation(
                commandId: commandId,
                commandType: commandType,
                append: append,
                viewPoints: viewPoints
            )
        }
    }

    public func cancelStreamingAnnotation(commandId: String) {
        DispatchQueue.main.async { [weak self] in
            self?.inkView?.cancelStreamingAnnotation(commandId: commandId)
        }
    }

    public func finalizeStreamingAnnotation(commandId: String) {
        DispatchQueue.main.async { [weak self] in
            self?.inkView?.finalizeStreamingAnnotation(commandId: commandId)
        }
    }

    /// Receives a physical keystroke swallowed by `UserInputTap` under Reverse Virtual Focus Routing
    /// and applies it directly to the non-activating overlay composer without stealing OS focus.
    public func receiveVirtualKey(keyCode: CGKeyCode, characters: String?, flags: CGEventFlags) {
        DispatchQueue.main.async { [weak self] in
            guard let self, self.isComposerOpen else { return }
            let pasteboardStr = NSPasteboard.general.string(forType: .string)
            let action = self.virtualComposerBuffer.handleKey(
                keyCode: keyCode,
                characters: characters,
                flags: flags,
                clipboardText: pasteboardStr
            )
            switch action {
            case .updated(let text):
                self.composerField?.stringValue = text
            case .submit(let text):
                self.composerField?.stringValue = ""
                self.setComposerOpen(false)
                self.onSubmitText?(text)
            case .close:
                self.setComposerOpen(false)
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

        let unionFrame = NSScreen.screens.reduce(CGRect.zero) { acc, screen in
            acc.isEmpty ? screen.frame : acc.union(screen.frame)
        }
        let targetFrame = unionFrame.isEmpty ? NSRect(x: 0, y: 0, width: 1440, height: 900) : unionFrame

        let p = OverlayPanel(
            contentRect: targetFrame,
            styleMask: [.borderless, .nonactivatingPanel],
            backing: .buffered,
            defer: false
        )
        p.level = .screenSaver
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

        let capsule = buildCapsuleHUD()
        capsule.isHidden = true
        root.addSubview(capsule)

        let composer = buildComposerView()
        composer.isHidden = true
        root.addSubview(composer)

        let confirm = buildConfirmPill()
        confirm.isHidden = true
        root.addSubview(confirm)

        let banner = buildBannerView()
        banner.isHidden = true
        root.addSubview(banner)

        p.contentView = root
        self.panel = p
        self.rootView = root
        self.inkView = ink
        self.cursorView = cursor
        self.capsuleView = capsule
        self.composerView = composer
        self.confirmView = confirm
        self.bannerView = banner

        installMouseMonitors()
        repositionCapsule()
    }

    private func buildCapsuleHUD() -> NSVisualEffectView {
        let capsule = NSVisualEffectView(frame: NSRect(x: 0, y: 0, width: 390, height: 42))
        capsule.blendingMode = .behindWindow
        capsule.material = .hudWindow
        capsule.state = .active
        capsule.wantsLayer = true
        capsule.layer?.cornerRadius = 21
        capsule.layer?.masksToBounds = true
        capsule.layer?.borderWidth = 1
        capsule.layer?.borderColor = NSColor.white.withAlphaComponent(0.18).cgColor

        let dotContainer = NSView(frame: NSRect(x: 12, y: 12, width: 18, height: 18))
        dotContainer.wantsLayer = true
        let ring = CAShapeLayer()
        ring.path = CGPath(ellipseIn: CGRect(x: 1, y: 1, width: 16, height: 16), transform: nil)
        ring.fillColor = NSColor.clear.cgColor
        ring.strokeColor = NSColor.systemPurple.cgColor
        ring.lineWidth = 2
        ring.opacity = 0
        ring.frame = dotContainer.bounds
        dotContainer.layer?.addSublayer(ring)

        let dot = NSView(frame: NSRect(x: 4, y: 4, width: 10, height: 10))
        dot.wantsLayer = true
        dot.layer?.cornerRadius = 5
        dot.layer?.backgroundColor = colorForState(.idle).cgColor
        dotContainer.addSubview(dot)

        let label = NSTextField(labelWithString: "Skydive Ready")
        label.font = NSFont.systemFont(ofSize: 12, weight: .medium)
        label.textColor = .labelColor
        label.lineBreakMode = .byTruncatingTail
        label.frame = NSRect(x: 36, y: 12, width: 140, height: 18)

        let modeBtn = NSButton(title: "Dry-run", target: self, action: #selector(onModeClicked))
        modeBtn.bezelStyle = .recessed
        modeBtn.font = NSFont.systemFont(ofSize: 11, weight: .semibold)
        modeBtn.frame = NSRect(x: 182, y: 9, width: 82, height: 24)

        let micBtn = NSButton(title: "Mic", target: self, action: #selector(onMicClicked))
        micBtn.bezelStyle = .recessed
        micBtn.font = NSFont.systemFont(ofSize: 11, weight: .medium)
        micBtn.frame = NSRect(x: 268, y: 9, width: 38, height: 24)

        let typeBtn = NSButton(title: "Ask", target: self, action: #selector(onComposerClicked))
        typeBtn.bezelStyle = .recessed
        typeBtn.font = NSFont.systemFont(ofSize: 11, weight: .medium)
        typeBtn.frame = NSRect(x: 308, y: 9, width: 36, height: 24)

        let stopBtn = NSButton(title: "Stop", target: self, action: #selector(onStopClicked))
        stopBtn.bezelStyle = .recessed
        stopBtn.contentTintColor = .systemRed
        stopBtn.font = NSFont.systemFont(ofSize: 11, weight: .semibold)
        stopBtn.frame = NSRect(x: 346, y: 9, width: 38, height: 24)

        capsule.addSubview(dotContainer)
        capsule.addSubview(label)
        capsule.addSubview(modeBtn)
        capsule.addSubview(micBtn)
        capsule.addSubview(typeBtn)
        capsule.addSubview(stopBtn)

        self.statusDot = dot
        self.audioRingLayer = ring
        self.stateLabel = label
        self.modeButton = modeBtn
        self.micButton = micBtn
        self.composerButton = typeBtn
        self.stopButton = stopBtn

        return capsule
    }

    private func buildComposerView() -> NSVisualEffectView {
        let box = NSVisualEffectView(frame: NSRect(x: 0, y: 0, width: 390, height: 46))
        box.blendingMode = .behindWindow
        box.material = .hudWindow
        box.state = .active
        box.wantsLayer = true
        box.layer?.cornerRadius = 14
        box.layer?.masksToBounds = true
        box.layer?.borderWidth = 1
        box.layer?.borderColor = NSColor.white.withAlphaComponent(0.18).cgColor

        let field = NSTextField(frame: NSRect(x: 12, y: 10, width: 316, height: 26))
        field.placeholderString = "Tell Skydive what to do..."
        field.isBezeled = true
        field.bezelStyle = .roundedBezel
        field.font = NSFont.systemFont(ofSize: 13)
        field.delegate = self

        let sendBtn = NSButton(title: "Go", target: self, action: #selector(onComposerSubmitClicked))
        sendBtn.bezelStyle = .rounded
        sendBtn.frame = NSRect(x: 334, y: 9, width: 46, height: 28)

        box.addSubview(field)
        box.addSubview(sendBtn)
        self.composerField = field
        return box
    }

    private func buildConfirmPill() -> NSVisualEffectView {
        let pill = NSVisualEffectView(frame: NSRect(x: 0, y: 0, width: 390, height: 74))
        pill.blendingMode = .behindWindow
        pill.material = .hudWindow
        pill.state = .active
        pill.wantsLayer = true
        pill.layer?.cornerRadius = 14
        pill.layer?.masksToBounds = true
        pill.layer?.borderWidth = 1.5
        pill.layer?.borderColor = NSColor.systemOrange.withAlphaComponent(0.7).cgColor

        let title = NSTextField(labelWithString: "Confirm action")
        title.font = NSFont.systemFont(ofSize: 12, weight: .semibold)
        title.lineBreakMode = .byTruncatingTail
        title.frame = NSRect(x: 14, y: 44, width: 300, height: 18)

        let countdown = NSTextField(labelWithString: "30s")
        countdown.font = NSFont.monospacedDigitSystemFont(ofSize: 12, weight: .bold)
        countdown.textColor = .systemOrange
        countdown.alignment = .right
        countdown.frame = NSRect(x: 320, y: 44, width: 56, height: 18)

        let cancelBtn = NSButton(title: "Cancel (Esc)", target: self, action: #selector(onConfirmCancel))
        cancelBtn.bezelStyle = .rounded
        cancelBtn.frame = NSRect(x: 170, y: 10, width: 104, height: 26)

        let nowBtn = NSButton(title: "Now (Return)", target: self, action: #selector(onConfirmNow))
        nowBtn.bezelStyle = .rounded
        nowBtn.keyEquivalent = "\r"
        nowBtn.frame = NSRect(x: 280, y: 10, width: 98, height: 26)

        pill.addSubview(title)
        pill.addSubview(countdown)
        pill.addSubview(cancelBtn)
        pill.addSubview(nowBtn)

        self.confirmTitleLabel = title
        self.confirmCountdownLabel = countdown
        return pill
    }

    private func buildBannerView() -> NSVisualEffectView {
        let banner = NSVisualEffectView(frame: NSRect(x: 0, y: 0, width: 300, height: 32))
        banner.blendingMode = .behindWindow
        banner.material = .hudWindow
        banner.state = .active
        banner.wantsLayer = true
        banner.layer?.cornerRadius = 16
        banner.layer?.masksToBounds = true
        banner.layer?.borderWidth = 1
        banner.layer?.borderColor = NSColor.systemYellow.withAlphaComponent(0.6).cgColor

        let label = NSTextField(labelWithString: "")
        label.font = NSFont.systemFont(ofSize: 12, weight: .medium)
        label.alignment = .center
        label.frame = NSRect(x: 12, y: 7, width: 276, height: 18)

        banner.addSubview(label)
        self.bannerLabel = label
        return banner
    }

    private func setComposerOpen(_ open: Bool) {
        isComposerOpen = open
        composerView?.isHidden = !open
        repositionComposer()

        let confirmVisible = (confirmView?.isHidden == false)
        if open {
            virtualComposerBuffer.setText(composerField?.stringValue ?? "")
            let useVirtual = canUseVirtualComposerInput?() ?? false
            isComposerVirtualMode = useVirtual
            if useVirtual {
                // Reverse Virtual Focus Routing: keep OverlayPanel non-activating so OS focus
                // remains permanently on the foreground target application.
                panel?.allowsKeyWindow = confirmVisible
                if !confirmVisible {
                    panel?.makeFirstResponder(nil)
                    panel?.resignKey()
                }
                composerView?.layer?.borderColor = NSColor.systemPurple.withAlphaComponent(0.75).cgColor
                panel?.orderFrontRegardless()
                onComposerCaptureStateChanged?(true)
            } else {
                // SecureInput or listen-only fallback: borrow key window cleanly until submit/cancel.
                panel?.allowsKeyWindow = true
                composerView?.layer?.borderColor = NSColor.white.withAlphaComponent(0.18).cgColor
                panel?.makeKeyAndOrderFront(nil)
                if let field = composerField {
                    panel?.makeFirstResponder(field)
                }
                onComposerCaptureStateChanged?(false)
            }
        } else {
            isComposerVirtualMode = false
            onComposerCaptureStateChanged?(false)
            composerView?.layer?.borderColor = NSColor.white.withAlphaComponent(0.18).cgColor
            panel?.allowsKeyWindow = confirmVisible
            panel?.makeFirstResponder(nil)
            if !confirmVisible {
                panel?.resignKey()
            }
        }
        refreshMousePassthrough(screenPoint: NSEvent.mouseLocation)
    }

    private func repositionCapsule() {
        guard let panel, let capsule = capsuleView else { return }
        let screenVisible = (NSScreen.main ?? NSScreen.screens.first)?.visibleFrame
            ?? NSRect(x: 0, y: 0, width: 1440, height: 900)
        var screenOrigin = NSPoint(
            x: screenVisible.midX - capsule.frame.width / 2,
            y: screenVisible.minY + 24
        )
        if let anchor = currentAnchor, let primaryH = NSScreen.screens.first?.frame.height {
            let appAnchor = OverlayCoordinateHelper.cgPointToAppKitScreen(
                CGPoint(x: anchor.x, y: anchor.y),
                primaryScreenHeight: primaryH
            )
            let clampedX = max(screenVisible.minX + 12, min(screenVisible.maxX - capsule.frame.width - 12, appAnchor.x - capsule.frame.width / 2))
            let clampedY = max(screenVisible.minY + 12, min(screenVisible.maxY - capsule.frame.height - 12, appAnchor.y + 12))
            screenOrigin = NSPoint(x: clampedX, y: clampedY)
        }
        capsule.setFrameOrigin(NSPoint(
            x: screenOrigin.x - panel.frame.origin.x,
            y: screenOrigin.y - panel.frame.origin.y
        ))
        repositionComposer()
        repositionConfirmPill()
        repositionBanner()
    }

    private func repositionComposer() {
        guard let capsule = capsuleView, let composer = composerView else { return }
        composer.setFrameOrigin(NSPoint(
            x: capsule.frame.origin.x,
            y: capsule.frame.maxY + 8
        ))
    }

    private func repositionConfirmPill() {
        guard let capsule = capsuleView, let confirm = confirmView else { return }
        let baseY = isComposerOpen ? (composerView?.frame.maxY ?? capsule.frame.maxY) : capsule.frame.maxY
        confirm.setFrameOrigin(NSPoint(
            x: capsule.frame.origin.x,
            y: baseY + 10
        ))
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
        globalMouseMonitor = NSEvent.addGlobalMonitorForEvents(matching: [.mouseMoved]) { [weak self] _ in
            self?.refreshMousePassthrough(screenPoint: NSEvent.mouseLocation)
        }
        localMouseMonitor = NSEvent.addLocalMonitorForEvents(matching: [.mouseMoved, .leftMouseDown]) { [weak self] event in
            self?.refreshMousePassthrough(screenPoint: NSEvent.mouseLocation)
            return event
        }
    }

    private func refreshMousePassthrough(screenPoint: NSPoint) {
        guard let panel else { return }
        let localPt = NSPoint(
            x: screenPoint.x - panel.frame.origin.x,
            y: screenPoint.y - panel.frame.origin.y
        )
        var interactive = false
        for view in [capsuleView, composerView, confirmView] {
            if let view, !view.isHidden, view.frame.contains(localPt) {
                interactive = true
                break
            }
        }
        if let confirmView, !confirmView.isHidden {
            isConfirmHovered = confirmView.frame.contains(localPt)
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
        confirmView?.isHidden = true
        let id = activeConfirmId
        activeConfirmId = nil
        panel?.allowsKeyWindow = (isComposerOpen && !isComposerVirtualMode)
        if !isComposerOpen || isComposerVirtualMode {
            panel?.makeFirstResponder(nil)
            panel?.resignKey()
        }
        refreshMousePassthrough(screenPoint: NSEvent.mouseLocation)
        if sendResponse, let id {
            onConfirmResponse?(id, approved)
        }
    }

    private func colorForState(_ state: BuddyState) -> NSColor {
        switch state {
        case .idle: return .systemGray
        case .listening: return .systemBlue
        case .thinking: return .systemPurple
        case .working: return .systemGreen
        case .waiting, .paused: return .systemOrange
        case .error: return .systemRed
        case .done: return .systemTeal
        }
    }

    // MARK: - Actions

    @objc private func onModeClicked() {
        onToggleMode?()
    }

    @objc private func onMicClicked() {
        onToggleMic?()
    }

    @objc private func onComposerClicked() {
        setComposerOpen(!isComposerOpen)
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

    public func control(_ control: NSControl, textView: NSTextView, doCommandBy commandSelector: Selector) -> Bool {
        if commandSelector == #selector(NSResponder.insertNewline(_:)) {
            submitComposerText()
            return true
        }
        if commandSelector == #selector(NSResponder.cancelOperation(_:)) {
            setComposerOpen(false)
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
        setComposerOpen(false)
        onSubmitText?(text)
    }
}
