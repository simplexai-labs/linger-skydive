import AppKit
import CoreGraphics
import QuartzCore

/// Ordered front to back in Quartz's global, top-left point space.
struct InkWindow: Equatable {
    let id: CGWindowID
    let pid: pid_t
    let frame: CGRect

    static func visible() -> [InkWindow]? {
        guard let windows = CGWindowListCopyWindowInfo(
            [.optionOnScreenOnly, .excludeDesktopElements], kCGNullWindowID
        ) as? [[String: Any]] else { return nil }
        let selfPID = ProcessInfo.processInfo.processIdentifier
        return windows.compactMap { window in
            guard let id = window[kCGWindowNumber as String] as? CGWindowID,
                  let pid = window[kCGWindowOwnerPID as String] as? pid_t, pid != selfPID,
                  (window[kCGWindowLayer as String] as? Int ?? 0) >= 0,
                  (window[kCGWindowAlpha as String] as? Double ?? 1) > 0.01,
                  let dimensions = window[kCGWindowBounds as String] as? [String: Any],
                  let frame = CGRect(dictionaryRepresentation: dimensions as CFDictionary),
                  !frame.isEmpty else { return nil }
            return InkWindow(id: id, pid: pid, frame: frame)
        }
    }
}

/// Bind to a window once. A new foreground app must never inherit the old mark.
struct InkTracking {
    private let original: InkWindow?
    private let anchor: CGPoint

    init(anchor: CGPoint, windows: [InkWindow]) {
        self.anchor = anchor
        self.original = windows.first { $0.frame.contains(anchor) }
    }

    func translation(in windows: [InkWindow]) -> CGPoint? {
        guard let original else {
            return windows.contains { $0.frame.contains(anchor) } ? nil : .zero
        }
        guard let i = windows.firstIndex(where: { $0.id == original.id && $0.pid == original.pid }) else {
            return nil
        }
        let current = windows[i]
        let dx = current.frame.minX - original.frame.minX
        let dy = current.frame.minY - original.frame.minY
        let point = CGPoint(x: anchor.x + dx, y: anchor.y + dy)
        guard current.frame.contains(point), !windows[..<i].contains(where: { $0.frame.contains(point) }) else {
            return nil
        }
        // Convert the displacement to AppKit's bottom-left view space.
        return CGPoint(x: dx, y: -dy)
    }

    func sharesSurface(with other: Self) -> Bool {
        original?.id == other.original?.id && original?.pid == other.original?.pid
    }
}

@available(macOS 14.0, *)
@MainActor
final class InkPlatter: NSPanel {
    override var canBecomeKey: Bool { false }
    override var canBecomeMain: Bool { false }
    private var dismiss: (() -> Void)?
    private var offset = CGPoint.zero

    init(text: String, target: CGPoint, owner: NSWindow, dismiss: @escaping () -> Void) {
        let label = NSTextField(wrappingLabelWithString: String(text.prefix(600)))
        label.font = NSFont.systemFont(ofSize: 14, weight: .medium)
        label.textColor = .labelColor
        label.maximumNumberOfLines = 8
        label.lineBreakMode = .byTruncatingTail
        let width = min(320, max(126, ceil(label.fittingSize.width) + 52))
        let size = label.cell?.cellSize(forBounds: CGRect(x: 0, y: 0, width: width - 48, height: 400))
        let height = min(184, max(44, ceil(size?.height ?? 26) + 24))
        let available = NSScreen.screens.first { $0.frame.contains(target) }?.visibleFrame ?? owner.frame
        let below = target.y + height + 16 > available.maxY
        let origin = CGPoint(
            x: min(available.maxX - width - 8, max(available.minX + 8, target.x - width / 2)),
            y: max(available.minY + 8, below ? target.y - height - 16 : target.y + 16)
        )
        super.init(contentRect: NSRect(origin: origin, size: CGSize(width: width, height: height)),
                   styleMask: [.borderless, .nonactivatingPanel], backing: .buffered, defer: false)
        self.dismiss = dismiss
        isReleasedWhenClosed = false
        isOpaque = false
        backgroundColor = .clear
        isMovableByWindowBackground = true
        hidesOnDeactivate = false
        level = owner.level
        sharingType = owner.sharingType
        collectionBehavior = [.canJoinAllSpaces, .fullScreenAuxiliary, .ignoresCycle]
        let content = NSView(frame: CGRect(x: 0, y: 0, width: width, height: height))
        content.addSubview(OverlayGlassHelper.makeLiquidGlassBackdrop(frame: content.bounds, cornerRadius: 17))
        label.frame = CGRect(x: 15, y: 11, width: width - 48, height: height - 22)
        content.addSubview(label)
        let close = NSButton(image: NSImage(systemSymbolName: "xmark.circle.fill", accessibilityDescription: "Close")!,
                             target: self, action: #selector(closeAnnotation))
        close.isBordered = false
        close.frame = CGRect(x: width - 29, y: height - 32, width: 22, height: 22)
        close.contentTintColor = .secondaryLabelColor
        content.addSubview(close)
        contentView = content
        owner.addChildWindow(self, ordered: .above)
        orderFrontRegardless()
    }

    func move(with translation: CGPoint?) {
        guard let translation else {
            if isVisible { orderOut(nil) }
            return
        }
        if offset != translation {
            setFrameOrigin(CGPoint(x: frame.minX + translation.x - offset.x, y: frame.minY + translation.y - offset.y))
            offset = translation
        }
        if !isVisible, parent?.isVisible == true { orderFrontRegardless() }
    }

    @objc private func closeAnnotation() { dismiss?() }

    func remove() {
        dismiss = nil
        parent?.removeChildWindow(self)
        orderOut(nil)
    }
}

@available(macOS 14.0, *)
@MainActor
final class InkPresentation: NSObject {
    private struct Annotation {
        let id = UUID()
        let container: CALayer
        let tracking: InkTracking?
        let raster: RasterInkSurface?
        var platter: InkPlatter?
        var selection: InkSelectionPanel?
        var outline: [CGPoint]?
        var display: CGRect?
    }

    static let closePanelAccessibilityIdentifier = "skydive.ink-close-panel"
    private var active: [Annotation] = []
    private var timer: Timer?
    private var link: CADisplayLink?
    private weak var overlay: NSView?
    private var closePanel: InkClosePanel?
    private var clipboard: RasterInkSurface.Fragment?
    private var heldPens: [String: (display: CGRect, last: CGPoint, time: CFTimeInterval)] = [:]
    var suppressesCloseButton = false {
        didSet {
            guard suppressesCloseButton != oldValue else { return }
            if suppressesCloseButton {
                hideCloseButtonForActuation()
            } else {
                closePanel?.ignoresMouseEvents = false
                refreshCloseButton()
            }
        }
    }
    var isCloseButtonVisibleForTesting: Bool {
        closePanel?.isVisible == true
    }

    func hideCloseButtonForActuation() {
        closePanel?.ignoresMouseEvents = true
        if closePanel?.isVisible == true {
            closePanel?.orderOut(nil)
        }
    }

    func refreshCloseButtonForTesting(cursorOverride: CGPoint? = nil) {
        refreshCloseButton(cursorOverride: cursorOverride)
    }
    var onReplyFramesChanged: (() -> Void)?
    var onActiveAnnotationsChanged: (() -> Void)?
    var activeAnnotationCount: Int {
        active.filter { $0.container.name != "compactReply" && !$0.container.isHidden }.count
    }
    var replyFrames: [CGRect] {
        active.compactMap { mark in
            guard mark.container.name == "compactReply", !mark.container.isHidden else { return nil }
            return mark.container.frame
        }
    }

    func makeRoomForReply(in display: CGRect) {
        let replies = active.filter { $0.container.name == "compactReply" && $0.display == display }
        let limit = max(1, min(6, Int(display.height / 110)))
        if replies.count >= limit { remove(replies[0].id) }
    }

    /// Vector and raster drawing share the same ownership and visibility rules.
    func present(_ layer: CALayer, in owner: NSView, anchor: CGPoint?, ttl: TimeInterval,
                 raster: RasterInkSurface? = nil, platterText: String? = nil, selection: [CGPoint]? = nil,
                 display: CGRect? = nil) {
        overlay = owner
        let tracking = anchor.flatMap { point in InkWindow.visible().map { InkTracking(anchor: point, windows: $0) } }
        var entry = Annotation(container: layer, tracking: tracking, raster: raster)
        let id = entry.id
        entry.display = display
        if let selection, let raster, let display {
            entry.outline = selection
            entry.selection = InkSelectionPanel(owner: owner, surface: raster, clip: display, outline: selection) { [weak self] in
                self?.finishSelection(id)
            }
        }
        if let text = platterText, let window = owner.window, let anchor, let h = NSScreen.screens.first?.frame.height {
            entry.platter = InkPlatter(text: text, target: CGPoint(x: anchor.x, y: h - anchor.y), owner: window) { [weak self] in
                self?.remove(id)
            }
        }
        if layer.superlayer == nil { owner.layer?.addSublayer(layer) }
        active.append(entry)
        while active.count > 128 || active.reduce(0, { $0 + ($1.raster?.byteCount ?? 0) }) > 64 * 1024 * 1024 {
            guard let first = active.first else { break }
            remove(first.id)
        }
        if tracking != nil || display != nil, timer == nil {
            let timer = Timer(timeInterval: 0.1, target: self, selector: #selector(refreshVisibility),
                              userInfo: nil, repeats: true)
            RunLoop.main.add(timer, forMode: .common)
            self.timer = timer
        }
        if raster?.isComplete == false, link == nil {
            let link = owner.displayLink(target: self, selector: #selector(advanceRaster(_:)))
            link.preferredFrameRateRange = CAFrameRateRange(minimum: 30, maximum: 60, preferred: 60)
            link.add(to: .main, forMode: .common)
            self.link = link
        }
        DispatchQueue.main.asyncAfter(deadline: .now() + min(300, max(0.3, ttl))) { [weak self] in
            self?.remove(id)
        }
        onActiveAnnotationsChanged?()
    }

    func background(in owner: NSView, display: CGRect, enabled: Bool, color: NSColor?, ttl: TimeInterval) {
        for mark in active where mark.display == display && mark.container.name == "inkBackground" { remove(mark.id) }
        guard enabled else { return }
        let layer = CALayer()
        layer.name = "inkBackground"
        layer.frame = display
        layer.backgroundColor = (color ?? NSColor.windowBackgroundColor).withAlphaComponent(0.96).cgColor
        owner.layer?.insertSublayer(layer, at: 0)
        present(layer, in: owner, anchor: nil, ttl: ttl, display: display)
    }

    func stroke(_ points: [CGPoint], tool: String, phase: String?, display: CGRect) -> [CGPoint] {
        let now = CACurrentMediaTime()
        let last = heldPens.removeValue(forKey: tool)
        let continuing = last?.display == display && now - (last?.time ?? 0) < 30
        if phase == "hold" || phase == "down" || (phase == "move" && continuing), let point = points.last {
            heldPens[tool] = (display, point, now)
        }
        if phase == "move" && !continuing { return [] }
        guard continuing, (phase == "move" || phase == "lift" || phase == "hold"), let last else { return points }
        return [last.last] + points
    }

    private func finishSelection(_ id: UUID) {
        guard let i = active.firstIndex(where: { $0.id == id }) else { return }
        active[i].selection?.remove()
        active[i].selection = nil
        active[i].outline = nil
    }

    func editSelection(in owner: NSView, gesture: String?, points: [CGPoint], display: CGRect, ttl: TimeInterval) {
        let current = active.last(where: { $0.outline != nil && $0.display == display })
        if gesture == "off" {
            if let current { finishSelection(current.id) }
            return
        }
        if gesture == "copy" || gesture == "cut" {
            guard let current, !current.container.isHidden, let outline = current.outline,
                  let fragment = current.raster?.fragment(outline: outline) else { return }
            clipboard = fragment
            if gesture == "cut" { remove(current.id) }
            return
        }
        if gesture == "move" {
            guard let current, !current.container.isHidden, let first = points.first, let surface = current.raster else { return }
            let rect: CGRect
            if points.count == 2 {
                rect = CGRect(x: first.x, y: first.y, width: points[1].x - first.x, height: points[1].y - first.y).standardized
            } else {
                rect = CGRect(x: first.x - surface.layer.frame.width / 2, y: first.y - surface.layer.frame.height / 2,
                              width: surface.layer.frame.width, height: surface.layer.frame.height)
            }
            current.selection?.place(rect)
            return
        }
        guard let window = owner.window, let primary = NSScreen.screens.first?.frame.height,
              let windows = InkWindow.visible() else { return }
        let fragment: RasterInkSurface.Fragment
        let destination: CGRect
        let anchor: CGPoint
        func quartz(_ center: CGPoint) -> CGPoint {
            let screen = window.convertPoint(toScreen: owner.convert(center, to: nil))
            return CGPoint(x: screen.x, y: primary - screen.y)
        }
        if gesture == "paste" {
            guard let clipboard else { return }
            fragment = clipboard
            let box = clipboard.bounds
            let pt = points.first ?? CGPoint(x: box.midX + 12, y: box.midY - 12)
            let width = min(box.width, display.width), height = min(box.height, display.height)
            destination = CGRect(x: min(display.maxX - width, max(display.minX, pt.x - width / 2)),
                                 y: min(display.maxY - height, max(display.minY, pt.y - height / 2)),
                                 width: width, height: height)
            anchor = quartz(CGPoint(x: destination.midX, y: destination.midY))
        } else {
            guard points.count >= 3 else { return }
            let path = CGMutablePath()
            path.addLines(between: points)
            let box = path.boundingBox.intersection(display)
            guard !box.isEmpty else { return }
            anchor = quartz(CGPoint(x: box.midX, y: box.midY))
            let target = InkTracking(anchor: anchor, windows: windows)
            let sources = active.compactMap { mark -> (RasterInkSurface, CGPoint)? in
                guard let surface = mark.raster, mark.display == display, let tracking = mark.tracking,
                      tracking.sharesSurface(with: target), let offset = tracking.translation(in: windows) else { return nil }
                return (surface, offset)
            }
            guard let result = RasterInkSurface.select(points: points, clip: display, scale: window.backingScaleFactor,
                                                       sources: sources) else { return }
            fragment = result
            destination = result.bounds
        }
        guard let surface = RasterInkSurface(fragment: fragment, in: destination) else { return }
        if let current { finishSelection(current.id) }
        let layer = CALayer()
        layer.frame = owner.bounds
        layer.addSublayer(surface.layer)
        present(layer, in: owner, anchor: anchor, ttl: ttl, raster: surface, selection: fragment.outline, display: display)
    }

    func erase(_ points: [CGPoint], anchor: CGPoint) {
        guard let windows = InkWindow.visible() else { return }
        let current = InkTracking(anchor: anchor, windows: windows)
        for entry in active {
            guard let surface = entry.raster, let tracking = entry.tracking, tracking.sharesSurface(with: current),
                  let offset = tracking.translation(in: windows) else { continue }
            surface.erase(points: points, translation: offset)
        }
    }

    @objc private func refreshVisibility() {
        let previous = replyFrames
        let windows = active.contains(where: { $0.tracking != nil }) ? InkWindow.visible() : nil
        var visibilityChanged = false
        CATransaction.begin()
        CATransaction.setDisableActions(true)
        for mark in active {
            guard let tracking = mark.tracking else { continue }
            let offset = windows.flatMap { tracking.translation(in: $0) }
            let nextHidden = (offset == nil)
            if mark.container.isHidden != nextHidden {
                mark.container.isHidden = nextHidden
                visibilityChanged = true
            }
            if let offset {
                mark.container.setAffineTransform(CGAffineTransform(translationX: offset.x, y: offset.y))
            }
            mark.platter?.move(with: offset)
            mark.selection?.move(with: offset)
        }
        CATransaction.commit()
        if visibilityChanged { onActiveAnnotationsChanged?() }
        if previous != replyFrames { onReplyFramesChanged?() }
        refreshCloseButton()
    }

    private func refreshCloseButton(cursorOverride: CGPoint? = nil) {
        if suppressesCloseButton {
            hideCloseButtonForActuation()
            return
        }
        guard let overlay, let window = overlay.window, window.isVisible else {
            closePanel?.orderOut(nil)
            return
        }
        let cursor = cursorOverride ?? NSEvent.mouseLocation
        if let closePanel, closePanel.isVisible, closePanel.frame.insetBy(dx: -5, dy: -5).contains(cursor) { return }
        for mark in active.reversed() {
            guard let display = mark.display, !mark.container.isHidden, mark.platter == nil else { continue }
            let isBackground = mark.container.name == "inkBackground"
            let box = isBackground ? display : (mark.raster?.layer.frame ??
                mark.container.sublayers?.compactMap { ($0 as? CAShapeLayer)?.path?.boundingBox }.first)
            guard let box else { continue }
            let local = mark.container.name == "compactReply"
                ? mark.container.frame : box.applying(mark.container.affineTransform())
            let rect = window.convertToScreen(overlay.convert(local, to: nil))
            guard isBackground || rect.insetBy(dx: -36, dy: -36).contains(cursor) else { continue }
            let screen = window.convertToScreen(overlay.convert(display, to: nil))
            if closePanel == nil { closePanel = InkClosePanel(owner: window) }
            closePanel?.ignoresMouseEvents = false
            closePanel?.show(near: rect, within: screen) { [weak self] in
                guard let self else { return }
                for item in self.active where item.display == display { self.remove(item.id) }
                self.heldPens = self.heldPens.filter { $0.value.display != display }
                self.closePanel?.orderOut(nil)
            }
            return
        }
        if closePanel?.isVisible == true { closePanel?.orderOut(nil) }
    }

    @objc private func advanceRaster(_ link: CADisplayLink) {
        CATransaction.begin()
        CATransaction.setDisableActions(true)
        for mark in active { mark.raster?.advance(to: link.targetTimestamp) }
        CATransaction.commit()
        if !active.contains(where: { $0.raster?.isComplete == false }) {
            link.invalidate()
            self.link = nil
        }
    }

    private func remove(_ id: UUID) {
        guard let index = active.firstIndex(where: { $0.id == id }) else { return }
        let mark = active.remove(at: index)
        mark.container.removeFromSuperlayer()
        if mark.container.name == "compactReply" { onReplyFramesChanged?() }
        mark.platter?.remove()
        mark.selection?.remove()
        if !active.contains(where: { $0.tracking != nil || $0.display != nil }) {
            closePanel?.remove()
            closePanel = nil
            timer?.invalidate()
            timer = nil
        }
        if active.isEmpty {
            link?.invalidate()
            link = nil
        }
        onActiveAnnotationsChanged?()
    }

    func clear() {
        clipboard = nil
        heldPens.removeAll()
        for mark in active { remove(mark.id) }
    }
}

@MainActor
enum InkCaption {
    static func frame(text: String, target: CGRect, display: CGRect) -> CGRect {
        let font = NSFont.systemFont(ofSize: 13, weight: .medium)
        let maxWidth = max(32, min(320, display.width - 16))
        let measured = (text as NSString).boundingRect(
            with: CGSize(width: maxWidth - 18, height: 72),
            options: [.usesLineFragmentOrigin, .usesFontLeading],
            attributes: [.font: font]
        )
        let width = min(maxWidth, max(50, ceil(measured.width) + 18))
        let height = max(24, min(82, ceil(measured.height) + 10))
        let x = min(display.maxX - width - 8, max(display.minX + 8, target.midX - width / 2))
        let y = target.maxY + 7 + height > display.maxY - 8 ? target.minY - height - 7 : target.maxY + 7
        return CGRect(x: x, y: min(display.maxY - height - 8, max(display.minY + 8, y)),
                      width: width, height: height)
    }

    static func text(_ value: String, in rect: CGRect, color: NSColor, scale: CGFloat, badge: Bool = false) -> CATextLayer {
        let layer = CATextLayer()
        let paragraph = NSMutableParagraphStyle()
        paragraph.alignment = .center
        paragraph.lineBreakMode = .byWordWrapping
        layer.string = NSAttributedString(string: String(value.prefix(600)), attributes: [
            .font: NSFont.systemFont(ofSize: badge ? 14 : 13, weight: badge ? .bold : .medium),
            .foregroundColor: color, .paragraphStyle: paragraph,
        ])
        layer.contentsScale = scale
        layer.frame = rect
        layer.isWrapped = !badge
        layer.truncationMode = .end
        return layer
    }
}

/// The small close surface accepts only a direct click and never takes focus.
@available(macOS 14.0, *)
@MainActor
private final class InkClosePanel: NSPanel {
    override var canBecomeMain: Bool { false }
    override var canBecomeKey: Bool { false }
    private var action: (() -> Void)?

    init(owner: NSWindow) {
        super.init(contentRect: NSRect(x: 0, y: 0, width: 26, height: 26),
                   styleMask: [.borderless, .nonactivatingPanel], backing: .buffered, defer: false)
        isReleasedWhenClosed = false
        isOpaque = false
        backgroundColor = .clear
        level = owner.level
        sharingType = owner.sharingType
        hidesOnDeactivate = false
        collectionBehavior = [.canJoinAllSpaces, .fullScreenAuxiliary, .ignoresCycle]
        setAccessibilityIdentifier(InkPresentation.closePanelAccessibilityIdentifier)
        let content = NSView(frame: CGRect(origin: .zero, size: frame.size))
        content.addSubview(OverlayGlassHelper.makeLiquidGlassBackdrop(frame: content.bounds, cornerRadius: 13))
        let button = NSButton(image: NSImage(systemSymbolName: "xmark", accessibilityDescription: "Clear annotations")!,
                              target: self, action: #selector(clearDisplay))
        button.isBordered = false
        button.toolTip = "Clear annotations on this display"
        button.frame = content.bounds
        content.addSubview(button)
        contentView = content
        owner.addChildWindow(self, ordered: .above)
    }

    @objc private func clearDisplay() { action?() }

    func show(near rect: CGRect, within display: CGRect, action: @escaping () -> Void) {
        self.action = action
        let bounds = NSScreen.screens.first(where: { display.contains(CGPoint(x: $0.frame.midX, y: $0.frame.midY)) })?
            .visibleFrame.intersection(display) ?? display
        let point = CGPoint(x: min(bounds.maxX - 34, max(bounds.minX + 8, rect.maxX + 5)),
                            y: min(bounds.maxY - 34, max(bounds.minY + 8, rect.maxY - 10)))
        if point != frame.origin { setFrameOrigin(point) }
        if !isVisible { orderFrontRegardless() }
    }

    func remove() {
        action = nil
        parent?.removeChildWindow(self)
        orderOut(nil)
    }
}
