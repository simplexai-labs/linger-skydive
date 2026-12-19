import AppKit
import QuartzCore

/// A transparent non-key child only for a live lasso. The desktop continues
/// to receive clicks outside its bounds, just like the glass caption window.
@available(macOS 14.0, *)
@MainActor
final class InkSelectionPanel: NSPanel {
    override var canBecomeKey: Bool { false }
    override var canBecomeMain: Bool { false }
    private weak var overlay: NSView?
    private let surface: RasterInkSurface
    private let clip: CGRect
    private var offset = CGPoint.zero
    static let inset: CGFloat = 6

    init?(owner: NSView, surface: RasterInkSurface, clip: CGRect, outline: [CGPoint], finish: @escaping () -> Void) {
        guard let parent = owner.window else { return nil }
        overlay = owner
        self.surface = surface
        self.clip = clip
        super.init(contentRect: .zero, styleMask: [.borderless, .nonactivatingPanel], backing: .buffered, defer: false)
        isReleasedWhenClosed = false
        isOpaque = false
        backgroundColor = .clear
        hasShadow = false
        hidesOnDeactivate = false
        level = parent.level
        sharingType = parent.sharingType
        collectionBehavior = [.canJoinAllSpaces, .fullScreenAuxiliary, .ignoresCycle]
        let view = SelectionView(frame: .zero)
        view.outline = outline
        view.onFinish = finish
        view.onDrag = { [weak self] rect in
            guard let self, let overlay = self.overlay, let window = overlay.window else { return }
            let local = overlay.convert(window.convertFromScreen(rect), from: nil)
            self.place(local)
        }
        contentView = view
        parent.addChildWindow(self, ordered: .above)
        move(with: .zero)
    }

    func place(_ destination: CGRect) {
        guard destination.width > 1, destination.height > 1 else { return }
        let w = min(destination.width, clip.width)
        let h = min(destination.height, clip.height)
        let x = min(max(clip.minX, destination.minX), clip.maxX - w)
        let y = min(max(clip.minY, destination.minY), clip.maxY - h)
        CATransaction.begin()
        CATransaction.setDisableActions(true)
        surface.layer.frame = CGRect(x: x - offset.x, y: y - offset.y, width: w, height: h)
        CATransaction.commit()
        resizeFrame()
    }

    private func resizeFrame() {
        guard let overlay, let window = overlay.window else { return }
        let rect = surface.layer.frame.offsetBy(dx: offset.x, dy: offset.y)
        let screen = window.convertToScreen(overlay.convert(rect, to: nil))
        setFrame(screen.insetBy(dx: -Self.inset, dy: -Self.inset), display: true)
    }

    func move(with translation: CGPoint?) {
        guard let translation else {
            if isVisible { orderOut(nil) }
            return
        }
        if offset != translation || !isVisible {
            offset = translation
            resizeFrame()
        }
        if !isVisible, parent?.isVisible == true { orderFrontRegardless() }
    }

    func remove() {
        parent?.removeChildWindow(self)
        orderOut(nil)
    }

    private final class SelectionView: NSView {
        var outline: [CGPoint] = []
        var onDrag: ((CGRect) -> Void)?
        var onFinish: (() -> Void)?
        private let border = CAShapeLayer()
        private let dashes = CAShapeLayer()
        private let handles = CAShapeLayer()
        private var drag: (point: CGPoint, rect: CGRect, handle: CGPoint?)?
        private static let positions = [
            CGPoint(x: 0, y: 0), CGPoint(x: 0.5, y: 0), CGPoint(x: 1, y: 0),
            CGPoint(x: 0, y: 0.5), CGPoint(x: 1, y: 0.5),
            CGPoint(x: 0, y: 1), CGPoint(x: 0.5, y: 1), CGPoint(x: 1, y: 1),
        ]
        override init(frame frameRect: NSRect) {
            super.init(frame: frameRect)
            wantsLayer = true
            for item in [border, dashes, handles] {
                item.fillColor = nil
                item.lineWidth = 1.5
                item.strokeColor = NSColor.white.cgColor
                layer?.addSublayer(item)
            }
            handles.fillColor = NSColor.controlAccentColor.cgColor
            dashes.strokeColor = NSColor.black.cgColor
            dashes.lineDashPattern = [4, 4]
            let animation = CABasicAnimation(keyPath: "lineDashPhase")
            animation.fromValue = 0
            animation.toValue = 8
            animation.duration = 0.5
            animation.repeatCount = .infinity
            dashes.add(animation, forKey: "selectionAnts")
        }
        required init?(coder: NSCoder) { nil }

        private func point(_ relative: CGPoint) -> CGPoint {
            let rect = bounds.insetBy(dx: InkSelectionPanel.inset, dy: InkSelectionPanel.inset)
            return CGPoint(x: rect.minX + relative.x * rect.width, y: rect.minY + relative.y * rect.height)
        }

        override func layout() {
            super.layout()
            let path = CGMutablePath()
            path.addLines(between: outline.map(point))
            path.closeSubpath()
            let spots = CGMutablePath()
            for reference in Self.positions {
                let center = point(reference)
                spots.addEllipse(in: CGRect(x: center.x - 4, y: center.y - 4, width: 8, height: 8))
            }
            CATransaction.begin()
            CATransaction.setDisableActions(true)
            border.path = path
            dashes.path = path
            handles.path = spots
            CATransaction.commit()
        }

        override func acceptsFirstMouse(for event: NSEvent?) -> Bool { true }

        override func mouseDown(with event: NSEvent) {
            guard let window else { return }
            if event.clickCount >= 2 { onFinish?(); return }
            let local = convert(event.locationInWindow, from: nil)
            let handle = Self.positions.first {
                let p = point($0)
                return hypot(local.x - p.x, local.y - p.y) <= 7
            }
            drag = (NSEvent.mouseLocation,
                    window.frame.insetBy(dx: InkSelectionPanel.inset, dy: InkSelectionPanel.inset), handle)
        }

        override func mouseDragged(with event: NSEvent) {
            guard let drag else { return }
            let cursor = NSEvent.mouseLocation
            let dx = cursor.x - drag.point.x, dy = cursor.y - drag.point.y
            guard let handle = drag.handle else {
                onDrag?(drag.rect.offsetBy(dx: dx, dy: dy))
                return
            }
            var rect = drag.rect
            if handle.x == 0 { rect.origin.x += dx; rect.size.width -= dx }
            if handle.x == 1 { rect.size.width += dx }
            if handle.y == 0 { rect.origin.y += dy; rect.size.height -= dy }
            if handle.y == 1 { rect.size.height += dy }
            if rect.size.width >= 12, rect.size.height >= 12 { onDrag?(rect) }
        }

        override func mouseUp(with event: NSEvent) { drag = nil }
    }
}
